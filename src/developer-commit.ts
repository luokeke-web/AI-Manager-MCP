import { assert, digest, text, type Files, type Spec, type Task } from './spec.ts';
import type { State } from './store.ts';
import { stepProof } from './execution-policy.ts';

// Stage changes without mutating shared state. A validation/storage error must
// never leave an uncommitted handoff for another concurrent task to persist.
export function stageDeveloper(s: Spec, state: State, t: Task, partner: Task | undefined,
  instance: string, answer: any) {
  const x = { ...state, done: [...state.done], handoffs: [...(state.handoffs ?? [])] };
  const writes = partner ? [...t.write, ...partner.write] : t.write;
  assert(Array.isArray(answer.files) && answer.files.length === writes.length, '交付文件数量有误');
  const edits: Files = {};
  for (const f of answer.files) {
    assert(
      writes.includes(f.path) &&
        !Object.hasOwn(edits, f.path) &&
        text(f.content, 120000) &&
        !f.content.includes('\0') &&
        Buffer.byteLength(f.content) <= 120000,
      '文件越权、重复或内容无效',
    );
    edits[f.path] = f.content;
  }
  const candidate = { ...x.files, ...edits };
  assert(JSON.stringify(candidate).length <= 320000, '候选版本过大');
  x.files = candidate;
  if (partner) {
    // One store transaction for BOTH leaves, after checking the entire reply.
    // No downstream task consumes either handoff; do not share free-form notes.
    const steps = [t, partner].map((part) => {
      const file = part.write[0];
      const revision = digest({ [file]: edits[file] });
      const proof = stepProof(part, x.files, x.round, '', revision, x.handoffs);
      x.handoffs.push({ task: part.id, round: x.round, summary: '', revision, proof });
      x.done.push(part.id);
      return { task: part.id, revision, files: [file] };
    });
    return { next:x, kind:'pair_done', detail:{ instance, round:x.round, steps } };
  }
  const summary = typeof answer.handoff === 'string' ? answer.handoff.trim().slice(0, 300) : '';
  const revision = digest(edits);
  const proof = s.taskRework || s.fileRework || s.preserve?.length ? stepProof(t, x.files, x.round, summary, revision, x.handoffs) : undefined;
  x.handoffs.push({ task: t.id, round: x.round, summary, revision, proof });
  x.done.push(t.id);
  return { next:x, kind:'step_done', detail:{
    instance, task: t.id, ...(s.fileRework ? { proof } : {}),
    received: t.after.filter((id) => state.handoffs?.some((h) => h.task === id)),
    revision,
    files: Object.keys(edits),
    round: x.round,
  } };
}
