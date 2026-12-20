import { assert, digest } from './spec.ts';
import { checkLabels } from './host.ts';
import type { Room } from './team-board.ts';
import type { Work } from './work.ts';

type Input = {
  id: string;
  kind: 'fact' | 'decision';
  value: string;
  source: string;
  reason: string;
  previous?: string;
  dependsOn?: string[];
  status?: 'current' | 'disputed';
};
export type SharedEntry = Omit<Input, 'status'> & {
  version: string;
  at: number;
  status: 'current' | 'disputed' | 'stale';
  inputs: { id: string; version: string }[];
};
export type Shared = { entries: SharedEntry[]; history: SharedEntry[] };
export function inputs(w: Work | undefined, ids: string[] = []) {
  return ids.map((id) => {
    const row = w?.shared?.entries.find((e) => e.id === id);
    assert(row?.status === 'current', '共享依据缺失、存在争议或已失效：' + id);
    return row;
  });
}
// Task edges are topologically ordered. Shared entries may be amended in any order, so compute a closure.
export function share(room: Room, f: Input) {
  checkLabels([f.id]);
  if (f.dependsOn) checkLabels(f.dependsOn);
  const w = room.work!,
    s = room.swarm;
  assert(!s?.aborted, '已中止的工作不可更新');
  const data = (w.shared ??= { entries: [], history: [] });
  const old = data.entries.find((e) => e.id === f.id);
  assert(f.previous === old?.version && (!old || old.kind === f.kind), '依据版本已变化或类别不一致，请重新核对');

  const affected = new Set([f.id]);
  for (let size = 0; size !== affected.size; ) {
    size = affected.size;
    for (const e of data.entries) if (e.inputs.some((i) => affected.has(i.id))) affected.add(e.id);
  }
  assert(!f.dependsOn?.some((id) => affected.has(id)), '共享依据不能循环依赖');
  const refs = inputs(w, f.dependsOn).map(({ id, version }) => ({ id, version }));
  // Compare the complete effective record after both version guards. Identical
  // text with changed provenance or updated dependencies is still a new input.
  if (old && old.status === (f.status ?? 'current') && old.value === f.value &&
      old.source === f.source && old.reason === f.reason && digest(old.inputs) === digest(refs)) {
    return { state:old.status, id:f.id, version:old.version, unchanged:true, stale:[], tasks:[], delivered:false };
  }
  assert((old || data.entries.length < 100) && data.history.length < 500, '单内共享记录达到上限，请分阶段处理');
  const next: SharedEntry = {
    ...structuredClone(f),
    inputs: refs,
    version: digest([f, refs]),
    at: Date.now(),
    status: f.status ?? 'current',
  };
  if (old) {
    data.history.push(old);
    data.entries.splice(data.entries.indexOf(old), 1);
  }
  for (const e of data.entries) if (affected.has(e.id)) e.status = 'stale';
  data.entries.push(next);
  const tasks = new Set<string>();
  if (s) {
    delete s.accepted;
    for (const t of s.tasks) {
      if (t.state === 'rejected' || (!t.uses?.some((id) => affected.has(id)) && !t.after.some((id) => tasks.has(id))))
        continue;
      tasks.add(t.id);
      // Never free a live editor lease or issue a second write on the same scope.
      if (t.state === 'running') t.obsolete = true;
      else t.state = 'stale';
    }
  }
  return {
    state: next.status,
    id: f.id,
    version: next.version,
    stale: [...affected].slice(1),
    tasks: [...tasks],
    delivered: false,
  };
}
