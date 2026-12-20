import { countTokens } from './tokenizer.ts';
import type { Kind } from './routing.ts';
import type { Files, Spec, Task } from './spec.ts';

export type Snapshot = { 当前文件: Files; [key: string]: unknown };
const perTaskReserve = 4096;

// Never reference a previous turn. Keep the current file literal and describe
// the OLD version with one unambiguous, literal reverse edit. Include adjacent
// complete lines as anchors (also handles a deletion with an empty new span).
function reverseEdit(original: string, current: string) {
  if (original.length < 512 || current.length < 512 || original === current) return;
  let left = 0, right = 0;
  const limit = Math.min(original.length, current.length);
  while (left < limit && original[left] === current[left]) left++;
  while (right < limit-left && original[original.length-1-right] === current[current.length-1-right]) right++;
  if (left+right < 512) return;
  // Slice only after LF, so neither surrogate pairs nor CRLF are split.
  const lineStart = left ? current.lastIndexOf('\n', left-1) + 1 : 0;
  const start = lineStart > 1 ? current.lastIndexOf('\n', lineStart-2) + 1 : 0;
  const next = current.indexOf('\n', current.length-right);
  let end = next < 0 ? current.length : next+1;
  if (!current.slice(start,end).trim() && end < current.length) {
    // A leading blank line alone is not a usable literal anchor.
    const following = current.indexOf('\n',end);
    end = following < 0 ? current.length : following+1;
  }
  const trailing = current.length-end;
  if (start+trailing < 512 || end-start > 2048 || original.length-trailing-start > 2048) return;
  const from = current.slice(start,end), to = original.slice(start,original.length-trailing);
  if (!from.trim() || current.indexOf(from) !== start || current.lastIndexOf(from) !== start ||
      current.slice(0,start)+to+current.slice(end) !== original) return;
  return { 还原原稿时将本请求当前文件同路径中唯一的这段原文:from, 逐字替换为:to, 其余完全相同:true };
}

// A plan may add a heading and/or instructions around a whole literal field.
// Never point to a fragment or normalize punctuation, whitespace or line ends.
function extendedGoal(goal: string, data: Snapshot, mod?: Task, wrapped = false) {
  let best: { 先逐字使用?:string; 本请求字段全文:string; 紧接以下原文:string } | undefined;
  let length = 255;
  function consider(field:string, value:unknown) {
    if (typeof value !== 'string' || value.length <= length) return;
    const start = wrapped ? goal.indexOf(value) : 0;
    if (wrapped ? start < 1 || start !== goal.lastIndexOf(value) : !goal.startsWith(value)) return;
    const prefix = goal.slice(0,start), suffix = goal.slice(start+value.length);
    if (wrapped && (!prefix.trim() || !prefix.endsWith('\n'))) return;
    if ((!wrapped || suffix) && (!/^\r?\n/.test(suffix) || !suffix.trim() ||
        (value.endsWith('\r') && suffix.startsWith('\n')))) return;
    best = { ...(prefix ? { 先逐字使用:prefix } : {}), 本请求字段全文:field, 紧接以下原文:suffix };
    length = value.length;
  }
  consider('原话',data.原话);
  consider('模块.goal',mod?.goal);
  if (Array.isArray(data.逐项目标)) data.逐项目标.forEach((v,i) => consider('逐项目标第'+(i+1)+'项',v));
  return best;
}

// Lazily built once per execute, shared by planning, development and rework.
// The index holds no file names, permissions, answers or review conclusions.
// A hit is only a hint: recheck the actual literal in THIS request.
export function createLiteralIndex() {
  let fields: Map<string,{key:string; index?:number}> | undefined;
  return (data: Snapshot, content: string) => {
    if (!fields) {
      const table = new Map<string,{key:string; index?:number}>();
      function add(value:unknown, key:string, index?:number) {
        if (typeof value === 'string' && value.length >= 256 && value.trim() && !table.has(value))
          table.set(value,{key,index});
      }
      add(data.原话,'原话');
      for (const key of ['逐项目标','后续更正','能力基线']) {
        const list = data[key];
        if (Array.isArray(list)) list.forEach((v,i) => add(v,key,i));
      }
      fields = table;
    }
    const hit = fields.get(content);
    if (!hit) return;
    const {key,index} = hit, literal = data[key];
    if (index === undefined) return literal === content ? key : undefined;
    if (Array.isArray(literal) && literal[index] === content) return key+'第'+(index+1)+'项';
  };
}

function literalGoal(data: Snapshot, goal:unknown) {
  if (typeof goal !== 'string' || goal.length < 128) return;
  const index = Array.isArray(data.逐项目标) ? data.逐项目标.indexOf(goal) : -1;
  return goal === data.原话 ? '原话' : index >= 0 ? '逐项目标第' + (index+1) + '项' : undefined;
}

// Only after the engine has checked the pair, scopes and route. Neither task
// is a reference target: both can be reconstructed independently, in place.
function pairedFields(data: Snapshot) {
  const patch: Record<string,unknown> = {};
  let count=0;
  for (const key of ['任务','配对任务']) {
    const part=data[key] as Task;
    const ref=literalGoal(data,part.goal);
    if (!ref) continue;
    patch[key]={...part,goal:{与本请求字段全文相同:ref}};
    count++;
  }
  return count ? {patch,count,goals:count,originals:0,contracts:0,extensions:0,edits:0,delta:undefined} : undefined;
}

// References are always to literal data in this very request. Neither a path
// lookup nor a prior conversation is required to reconstruct the original.
function repeatedFields(data: Snapshot, write: Set<string>, kind: Kind) {
  // Keep the owner's own module literal. Only the same module's repeated goal in
  // the coordination list may point to it; all other contracts remain literal.
  const mod = data.模块 as Task | undefined;
  if (kind === 'owner' && mod && typeof mod.goal === 'string' && mod.goal.length >= 128 &&
      Array.isArray(data.协作约定) && data.协作约定.includes(mod)) {
    const list = data.协作约定.map(m => m === mod ? { ...m, goal:{ 与本请求字段全文相同:'模块.goal' } } : m);
    return { patch:{ 协作约定:list }, count:1, goals:0, originals:0, contracts:1, extensions:0, edits:0, delta:undefined };
  }
  if (kind !== 'developer') return;
  const patch: Record<string, unknown> = {};
  const delta: Record<string, unknown> = {};
  let count = 0, extensions = 0, edits = 0;
  const task = data.任务 as { goal?:unknown; write?:string[] } | undefined;
  if (!task || !Array.isArray(task.write)) return;
  if (typeof task.goal === 'string' && task.goal.length >= 128) {
    const ref = literalGoal(data,task.goal) ?? (task.goal === mod?.goal ? '模块.goal' : undefined);
    if (ref) {
      patch.任务 = { ...task, goal: { 与本请求字段全文相同:ref } };
      count++;
    } else if (task.goal.length > 256) {
      const extension = extendedGoal(task.goal, data, mod);
      if (extension) { delta.任务 = { ...task, goal:extension }; extensions++; }
    }
  }
  const goals = count;
  const before = data.修改前可写文件;
  if (before && typeof before === 'object' && !Array.isArray(before)) {
    const changes: [string,unknown][] = [];
    const original = Object.entries(before).map(([path, value]) => {
      if (typeof value !== 'string' || value.length < 128 || !write.has(path) || !task.write!.includes(path) ||
          !Object.hasOwn(data.当前文件, path)) return [path, value];
      const current = data.当前文件[path];
      if (value === current) {
        count++;
        return [path, { 与本请求当前文件中同路径内容完全相同:true }];
      }
      if (typeof current === 'string' && typeof data.本轮 === 'number' && data.本轮 > 1) {
        const edit = reverseEdit(value, current);
        if (edit) changes.push([path,edit]);
      }
      return [path,value];
    });
    patch.修改前可写文件 = Object.fromEntries(original);
    edits = changes.length;
    if (edits) delta.修改前可写文件 = Object.fromEntries([...original,...changes]);
  }
  // Do not displace an existing reverse-edit candidate with a new layout.
  if (!goals && !extensions && !edits && typeof task.goal === 'string' && task.goal.length > 256) {
    const wrapped = extendedGoal(task.goal, data, mod, true);
    if (wrapped) { delta.任务 = { ...task, goal:wrapped }; extensions++; }
  }
  return count || edits || extensions ? { patch, count, goals, originals:count-goals, contracts:0,
    extensions, edits, delta:edits || extensions ? delta : undefined } : undefined;
}

// All filtering (including knowledge eligibility) has already run. Never resolve paths here.
export async function preparePrompt(
  s: Spec, kind: Kind, model: string | undefined, header: string, data: Snapshot,
  remaining: () => number, overhead: () => number, signal: AbortSignal, outputs: 1 | 2 = 1,
  lookup = createLiteralIndex(),
) {
  const outputReserve = perTaskReserve * outputs;
  const { 项目参考摘要, 原话, 逐项目标, 已确认偏好, 当前文件, ...changing } = data;
  const stable = { 原话, 逐项目标, 已确认偏好, 项目参考摘要 };
  const write = new Set(s.write);
  const compact = s.context === 'compact' && kind !== 'review';
  const lexical = ([a]: [string, string], [b]: [string, string]) =>
    Number(write.has(a)) - Number(write.has(b)) || (a < b ? -1 : a > b ? 1 : 0);
  const originalOrder = Object.entries(当前文件).sort(lexical);
  let ordered = originalOrder;
  // Only rank already-visible data, never add a path from a different scope.
  // Keep the exact previous layout available for tight budgets and alias selection.
  if (compact && kind === 'developer' && s.readScopes) {
    const scopes = Object.values(s.readScopes).map((files) => new Set(files));
    const shared = new Set(originalOrder.map(([f]) => f).filter((f) => !write.has(f) && scopes.every((r) => r.has(f))));
    if (shared.size && !originalOrder.slice(0, shared.size).every(([f]) => shared.has(f)))
      ordered = [...originalOrder].sort(([a],[b]) => Number(shared.has(b)) - Number(shared.has(a)));
  }
  // Keep immutable requirements ahead of task-specific files. Never omit an extra
  // reference just because the order changed a tokenizer boundary.
  // Every owner already receives this same public contract. Move it before
  // private files only when no owner's goal can be a role-specific alias.
  const contracts = changing.协作约定;
  const common = compact && kind==='owner' && Array.isArray(contracts) && contracts.length>1 &&
    contracts.every(m=>typeof m?.goal==='string' && m.goal.length<128);
  let frontload = common || (compact && kind === 'developer' && !!(s.corrections?.length || s.baseline?.length));
  const { 后续更正, 能力基线, ...tail } = changing;
  if (common) delete tail.协作约定;
  const fixed = { ...stable, 后续更正, 能力基线, ...(common ? {协作约定:contracts} : {}) };
  const contents = new Set<string>();
  const mayAlias = compact && ordered.some(([name, value]) => {
    if (write.has(name) || value.length < 128) return false;
    if (contents.has(value)) return true;
    contents.add(value);
    return false;
  });
  const optional = compact ? (s.optionalRead ?? []).filter((f) => Object.hasOwn(当前文件, f) && !write.has(f)) : [];
  const maxBytes = s.maxInputBytes?.[kind];
  const maxTokens = s.maxInputTokens?.[kind];
  const paired = compact && kind==='developer' && outputs===2 && data.本轮===1 &&
    s.developerPairs?.some(([a,b])=>a===(data.任务 as Task)?.id && b===(data.配对任务 as Task)?.id);
  const refs = paired ? pairedFields(data) : compact && outputs === 1 ? repeatedFields(data, write, kind) : undefined;
  // Recompute path eligibility from the filtered snapshot. No alias chains.
  const copies = new Map<string,string>();
  if (paired || (compact && outputs === 1)) for (const [name,content] of ordered) {
    if (content.length < 256 || write.has(name) || s.preserve?.some(p => p.file === name)) continue;
    const field = lookup(data,content);
    if (field) copies.set(name,field);
  }
  const render = (keep: number, dedup: boolean, reference = false, incremental = false, link = false) => {
    const omitted = optional.slice(keep);
    const visible = ordered.filter(([path]) => !omitted.includes(path));
    const aliases: [string, string][] = [], links: [string,string][] = [];
    const seen = new Map<string, string>();
    const files = visible.filter(([name, content]) => {
      const field = link && copies.get(name);
      if (field) { links.push([name,field]); return false; }
      if (!dedup || write.has(name) || content.length < 128) return true;
      const canonical = seen.get(content);
      if (canonical === undefined) { seen.set(content, name); return true; }
      aliases.push([name, canonical]);
      return false;
    });
    const prompt = header + JSON.stringify({ ...(frontload ? fixed : stable), 当前文件: Object.fromEntries(files),
      ...(links.length ? { 只读文件内容与本请求字段全文相同:Object.fromEntries(links) } : {}),
      ...(aliases.length ? { 只读文件内容相同映射: Object.fromEntries(aliases) } : {}),
      ...(omitted.length ? { 未附可选参考: omitted } : {}), ...(frontload ? tail : changing),
      ...(reference ? refs?.patch : undefined), ...(incremental ? refs?.delta : undefined) });
    return { prompt, deduplicated: aliases.length, omitted: omitted.length,
      ...(links.length ? { literalCopies:links.length } : {}),
      ...(reference && refs?.count ? { exactReferences:refs.count } : {}),
      ...(incremental ? { deltaReferences:refs!.extensions + refs!.edits } : {}) };
  };
  let original = render(optional.length, false);
  let before = 0;
  let beforeEncoding = '';
  async function measure(keep: number, initial = false) {
    signal.throwIfAborted();
    const plain = initial ? original : render(keep, false);
    const candidates = [plain];
    if (mayAlias) {
      const aliased = render(keep, true);
      if (aliased.deduplicated) candidates.push(aliased);
    }
    const aliases = candidates[1]?.deduplicated ?? 0;
    if (refs?.count) {
      candidates.push(render(keep, false, true));
      if (aliases) candidates.push(render(keep, true, true));
    }
    // Preserve all existing candidates first. Incremental forms have to beat
    // the best previous format with exactly the same visible material.
    if (refs?.delta) {
      candidates.push(render(keep, false, true, true));
      if (aliases) candidates.push(render(keep, true, true, true));
    }
    // At most one extra serialization. Rebuild links after every optional trim;
    // the pre-existing candidates always compete first on the same material.
    let eligibleCopies = 0;
    if (copies.size) {
      const linked = render(keep,mayAlias,true,!!refs?.delta,true);
      eligibleCopies = linked.literalCopies ?? 0;
      if (eligibleCopies) candidates.push(linked);
    }
    const { counts, ...meter } = await countTokens(candidates.map((c) => c.prompt), model);
    signal.throwIfAborted();
    if (initial) { before = counts[0]; beforeEncoding = meter.encoding; }
    let candidate = plain, promptTokens = counts[0];
    // Compare complete wire representations. A new layout must beat the old
    // winner in tokens and never use more bytes, even on optional-read retries.
    for (let i = 1; i < candidates.length; i++) {
      const trial = candidates[i];
      if ((trial.exactReferences && (meter.fallback || (paired && !meter.mapped))) ||
          ((trial.deltaReferences || trial.literalCopies) && (!meter.mapped || meter.fallback))) continue;
      if (counts[i] < promptTokens && Buffer.byteLength(trial.prompt) <= Buffer.byteLength(candidate.prompt)) {
        candidate = trial;
        promptTokens = counts[i];
      }
    }
    const promptBytes = Buffer.byteLength(candidate.prompt);
    const extra = Math.max(overhead(), meter.mapped || meter.fallback ? 0 : Math.ceil(promptTokens / 10));
    const estimate = promptTokens + extra + outputReserve;
    const exceeded = maxBytes !== undefined && promptBytes > maxBytes ? 'bytes'
      : maxTokens !== undefined && promptTokens > maxTokens ? 'tokens'
      : estimate > remaining() ? 'budget' : undefined;
    // Attribute savings to lossless transformations together, against an
    // uncompressed prompt with exactly the SAME optional material and ordering.
    const reuse = { goals:refs?.goals ?? 0, originals:refs?.originals ?? 0, contracts:refs?.contracts ?? 0,
      extensions:refs?.extensions ?? 0, edits:refs?.edits ?? 0,
      copies:eligibleCopies, aliases, optional:optional.length, saved:meter.mapped && !meter.fallback ? counts[0]-promptTokens : null };
    const { prompt, ...countsByFile } = candidate;
    return { prompt, exceeded, meta: { ...meter, ...countsByFile, reuse, before: beforeEncoding === meter.encoding ? before : undefined, promptBytes, promptTokens,
      extra, estimate, outputReserve } };
  }
  let all = await measure(optional.length, true);
  if (ordered !== originalOrder && all.exceeded) {
    ordered = originalOrder;
    original = render(optional.length, false);
    all = await measure(optional.length, true);
  }
  if (frontload && all.exceeded) {
    frontload = false;
    original = render(optional.length, false);
    all = await measure(optional.length, true);
  }
  if (!all.exceeded || !optional.length) return all;
  // Keep the highest-priority prefix of optional references. Recount the final serialized prompt,
  // not the sum of individually tokenized fragments. No partial files or model-driven retries.
  let best = await measure(0);
  if (best.exceeded) return best;
  let lo = 0, hi = optional.length;
  while (hi - lo > 1) {
    const mid = Math.floor((hi + lo) / 2);
    const trial = await measure(mid);
    if (trial.exceeded) hi = mid;
    else { best = trial; lo = mid; }
  }
  return best;
}
