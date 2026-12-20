import { containsRequired, diagramInventory, diagramReduced, protectDiagram } from './content-guard.ts';
import { tokenLimit, jobLimit } from './budget.ts';
import * as source from './source-core.mjs';
import { lstatSync, readFileSync, mkdirSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';

export const root = fileURLToPath(new URL('../', import.meta.url));
import { profile } from './provider-config.ts';
export const dataRoot = resolve(process.env.AIM_HOME || join(root, 'data'));
// A new provider configuration must never consume a previously authorized queue.
export const data = profile ? join(dataRoot, 'profiles', profile.id) : dataRoot;
export type Files = Record<string, string>;
export type Task = {
  id: string;
  role: string;
  goal: string;
  write: string[];
  after: string[];
  module?: string;
};
export type Check = {
  id: string;
  script: string;
  expected: unknown;
  modules?: string[];
  affectedTasks?: string[];
  affectedFiles?: string[];
  covers?: string[];
  independent?: boolean;
};
export type Spec = {
  wish: string;
  corrections?: string[];
  baseline?: string[];
  preserve?: { file: string; contains: string }[];
  criteria: string[];
  project: string;
  base: Files;
  write: string[];
  checks: Check[];
  // Set by freeze only. Never opt in older queued jobs via unknown check fields.
  taskRework?: true;
  fileRework?: true;
  // Explicit permission to share these two otherwise isolated snapshots.
  developerPairs?: [string, string][];
  // Explicit assertion by the job author: deterministic, candidate-only checks.
  resumeChecks?: true | 'auto';
  // Explicitly safe to overlap distinct, deterministic, read-only scripts.
  parallelChecks?: true;
  tasks: Task[];
  auto: boolean;
  rounds: number;
  preferences: string[];
  knowledge?: { definition: string; files: string[] }[];
  hierarchical?: boolean;
  modules?: Task[];
  // Author-supplied leaf plans, separate from the public module contracts.
  modulePlans?: { module: string; tasks: Task[] }[];
  parallel?: number;
  maxCalls?: number;
  maxTokens?: number;
  context?: 'compact' | 'full';
  readScopes?: Record<string, string[]>;
  optionalRead?: string[];
  maxInputTokens?: Partial<Record<'lead' | 'owner' | 'developer' | 'review', number>>;
  maxInputBytes?: Partial<Record<'lead' | 'owner' | 'developer' | 'review', number>>;
};
// Keep the TypeScript contract while using the same guards in the JS reader.
export const digest: (value: unknown) => string = source.digest;
export const assert: (ok: unknown, msg: string) => asserts ok = source.assert;
export const text: (s: unknown, limit?: number) => s is string = source.text;
export const field: (name: string) => string = source.field;
export const inside: (parent: string, path: string) => boolean = source.inside;
export const readSource: (project: string, name: string) => string | undefined = source.readSource;
export function validatePlan(tasks: Task[], write: string[]) {
  assert(Array.isArray(tasks) && tasks.length > 0 && tasks.length <= 8, '需要 1 至 8 个开发任务');
  const seen = new Set<string>(),
    names = new Set<string>();
  for (const t of tasks) {
    assert(
      text(t.id, 48) && /^[a-z0-9_-]+$/i.test(t.id) && !seen.has(t.id) && text(t.role, 120) && text(t.goal),
      '任务无效或编号重复',
    );
    assert(
      Array.isArray(t.after) &&
        new Set(t.after).size === t.after.length &&
        t.after.every((id) => seen.has(id)),
      '依赖须在当前任务之前，禁止循环',
    );
    assert(Array.isArray(t.write) && t.write.length > 0, '未声明写入范围');
    for (const name of t.write) {
      assert(write.includes(name) && !names.has(name), '写入范围越界或重叠');
      names.add(name);
    }
    seen.add(t.id);
  }
  assert(names.size === write.length, '计划未覆盖全部写入范围');
  return tasks.map(({ id, role, goal, after, write }) => ({ id, role, goal, after, write }));
}
export function loadSpec(name: string): Spec {
  return freeze(readJob(name));
}
export function readJob(name: string) {
  assert(
    typeof name === 'string' && /^(?!.*\.\.)[\p{L}\p{N}_][\p{L}\p{N}\p{M}_ .()-]{0,100}\.json$/u.test(name),
    '请提供 jobs 下的 JSON 文件名',
  );
  const jobs = join(root, 'jobs');
  assert(lstatSync(jobs).isDirectory(), '任务目录必须为真实目录');
  const file = join(jobs, name);
  assert(
    lstatSync(file).isFile() && inside(jobs, realpathSync(file)) && lstatSync(file).size <= 256000,
    '任务必须是本地普通文件',
  );
  return JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
}
// If the author supplies a map, every indexed requirement must have a declared probe.
// Legacy jobs still have to cite distinct measurements during review.
function checkCoverage(spec: Pick<Spec, 'criteria' | 'baseline' | 'corrections'>, checks: Check[]) {
  if (!checks.some((c) => c.covers !== undefined)) return false;
  const targets = new Set([
    ...spec.criteria.map((_, i) => 'C' + (i + 1)),
    ...(spec.baseline ?? []).map((_, i) => 'B' + (i + 1)),
    ...(spec.corrections ?? []).map((_, i) => 'U' + (i + 1)),
  ]);
  const covered = new Set<string>();
  for (const { covers } of checks) {
    if (covers === undefined) continue;
    assert(Array.isArray(covers) && covers.length && new Set(covers).size === covers.length &&
      covers.every((id) => targets.has(id)), 'covers 须为不重复的有效目标编号数组（C1、B1、U1 等）');
    for (const id of covers) covered.add(id);
  }
  assert(covered.size === targets.size, 'covers 未覆盖全部目标、基线和更正');
  return true;
}
export function freeze(raw: any): Spec {
  assert(
    text(raw.wish) &&
      Array.isArray(raw.criteria) &&
      raw.criteria.length > 0 &&
      raw.criteria.every((s: any) => text(s)),
    '缺原话或可验证目标',
  );
  for (const field of ['corrections', 'baseline']) {
    const items = raw[field];
    assert(items === undefined || (Array.isArray(items) && items.every((v: unknown) => text(v))),
      field + ' 须按原顺序提供非空文本数组，每项至多 8000 字');
  }
  assert(text(raw.project), '缺少项目目录');
  const project = realpathSync(resolve(root, raw.project));
  assert(lstatSync(project).isDirectory() && !inside(data, project), '项目目录无效');
  const write = raw.write,
    read = raw.read ?? [];
  assert(
    Array.isArray(write) && write.length && Array.isArray(read) && read.length + write.length <= 60,
    '声明 read 和 write 文件，最多 60 个',
  );
  const names = [...read, ...write].map(field);
  const lower = names.map((n) => n.toLowerCase());
  assert(
    new Set(lower).size === names.length && !lower.some((n) => lower.some((m) => m.startsWith(n + '/'))),
    '文件重复或路径冲突',
  );
  const base: Files = {};
  for (const f of names) {
    const v = readSource(project, f);
    if (v !== undefined) base[f] = v;
    else assert(write.includes(f), '缺只读输入 ' + f);
  }
  assert(JSON.stringify(base).length <= 240000, '单个任务输入过大，请分拆');
  // Explicit literals are invariants of the original snapshot, not new target content.
  let preserve: Spec['preserve'];
  if (raw.preserve !== undefined) {
    assert(Array.isArray(raw.preserve) && raw.preserve.length <= 30, 'preserve 须为数组，最多 30 项');
    preserve = raw.preserve.map((item: any) => {
      assert(text(item?.file, 200) && Object.hasOwn(base, item.file) && text(item.contains, 500) &&
        containsRequired(item.file, base[item.file], item.contains), 'preserve 须指向已声明的原始文件及其中已有的非空文本');
      return { file: item.file, contains: item.contains };
    });
  }
  const checks: Check[] = raw.checks;
  assert(Array.isArray(checks) && checks.length > 0 && checks.length <= 20, '需要独立检查');
  const ids = new Set();
  for (const c of checks) {
    assert(
      text(c.id, 80) &&
        !ids.has(c.id) &&
        (c.independent === undefined || typeof c.independent === 'boolean') &&
        text(c.script, 40000) &&
        Object.hasOwn(c, 'expected') &&
        c.expected !== null,
      '检查脚本或预期值无效，或编号重复',
    );
    ids.add(c.id);
  }
  assert(raw.resumeChecks === undefined || typeof raw.resumeChecks === 'boolean' || raw.resumeChecks === 'auto',
    'resumeChecks 需要布尔值或 auto');
  assert(raw.parallelChecks===undefined || typeof raw.parallelChecks==='boolean', 'parallelChecks 需要布尔值');
  assert(!raw.parallelChecks || (!raw.resumeChecks && !checks.some(c=>c.independent)),
    '并发检查不能混用独立检查或中间检查点');
  checkCoverage(raw, checks);
  const hierarchical = raw.team === 'hierarchical';
  assert(raw.team === undefined || hierarchical || raw.team === 'auto', '不支持的团队模式');
  assert(raw.modules === undefined || hierarchical, '模块声明需要 hierarchical 模式');
  assert(!raw.team || raw.tasks === undefined, '自动规划与手工执行步骤不可混用');
  const modules: Task[] | undefined =
    hierarchical && raw.modules !== undefined ? validatePlan(raw.modules, write) : undefined;
  let modulePlans: Spec['modulePlans'];
  if (raw.modulePlans !== undefined) {
    const plans = raw.modulePlans;
    assert(modules && plans && typeof plans === 'object' && !Array.isArray(plans) &&
      Object.keys(plans).length && Object.keys(plans).every(id => modules.some(m => m.id === id)),
      'modulePlans 只能为已声明的分层模块指定完整开发计划');
    modulePlans = modules.filter(m => Object.hasOwn(plans, m.id)).map(m => {
      const leaves = plans[m.id];
      assert(Array.isArray(leaves) && leaves.every(t => t && typeof t === 'object' &&
        Object.keys(t).every(k => ['id','goal','role','write','after'].includes(k))),
        '模块开发计划只允许 id、goal、role、write、after');
      return { module:m.id, tasks:structuredClone(validatePlan(leaves, m.write)) };
    });
  }
  const parallel = raw.parallel ?? 2;
  assert(Number.isInteger(parallel) && parallel >= 1 && parallel <= 4, '并发范围为 1 到 4');
  const maxCalls = raw.maxCalls ?? (hierarchical ? 36 : 24);
  assert(Number.isInteger(maxCalls) && maxCalls >= 2 && maxCalls <= 80, '每单调用预算为 2 到 80 次');
  for (const c of checks) {
    if (c.modules === undefined) continue;
    assert(
      modules &&
        Array.isArray(c.modules) &&
        c.modules.length > 0 &&
        new Set(c.modules).size === c.modules.length &&
        c.modules.every((id) => modules.some((m) => m.id === id)),
      '检查项只能引用已声明的模块',
    );
  }
  const auto = raw.team === 'auto' || hierarchical;
  const tasks = auto
    ? []
    : validatePlan(raw.tasks ?? [{ id: 'dev', goal: raw.wish, role: '开发', write, after: [] }], write);
  const rounds = raw.rounds ?? 3;
  assert(Number.isInteger(rounds) && rounds >= 1 && rounds <= 5, '最多五轮');
  // Only explicit, user-approved preferences. Never probe project-specific private folders.
  const preferences = raw.preferences ?? [];
  assert(
    Array.isArray(preferences) &&
      preferences.length <= 20 &&
      preferences.every((v: unknown) => text(v, 1000)),
    '偏好最多 20 条，每条不超过 1000 字',
  );
  const knowledge = raw.knowledge ?? [];
  assert(
    Array.isArray(knowledge) &&
      knowledge.length <= 12 &&
      knowledge.every(
        (k: any) =>
          text(k?.definition, 500) &&
          Array.isArray(k.files) &&
          k.files.length > 0 &&
          k.files.every((f: string) => read.includes(f)) &&
          new Set(k.files).size === k.files.length,
      ),
    '复用摘要只能引用工单明确授权的只读文件',
  );
  const maxTokens = tokenLimit(raw.maxTokens, jobLimit);
  assert(raw.context === undefined || ['compact', 'full'].includes(raw.context), '上下文模式无效');
  const context = raw.context ?? 'compact';
  const taskRework = checks.some((c) => c.affectedTasks !== undefined);
  // An auto plan has no task ids yet. Freeze the author's explicit attribution,
  // not an inference from the script, its output, or an owner's task wording.
  const fileRework = checks.some(c => c.affectedFiles !== undefined);
  if (fileRework) {
    assert(auto && !hierarchical && context === 'compact' && !taskRework && checks.every(c => c.modules === undefined),
      'affectedFiles 仅适用于 compact 自动计划，不能混用任务或模块归因');
    for (const {affectedFiles: scope} of checks) {
      if (scope === undefined) continue;
      assert(Array.isArray(scope) && scope.length > 0 && new Set(scope).size === scope.length &&
        scope.every(f => write.includes(f)), 'affectedFiles 只能引用已声明且不重复的可写文件');
    }
  }
  for (const { affectedTasks: scope, modules: owners } of checks) {
    if (scope === undefined) continue;
    assert(!auto && Array.isArray(raw.tasks) && context === 'compact' && owners === undefined &&
      Array.isArray(scope) && scope.length > 0 && new Set(scope).size === scope.length &&
      scope.every((id) => tasks.some((t) => t.id === id)),
      'affectedTasks 只能引用 compact 静态计划中已声明且不重复的任务');
  }
  const { readScopes, maxInputBytes, maxInputTokens, optionalRead } = raw;
  if (optionalRead !== undefined) {
    assert(context === 'compact' && Array.isArray(optionalRead) && optionalRead.length &&
      optionalRead.every((f: unknown) => read.includes(f)) && new Set(optionalRead).size === optionalRead.length,
      'optionalRead 仅允许 compact 模式下按优先级列出不重复的只读文件');
  }
  if (readScopes !== undefined) {
    const owners = modules ?? tasks;
    assert(context === 'compact' && owners.length && readScopes && typeof readScopes === 'object' &&
      !Array.isArray(readScopes) && Object.keys(readScopes).length === owners.length &&
      owners.every(({ id }) => Object.hasOwn(readScopes, id) && Array.isArray(readScopes[id]) &&
        readScopes[id].every((f: unknown) => read.includes(f)) && new Set(readScopes[id]).size === readScopes[id].length),
      'readScopes 须在 compact 模式逐项列出已声明任务或模块允许读取的 read 文件');
  }
  const pairs = raw.developerPairs;
  if (pairs !== undefined) {
    assert(!auto && Array.isArray(raw.tasks) && context === 'compact' && Array.isArray(pairs) &&
      pairs.length > 0 && pairs.length <= 4, 'developerPairs 仅接受 compact 静态计划的显式两项一组授权');
    const paired = new Set<string>();
    for (const pair of pairs) {
      assert(Array.isArray(pair) && pair.length === 2 && pair.every((id) => typeof id === 'string'), '合并授权须为两个任务编号');
      const [a,b] = pair.map((id) => tasks.find((t) => t.id === id));
      assert(a && b && a !== b && !paired.has(a.id) && !paired.has(b.id), '合并任务不存在或重复授权');
      paired.add(a.id); paired.add(b.id);
    }
  }
  for (const [field, limits] of Object.entries({ maxInputBytes, maxInputTokens })) {
    if (limits === undefined) continue;
    assert(limits && typeof limits === 'object' && !Array.isArray(limits) && Object.keys(limits).length &&
      Object.entries(limits).every(([role, n]) => ['lead', 'owner', 'developer', 'review'].includes(role) &&
        Number.isSafeInteger(n) && Number(n) > 0 && Number(n) <= 16_777_216),
      `${field} 需按角色指定正整数上限`);
  }
  return {
    project,
    wish: raw.wish,
    ...(raw.corrections === undefined ? {} : { corrections: [...raw.corrections] }),
    ...(raw.baseline === undefined ? {} : { baseline: [...raw.baseline] }),
    ...(preserve === undefined ? {} : { preserve }),
    criteria: [...raw.criteria],
    base,
    checks: structuredClone(checks),
    ...(raw.parallelChecks===true?{parallelChecks:true as const}:{}),
    ...((raw.resumeChecks === true || raw.resumeChecks === 'auto') && checks.length > 1 && !checks.some((c) => c.independent)
      ? { resumeChecks: raw.resumeChecks as true | 'auto' } : {}),
    ...(taskRework ? { taskRework: true as const } : {}),
    ...(fileRework ? { fileRework: true as const } : {}),
    ...(pairs === undefined ? {} : { developerPairs: structuredClone(pairs) }),
    write,
    tasks,
    auto,
    rounds,
    preferences,
    hierarchical,
    modules,
    ...(modulePlans ? { modulePlans } : {}),
    parallel,
    maxCalls,
    maxTokens,
    context,
    ...(readScopes === undefined ? {} : { readScopes }),
    ...(optionalRead === undefined ? {} : { optionalRead }),
    ...(maxInputTokens === undefined ? {} : { maxInputTokens }),
    ...(maxInputBytes === undefined ? {} : { maxInputBytes }),
    knowledge,
  };
}
export function materialize(dir: string, files: Files) {
  mkdirSync(dir, { recursive: true });
  for (const [name, content] of Object.entries(files)) {
    const file = join(dir, field(name));
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, content, { flag: 'wx' });
  }
}
export function unchanged(dir: string, files: Files) {
  try {
    const names = readdirSync(dir, { recursive: true, withFileTypes: true });
    return (
      names.every((e) => !e.isSymbolicLink()) &&
      names.filter((e) => !e.isDirectory()).length === Object.keys(files).length &&
      Object.entries(files).every(([name, v]) => readSource(dir, name) === v)
    );
  } catch {
    return false;
  }
}
export function fresh(spec: Spec) {
  try {
    return [...new Set([...Object.keys(spec.base), ...spec.write])].every(
      (f) => readSource(spec.project, f) === spec.base[f],
    );
  } catch {
    return false;
  }
}
export const expectedMismatch = '实测值与管理端预期不一致';
export function compare(checks: Check[], results: import('./verify.ts').CheckResult[]) {
  // Collect every difference before deciding. Rework needs all failed cases in one round.
  let passed = checks.length > 0 && results.length === checks.length;
  for (let i = 0; i < Math.max(results.length, checks.length); i++) {
    const c = checks[i];
    const r = results[i];
    if (!r) {
      passed = false;
      continue;
    }
    if (!c || r.id !== c.id) {
      r.ok = false;
      r.reason = '检查项编号不匹配';
    } else if (r.ok && !isDeepStrictEqual(c.expected, r.observed)) {
      r.ok = false;
      r.reason = expectedMismatch;
    }
    if (!r.ok) passed = false;
  }
  return passed;
}

export function lostPreservation(s: Spec, files: Files) {
  const missing:{file:string;index?:number;reason?:string}[]=(s.preserve ?? []).flatMap(({ file, contains }, i) =>
    Object.hasOwn(s.base, file) && Object.hasOwn(files, file) &&
    containsRequired(file, s.base[file], contains) && containsRequired(file, files[file], contains)
      ? [] : [{ index: i + 1, file }]);
  if(protectDiagram(s))for(const file of s.write){
    if(!/\.(svg|html?|xhtml)$/i.test(file) || !Object.hasOwn(s.base,file) || missing.some(m=>m.file===file))continue;
    if(diagramReduced(diagramInventory(s.base[file]),diagramInventory(files[file]??'')))
      missing.push({file,reason:'原图文字或连线丢失'});
  }
  return missing;
}

export type Evidence = Pick<import('./verify.ts').CheckResult, 'id' | 'code' | 'observed'>;
type Finding = {
  ok: boolean;
  finding: string;
  checkId: string;
  evidence: string;
  counterexample: string;
};
type Indexed = Finding & { index: number };
export type Review = {
  revision: string;
  verdict: 'pass' | 'revise' | 'question';
  reason: string;
  intent: Finding;
  preservation: Finding;
  omissions: string[];
  regressions: string[];
  corrections: Indexed[];
  baseline: Indexed[];
  outcomes: Indexed[];
};

function specific(value: unknown) {
  if (!text(value)) return false;
  const words = value.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
  return words.length >= 6 && new Set(words).size >= 4 &&
    !/^(?:ok|yes|pass(?:ed)?|tested|all|checks?|tests?|looksgood|good|works|verified|success|done|placeholder|none|na|todo|tbd|全部|所有|每项|均|已|经|的|满足了|符合了|完成|检查|测试|目标|各项|验收|验证|核实|核对|复核|通过|符合|满足|预期|要求|正常|无|没有|未发现|问题|遗漏|回退|退化|反例|已排除|不适用|待补充)+$/.test(words);
}

// Return the actual observation location. Quoting a whole object and quoting one of its
// fields are overlapping evidence. Two snippets of the same string are one measurement.
type Citation = { path: string; key: string; value: unknown };
function locateQuote(value: unknown, quote: string): Citation | undefined {
  const root = { path: '', key: '', value };
  if (typeof value === 'string')
    return value === quote || (quote.trim().length >= 8 && value.includes(quote)) ? root : undefined;
  if (JSON.stringify(value) === quote) return root;
  const pending: Citation[] = [root];
  while (pending.length) {
    const entry = pending.pop()!;
    if (!entry.value || typeof entry.value !== 'object') continue;
    for (const [key, item] of Object.entries(entry.value)) {
      const prefix = Array.isArray(entry.value) ? '' : JSON.stringify(key) + ':';
      const path = entry.path + '/' + key.replaceAll('~', '~0').replaceAll('/', '~1');
      const child = { path, key, value: item };
      if (quote.startsWith(prefix) && prefix + JSON.stringify(item) === quote) return child;
      if (item && typeof item === 'object') pending.push(child);
    }
  }
}

// A successful launch or bare acknowledgement does not establish a second capability.
// Retain measured zero, false, nullable fields and domain-specific named flags.
const acknowledgement = /^(?:true|ok|pass(?:ed)?|success(?:ful)?|works|isopen|opens?|opened|canopen|loaded|ready|visible|正常|通过|成功|已打开|可打开|能打开|可以打开|打开成功)(?:true|1)?$/i;
function measured(value: unknown, key: string): boolean {
  if (value && typeof value === 'object')
    return Object.entries(value).some(([name, item]) => measured(item, name));
  if (value === true) return !!key && !/^\d+$/.test(key) && !acknowledgement.test(key);
  if (typeof value !== 'string') return true;
  const normalized = value.normalize('NFKC').replace(/[^\p{L}\p{N}]/gu, '');
  return !!normalized && !acknowledgement.test(normalized);
}

// Both the execution gate and subsequent delivery lookups check the same record. A rejection is
// actionable feedback. A malformed positive answer is a protocol error, never an approval.
export function reviewDecision(s: Spec, revision: string, evidence: Evidence[], a: Review): Review['verdict'] {
  assert(a?.revision === revision, '复核版本与本轮候选不一致');
  assert(['pass', 'revise', 'question'].includes(a.verdict) && text(a.reason), '复核结论或原因无效');
  if (a.verdict !== 'pass') return a.verdict;
  for (const issues of [a.omissions, a.regressions]) {
    assert(Array.isArray(issues) && issues.every((v) => text(v)), '复核缺少原话遗漏或能力损失清单');
    if (issues.length) return 'revise';
  }
  const rows: { row: Finding; target: string }[] = [
    { row: a.intent, target: '' }, { row: a.preservation, target: '' },
  ];
  for (const [key, prefix, items] of [
    ['corrections', 'U', s.corrections ?? []], ['baseline', 'B', s.baseline ?? []], ['outcomes', 'C', s.criteria],
  ] as const) {
    const group = a[key];
    assert(Array.isArray(group) && group.length === items.length &&
      group.every((row, i) => row?.index === i + 1), key + ' 复核缺项或顺序错误');
    assert(new Set(group.map((row) => row.finding?.trim())).size === group.length,
      key + ' 不能照抄相同观察');
    for (const row of group) rows.push({ row, target: prefix + row.index });
  }
  assert(rows.every(({ row }) => typeof row?.ok === 'boolean'), '缺少原话、原有能力或逐项复核结论');
  if (rows.some(({ row }) => !row.ok)) return 'revise';

  const mapped = checkCoverage(s, s.checks);
  const observed = new Map<string, { check: Check; value: unknown }>();
  assert(Array.isArray(evidence) && evidence.length === s.checks.length, '复核缺少本版实测结果');
  for (const [i, check] of s.checks.entries()) {
    const result = evidence[i];
    assert(result?.id === check.id && result.code === 0 && isDeepStrictEqual(check.expected, result.observed),
      '复核实测结果与本版预期不一致');
    observed.set(check.id, { check, value: result.observed });
  }
  // verify() can share the same probe between check IDs. Renaming such a check must
  // not manufacture another measurement. Summary rows can cite the indexed evidence.
  const used = new Map<string, string[]>();
  const multiple = rows.length > 3; // two summaries plus more than one indexed requirement
  for (const { row, target } of rows) {
    const result = observed.get(row.checkId);
    assert(result && text(row.evidence), '复核证据未引用本版实测值');
    const citation = locateQuote(result.value, row.evidence);
    assert(citation, '复核证据未引用本版实测值');
    assert(specific(row.finding) && specific(row.counterexample) && row.finding.trim() !== row.counterexample.trim(),
      '复核缺少具体观察或反例排查');
    if (!target) continue;
    const { check } = result;
    assert(!mapped || check.covers?.includes(target), target + ' 未引用 covers 指定的检查');
    if (!multiple) continue;
    assert(measured(citation.value, citation.key), target + ' 不能仅凭能打开或空泛成功状态验收');
    const previous = used.get(check.script) ?? [];
    const path = citation.path + '/';
    assert(previous.every((p) => !p.startsWith(path) && !path.startsWith(p)),
      target + ' 重复引用同一实测，请分别提供不同字段或独立检查');
    previous.push(path);
    used.set(check.script, previous);
  }
  return 'pass';
}
