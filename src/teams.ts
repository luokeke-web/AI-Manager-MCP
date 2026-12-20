import { assert, digest, validatePlan, type Task, type Files, type Spec } from './spec.ts';
import type { State } from './store.ts';
import type { Request } from './agent.ts';
import { AwaitSettlement } from './execution-policy.ts';

export type Ask = (
  kind: Request['kind'],
  task: string,
  guide: string,
  input: unknown,
  parent: string | undefined,
  stage: (answer:any, instance:string, thread:string) => { next:State; kind:string; detail:object },
  gate?: () => void,
) => Promise<unknown>;
export type Context = () => { 当前文件: Files; 上轮反馈: string };

// Only declared shared inputs, the module's own files and upstream outputs enter a worker snapshot.
export function scopedFiles(s: Spec, x: State, module: Task): Files {
  const visible = new Set<string>(Object.keys(s.base).filter((f) => !s.write.includes(f)));
  const deps = new Set([module.id]);
  for (const m of [...x.modules!].reverse()) {
    if (!deps.has(m.id)) continue;
    m.write.forEach((f) => visible.add(f));
    m.after.forEach((id) => deps.add(id));
  }
  return Object.fromEntries(Object.entries(x.files).filter(([file]) => visible.has(file)));
}

export class BudgetExceeded extends Error {}

// Reserve at least one leaf per unplanned module and a separate final review.
function checkPlanningBudget(s: Spec, x: State) {
  const delegated = [...(s.modulePlans ?? []), ...(x.delegations ?? [])];
  const planned = delegated.reduce((n, d) => n + d.tasks.length, 0);
  const pending = (x.modules?.length ?? 1) - delegated.length;
  const minimum = (x.modules ? 0 : 1) + pending * 2 + planned + 1;
  if (x.calls + minimum > (s.maxCalls ?? 36))
    throw new BudgetExceeded('剩余调用预算不足以完成模块派单、开发和复核');
}

// Preview only leaves with fully known direct dependencies. An unresolved
// upstream may produce several tasks, which can change the routing effort.
export function moduleLeaves(modules: Task[], plans: NonNullable<Spec['modulePlans']>) {
  // Namespace leaf ids. A downstream module must observe every completed upstream leaf.
  const tasks: Task[] = [];
  for (const module of modules) {
    const plan = plans.find(d => d.module === module.id);
    if (!plan || !module.after.every(id => tasks.some(t => t.module === id))) continue;
    const upstream = tasks.filter((t) => module.after.includes(t.module!)).map((t) => t.id);
    for (const leaf of plan.tasks) {
      tasks.push({
        ...leaf,
        id: `${module.id}:${leaf.id}`,
        module: module.id,
        after: [...upstream, ...leaf.after.map((id) => `${module.id}:${id}`)],
      });
    }
  }
  return tasks;
}

// The frozen declaration is the only authority for bypassing an owner. On
// recovery do not adopt a different task list or reinterpret an old receipt.
export function matchingPlan(s: Spec, x: State, events: {kind:string; detail:any}[]) {
  if (!s.modulePlans) return true;
  try {
    if (!s.modules || !x.modules || digest(x.modules) !== digest(s.modules) ||
        events.find(e => e.kind === 'submitted')?.detail.hash !== digest(s)) return false;
    const delegated = x.delegations ?? [];
    const plans = [...s.modulePlans, ...delegated];
    if (new Set(plans.map(p => p.module)).size !== plans.length) return false;
    for (const p of plans) {
      const m = s.modules.find(m => m.id === p.module);
      if (!m || digest(validatePlan(p.tasks,m.write)) !== digest(p.tasks)) return false;
    }
    const receipts = events.filter(e => e.kind === 'delegated').map(e => e.detail);
    if (digest(receipts) !== digest(delegated)) return false;
    const saved = events.filter(e => e.kind === 'planned');
    if (!x.tasks.length) return !saved.length && !x.done.length && !x.delivery;
    return plans.length === s.modules.length && saved.length === 1 &&
      digest(saved[0].detail.supplied) === digest(s.modulePlans.map(p => p.module)) &&
      digest(saved[0].detail.tasks) === digest(x.tasks) && digest(moduleLeaves(s.modules, plans)) === digest(x.tasks);
  } catch { return false; }
}

export async function planModules(
  s: Spec,
  x: State,
  ask: Ask,
  ctx: Context,
  commit: (change: {next:State; kind:string; detail:object}) => void,
) {
  checkPlanningBudget(s, x);
  if (!x.modules) {
    await ask(
      'lead',
      'lead',
      '总组长负责分配模块。modules 按依赖排序，1 到 8 个模块，id 用英文数字，after 只引用前面的模块。每个可写文件仅属于一个模块，覆盖全部文件。goal 中约定跨模块接口。',
      { ...ctx(), 可写: s.write }, undefined,
      (answer, _instance, thread) => {
        const modules = validatePlan(answer.modules, s.write);
        return { next:{ ...x, modules, leadThread:thread }, kind:'modules_planned', detail:{ modules, thread } };
      },
    );
  }
  const modules = x.modules!;
  const pending = modules.filter(m => !s.modulePlans?.some(p => p.module === m.id) &&
    !x.delegations?.some(p => p.module === m.id));
  const limit = s.parallel ?? 2;
  const assignOwner = async (module:Task, gate?:()=>void) => {
    await ask(
      'owner',
      module.id,
      '作为指定模块负责人，分派本模块下级开发任务。tasks 按依赖排序，id 用英文或数字，after 只能引用本模块前置任务 id，没有则 []。仅分配本模块 write 中的文件，每个文件必须且只能分配一次。最多八个任务。在 goal 中明确交付接口。',
      { ...ctx(), 当前文件: scopedFiles(s, x, module), 模块: module, 协作约定: modules },
      x.leadThread ?? 'project',
      (answer, _instance, thread) => {
        const plan = { module:module.id, thread, tasks:validatePlan(answer.tasks, module.write) };
        // Read the latest committed siblings at completion, not the batch's starting snapshot.
        return { next:{ ...x, delegations:[...(x.delegations ?? []), plan] }, kind:'delegated', detail:plan };
      }, gate,
    );
  };
  // One developer per writable file is the worst case. With less headroom
  // preserve the batch boundary and recompute the actual leaf floor each time.
  const rolling = s.context==='compact' && !x.failures && limit>1 && pending.length>limit &&
    x.calls + pending.length + s.write.length + 1 <= (s.maxCalls ?? 36);
  if (rolling) {
    const active = new Set<Promise<void>>();
    let failure: {error:unknown} | undefined, deferred = false;
    const gate = () => { if (failure) throw failure.error; };
    // Owner inputs are frozen before any developer starts. Refill on one
    // completion, but drain all actual calls after the first error. A temporary
    // reservation is not a failure and must not force any reference out.
    while (active.size || (pending.length && !failure)) {
      if (!active.size) deferred = false;
      while (!failure && !deferred && pending.length && active.size<limit) {
        const module = pending.shift()!;
        const work = assignOwner(module,gate).then(() => { deferred=false; }, error => {
          if (error instanceof AwaitSettlement) { pending.unshift(module); deferred=true; }
          else failure ??= {error};
        }).finally(() => { active.delete(work); });
        active.add(work);
      }
      if (active.size) await Promise.race(active);
    }
    gate();
  } else {
    for (let i = 0; i < pending.length; i += limit) {
      checkPlanningBudget(s, x);
      const batch = await Promise.allSettled(pending.slice(i,i+limit).map(module => assignOwner(module)));
      for (const r of batch) if (r.status === 'rejected') throw r.reason;
    }
  }
  const tasks = moduleLeaves(modules, [...(s.modulePlans ?? []), ...(x.delegations ?? [])]);
  assert(tasks.length <= s.write.length && modules.every(m => tasks.some(t => t.module === m.id)), '模块计划不完整');
  const supplied = s.modulePlans?.map(p => p.module);
  commit({ next:{...x,tasks}, kind:'planned', detail:{ tasks, ...(supplied ? { supplied } : {}) } });
}

export function impact(s: Spec, x: State, failed: string[]): Set<string> | undefined {
  if (!x.modules || !failed.length) return;
  const affected = new Set<string>();
  for (const id of failed) {
    const owners = s.checks.find((c) => c.id === id)?.modules;
    if (!owners?.length) return; // An unscoped check may affect the whole project.
    owners.forEach((m) => affected.add(m));
  }
  for (const m of x.modules) if (m.after.some((id) => affected.has(id))) affected.add(m.id);
  return affected;
}
