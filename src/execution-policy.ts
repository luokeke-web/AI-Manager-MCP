import { assert, digest, expectedMismatch, validatePlan, type Files, type Spec, type Task } from './spec.ts';
import type { State } from './store.ts';
import type { CheckResult } from './verify.ts';

// Bind the exact outputs (in declared order), interface note and input handoffs.
// A retained branch must still be reproducible from the same immutable job.
export function stepProof(t: Task, files: Files, round: number, summary: string, revision: string,
  handoffs: State['handoffs']) {
  return digest([t, round, summary, revision, t.write.map((f) => files[f]),
    t.after.map((id) => handoffs?.find((h) => h.task === id)?.proof)]);
}

type Receipt = { kind:string; detail:any };

// Unlike a static plan, the owner plan was not known when the job was frozen.
// Bind it to the committed planning event, including on a recovered lease.
export function matchingFilePlan(s: Spec, x: State, events: Receipt[]) {
  try {
    if (!s.fileRework || !s.auto || s.hierarchical || s.tasks.length || x.modules || x.delegations ||
        events.find(e => e.kind === 'submitted')?.detail.hash !== digest(s)) return false;
    const readonly = (files:Files) => Object.entries(files).filter(([f]) => !s.write.includes(f));
    if (digest(readonly(s.base)) !== digest(readonly(x.files))) return false;
    const plans = events.filter(e => e.kind === 'planned');
    if (!x.tasks.length) return !plans.length && !x.done.length && !x.handoffs?.length && x.round === 1;
    if (plans.length !== 1 || digest(plans[0].detail.tasks) !== digest(x.tasks) ||
        digest(validatePlan(x.tasks,s.write)) !== digest(x.tasks)) return false;
    const rework = events.findLast(e => e.kind === 'rework')?.detail;
    if ((rework?.round ?? 1) !== x.round) return false;
    const retained:string[] = rework?.retained ?? [];
    const steps = events.filter(e => e.kind === 'step_done').map(e => e.detail);
    const expected = [...retained, ...steps.filter(h => h.round === x.round).map(h => h.task)];
    if (new Set(expected).size !== expected.length || digest(expected) !== digest(x.done) ||
        (x.handoffs?.length ?? 0) !== expected.length) return false;
    return expected.every(id => {
      const task = x.tasks.find(t => t.id === id), h = x.handoffs?.find(h => h.task === id);
      const receipt = steps.findLast(v => v.task === id);
      return task && h && receipt && h.round === (retained.includes(id) ? 1 : x.round) &&
        h.round === receipt.round && h.revision === receipt.revision && h.proof === receipt.proof &&
        task.after.every(parent => x.done.includes(parent)) &&
        h.proof === stepProof(task,x.files,h.round,h.summary,h.revision,x.handoffs);
    });
  } catch { return false; }
}

export function retainedTasks(s: Spec, x: State, results?: CheckResult[], events?: Receipt[]): string[] {
  // One targeted retry only: a repeated failure can indicate an incomplete scope.
  if (x.round !== 1 || s.context !== 'compact' || x.modules || s.knowledge?.length || x.promptStats?.omitted ||
      !results || results.length !== s.checks.length || x.done.length !== x.tasks.length ||
      x.handoffs?.length !== x.tasks.length) return [];
  if (s.fileRework) {
    if (x.failures || x.repeated || !events || !matchingFilePlan(s,x,events) ||
        new Set(s.checks.map(c => c.script)).size !== s.checks.length || results.some(r => r.reusedFrom)) return [];
  } else if (!s.taskRework || s.auto || digest(s.tasks) !== digest(x.tasks)) return [];
  const failed = new Set<string>(), covered = new Set<string>();
  for (const [i, check] of s.checks.entries()) {
    const r = results[i], scope = s.fileRework ? check.affectedFiles : check.affectedTasks;
    if (r.id !== check.id || r.code !== 0) return [];
    if (!r.ok) {
      // Infrastructure errors, ambiguous checks and independent probes are global.
      if (!scope?.length || check.independent || r.reusedFrom || r.reason !== expectedMismatch) return [];
      for (const id of scope) failed.add(id);
    } else if (scope?.length === 1 && !r.reusedFrom && !check.independent) {
      covered.add(scope[0]);
    }
  }
  if (!failed.size) return [];
  const retained = new Set<string>();
  for (const t of x.tasks) {
    const h = x.handoffs.find((item) => item.task === t.id);
    if (!x.done.includes(t.id) || !h || h.round !== x.round ||
        h.proof !== stepProof(t, x.files, h.round, h.summary, h.revision, x.handoffs)) return [];
    // The plan is topological. An uncovered task and every descendant must rerun.
    // Multi-file tasks are indivisible. Each output needs a passing probe of
    // its own; a failing multi-file probe invalidates every named writer.
    const outputs = s.fileRework ? t.write : [t.id];
    if (outputs.every(f => covered.has(f) && !failed.has(f)) && t.after.every(id => retained.has(id))) retained.add(t.id);
  }
  return [...retained];
}

// A missing explicitly protected literal is a local pre-check failure, not a
// check verdict. Reuse only intact first-round branches with bound handoffs.
// All guards, all probes and the independent review still run on the repair.
export function retainedOnGuard(s:Spec,x:State,missing:{file:string;index?:number}[]) {
  if (!missing.length || !s.preserve?.length || x.round!==1 || x.failures || x.repeated ||
      s.context!=='compact' || s.knowledge?.length || x.promptStats?.omitted || s.developerPairs?.length ||
      x.tasks.length<2 || x.done.length!==x.tasks.length || x.handoffs?.length!==x.tasks.length ||
      (!s.auto && digest(s.tasks)!==digest(x.tasks))) return [];
  const broken = new Set<string>();
  for (const {file,index} of missing) {
    if (!index || s.preserve[index-1]?.file!==file || !s.write.includes(file) ||
        x.tasks.filter(t=>t.write.includes(file)).length!==1) return [];
    broken.add(file);
  }
  const keep = new Set<string>();
  for (const t of x.tasks) {
    const h = x.handoffs.find(item=>item.task===t.id);
    if (!h || h.round!==1 || !x.done.includes(t.id) ||
        h.proof!==stepProof(t,x.files,1,h.summary,h.revision,x.handoffs)) return [];
    if (!t.write.some(f=>broken.has(f)) && t.after.every(id=>keep.has(id))) keep.add(t.id);
  }
  return [...keep];
}

// One successful settlement is enough to remeasure. Never spin on another
// deferred request, wait for the slowest sibling, or dispatch a stale estimate.
export class AwaitSettlement extends Error {
  completed: number;
  constructor(completed:number) { super(); this.completed = completed; }
}
export const newWaitStats = () => ({ windows:0, deferrals:0, paceWindows:0, budgetWindows:0, paceMs:0, budgetMs:0 });

// Do not change the snapshot boundary of full-context batches. For compact
// tasks the order of unrelated branches is immaterial. Narrow the window after
// an execution failure rather than dispatching more speculative siblings.
export function executionWindow(s: Spec, x: State) {
  const left = x.tasks.filter((t) => !x.done.includes(t.id));
  const cap = Math.min(left.length, s.parallel ?? 2);
  if (!left.length) return { mode: 'checks', width: 0 };
  if (s.context !== 'compact') return { mode: 'snapshot', width: cap };
  if (cap === 1 || left.every((t,i) => !i || t.after.includes(left[i-1].id))) return { mode: 'serial', width: 1 };
  if (x.failures || x.repeated) return { mode: 'recovery', width: 1 };
  return { mode: 'rolling', width: cap };
}

// Provisional progress, not accepted outcomes. Use only complete developer
// receipts from this lease and round. The signal changes pacing, never limits.
export function progressPacer() {
  let measured = 0, changed = 0, spent = 0, incomplete = false, slow = false;
  return {
    // One receipt can cover two explicitly paired leaves. Count its cost
    // exactly once and only count the leaves that changed.
    record(tokens:number | undefined, modified:boolean, partnerModified=false) {
      if (tokens === undefined) { incomplete = true; return; }
      measured++;
      changed += Number(modified) + Number(partnerModified);
      spent += tokens;
    },
    sample(remaining:number, unfinished:number) {
      const cost = !incomplete && measured >= 2 && changed > 0 && Number.isSafeInteger(spent)
        ? Math.ceil(spent / changed) : undefined;
      // Protect space for the existing review output reserve. Its complete
      // prompt and budget are still independently checked at dispatch time.
      const next = cost !== undefined && unfinished > 1 && cost * unfinished + 4096 > remaining;
      const switched = slow !== next;
      slow = next;
      return { slow, switched, measured, changed, tokensPerChange:cost, remaining, unfinished };
    },
    limited: () => slow,
  };
}

export async function runDevelopers(s: Spec, x: State, run: (task: Task, gate?: () => void) => Promise<void>,
  pairs = new Map<string, Task>(), limited: () => boolean = () => false, waits = newWaitStats()) {
  const { width } = executionWindow(s, x);
  // Hold the second slot only until its partner commits. A split before dispatch
  // leaves it eligible for the next normal iteration, including serial execution.
  const partner = new Map([...pairs].map(([first, second]) => [second.id, first]));
  const ready = () => x.tasks.filter((t) => !x.done.includes(t.id) && t.after.every((id) => x.done.includes(id)) &&
    (!partner.has(t.id) || x.done.includes(partner.get(t.id)!)));
  // A full-context worker sees its siblings' snapshots. Preserve the batch boundary.
  if (s.context !== 'compact' || s.parallel === 1) {
    while (x.done.length < x.tasks.length) {
      const batch = ready().slice(0, width);
      assert(batch.length, '依赖不完整');
      const settled = await Promise.allSettled(batch.map((t) => run(t)));
      for (const result of settled) if (result.status === 'rejected') throw result.reason;
    }
    waits.windows++;
    return;
  }
  const depth = new Map<string, number>();
  for (const t of [...x.tasks].reverse()) {
    for (const id of t.after) depth.set(id, Math.max(depth.get(id) ?? 0, 1 + (depth.get(t.id) ?? 0)));
  }
  const active = new Map<string, Promise<void>>();
  let failure: { error: unknown } | undefined, deferredAt = -1;
  let paced = false, deferred = false;
  const gate = () => { if (failure) throw failure.error; };
  const launch = (t: Task) => {
    const work = run(t, gate).catch((error) => {
      if (error instanceof AwaitSettlement) {
        deferredAt = Math.max(deferredAt, error.completed);
        waits.deferrals++;
      }
      else failure ??= { error };
    }).finally(() => { active.delete(t.id); });
    active.set(t.id, work);
  };
  while (x.done.length < x.tasks.length || active.size) {
    if (!active.size) deferredAt = -1;
    let wait: 'paceMs' | 'budgetMs' | undefined;
    if (!failure) {
      const next = ready().filter((t) => !active.has(t.id))
        .sort((a, b) => (depth.get(b.id) ?? 0) - (depth.get(a.id) ?? 0));
      const slow = limited();
      const open = deferredAt === x.done.length ? 0 : Math.max(0, (slow ? 1 : width) - active.size);
      for (const t of next.slice(0, open)) launch(t);
      // Count a wall interval once, only for ready work with a free normal slot.
      // This overlaps other useful work; it is NOT a counterfactual speedup.
      if (next.length > open && active.size < width) wait = slow ? 'paceMs' : 'budgetMs';
    }
    if (!active.size && failure) throw failure.error;
    assert(active.size, '依赖不完整');
    const start = wait ? performance.now() : 0;
    await Promise.race(active.values());
    if (wait) {
      waits[wait] += performance.now() - start;
      if (wait === 'paceMs' && !paced) { paced = true; waits.paceWindows++; }
      if (wait === 'budgetMs' && !deferred) { deferred = true; waits.budgetWindows++; }
    }
  }
  gate();
  waits.windows++;
}
