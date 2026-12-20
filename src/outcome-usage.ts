import { normalize } from './budget.ts';
import type { State } from './store.ts';
import type { Files } from './spec.ts';

// Called by full status only AFTER currentDelivery. No prompt, thread id,
// observation or pre-reservation is a usage receipt. Shared costs stay separate.
export function outcomeUsage(x: State, events: { kind: string; detail: any }[], base: Files) {
  const calls = events.filter((e) => e.kind === 'dispatch').map((e) => e.detail);
  const ids = new Set(calls.map((c) => c.instance));
  if (!x.tasks?.length || calls.length !== x.calls || ids.size !== x.calls ||
    calls.some((c) => !c.instance || (c.kind === 'developer' && !x.tasks.some((t) => t.id === c.task)))) return;
  const pairs = calls.filter((c) => c.pairedTask !== undefined);
  if (pairs.some((c) => c.kind !== 'developer' || c.task === c.pairedTask ||
      !x.tasks.some((t) => t.id === c.pairedTask))) return;
  const receipts = new Map();
  for (const { kind, detail } of events) {
    if (kind !== 'agent_finished') continue;
    const call = calls.find((c) => c.instance === detail.instance);
    if (!call || receipts.has(call.instance) || call.task !== detail.task ||
        call.kind !== detail.kind || call.round !== detail.round || call.pairedTask !== detail.pairedTask) return;
    receipts.set(call.instance, normalize(detail.usage));
  }
  function sum(group: typeof calls) {
    let input = 0, cached = 0, output = 0, unknown = 0;
    for (const call of group) {
      const u = receipts.get(call.instance);
      if (!u) { unknown++; continue; }
      input += u.input; cached += u.cached; output += u.output;
    }
    return { calls: group.length, unknown, measured: group.length - unknown,
      tokens: unknown || !Number.isSafeInteger(input + output) ? null : {input, cached, output, total: input + output} };
  }
  // Joint dispatches are indivisible. Never charge both tasks for the same
  // receipt or invent an equal split when just one leaf survives a retry.
  const joint = pairs.map((c) => ({ tasks: [c.task, c.pairedTask], round: c.round,
    retainedBy: [] as string[], cost: sum([c]) }));
  const steps = new Map();
  const completed = new Set<string>();
  for (const {kind, detail} of events) {
    if (kind !== 'step_done' && kind !== 'pair_done') continue;
    if (!detail.instance || completed.has(detail.instance)) return;
    completed.add(detail.instance);
    if (kind === 'step_done') {
      if (pairs.some((c) => c.instance === detail.instance)) return;
      steps.set(detail.task, detail);
    } else if (kind === 'pair_done') {
      const pair = pairs.find((c) => c.instance === detail.instance);
      if (!pair || pair.round !== detail.round || !Array.isArray(detail.steps) || detail.steps.length !== 2 ||
          detail.steps[0]?.task !== pair.task || detail.steps[1]?.task !== pair.pairedTask) return;
      for (const step of detail.steps) steps.set(step.task, { ...step, round: pair.round, instance: pair.instance });
    }
  }
  const outcomes = [];
  for (const t of x.tasks) {
    const h = x.handoffs?.find((r) => r.task === t.id);
    const step = steps.get(t.id);
    if (!h || !step?.instance || step.revision !== h.revision || step.round !== h.round) return;
    const attempts = calls.filter((c) => c.kind === 'developer' && c.task === t.id && !c.pairedTask);
    const index = pairs.findIndex((c) => c.instance === step.instance);
    const final = index >= 0 ? pairs[index] : attempts.find((c) => c.instance === step.instance);
    if (!final || final.round !== step.round || !receipts.has(final.instance)) return;
    if (index >= 0) joint[index].retainedBy.push(t.id);
    outcomes.push({ task: t.id, round: h.round, changed: t.write.some((path) => x.files[path] !== base[path]),
      ...(index >= 0 ? { jointIndex: index } : {}),
      accepted: sum(index >= 0 ? [] : [final]), prior: sum(attempts.filter((c) => c !== final)) });
  }
  const total = sum(calls), count = outcomes.filter((o) => o.changed).length;
  return { outcomes, ...(joint.length ? { joint } : {}), shared: sum(calls.filter((c) => c.kind !== 'developer')),
    total, perOutcome: { count, calls: count ? total.calls / count : null,
      tokens: total.tokens && count ? total.tokens.total / count : null } };
}
