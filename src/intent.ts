import { assert, text } from './spec.ts';
import type { Work, Request } from './work.ts';
import type { Finding } from './quality.ts';
import type { Room } from './team-board.ts';

// The user's words, not the coordinator's current interpretation, anchor this record.
export type Target = { id: string; output: string; quote: string; contains?: string; review?: 'independent' };
export type Intent = {
  original: string;
  targets: Target[];
  basis?: string;
  history: { basis: string; targets: Target[] }[];
};
export type Support = {
  support?: 'supports' | 'uncertain' | 'contradicts';
  trial?: { scenario: string; effect: string; result: string };
};
export function intent(req: Request, prior?: Intent, basis?: string): Intent {
  const original = prior?.original ?? req.wish,
    targets = structuredClone(req.targets ?? []);
  const sources = [original, ...(req.corrections ?? [])];
  const ids = req.criteria?.map((_, i) => 'C' + (i + 1)) ?? [];
  assert(
    targets.every(
      (t) =>
        ids.includes(t.id) && req.outputs?.some((o) => o.id === t.output) && sources.some((s) => s.includes(t.quote)),
    ) && new Set(targets.map((t) => t.id)).size === targets.length,
    '目标须唯一关联原话或有效更正中的原文、验收项和成果',
  );
  if (targets.length || prior?.targets.length)
    assert(ids.length === targets.length, '显式目标须覆盖全部标准；不能静默丢弃目标');
  for (const t of prior?.targets ?? []) {
    if (t.review) assert(!targets.some((n) => n.quote === t.quote && !n.review), '不能取消未被替代目标的独立复核');
  }
  const history = prior ? [...prior.history, { basis: basis!, targets: prior.targets }] : [];
  return { original, targets, history, ...(basis ? { basis } : {}) };
}
export function checkSupport(row: Finding) {
  if (row.support !== undefined)
    assert(
      ['supports', 'uncertain', 'contradicts'].includes(row.support) &&
        (row.support === 'uncertain' || row.ok === (row.support === 'supports')),
      '支持关系与验收结论矛盾',
    );
  const t = row.trial;
  if (t !== undefined)
    assert(
      row.id === 'W' &&
        t &&
        Object.keys(t).length === 3 &&
        text(t.result, 500) &&
        /[\p{L}\p{N}]/u.test(t.result) &&
        [t.scenario, t.effect].every((s) => text(s, 500) && s.trim().length >= 4) &&
        new Set([t.scenario, t.effect, row.evidence, row.observed ?? ''].map((s) => s.trim())).size === 4,
      '请说明实际试用场景与产生的效果，不要重复引文或证据',
    );
}
export function checkTarget(w: Work, f: Finding) {
  const t = w.intent?.targets.find((t) => t.id === f.id);
  if (!t || !f.ok) return;
  const out = w.plan.outputs.find((o) => o.id === t.output)!;
  assert(
    out.path ? f.file === out.path || (!!out.check && f.check === out.check) : f.artifact === out.id,
    '证据与指定目标成果不匹配',
  );
  if (t.contains) assert(f.observed?.includes(t.contains), '目标证据未覆盖指定的实际结果');
}
// Only current, eligible reviews count. Quotes and a successful process alone are not a semantic verdict.
export function activeEvidence(room: Room, revision: string) {
  const latest = new Map<string, Finding>();
  for (const r of room.quality!.history) {
    if (
      r.revision !== revision ||
      (r.task &&
        !room.swarm?.tasks.some(
          (t) => t.id === r.task && t.worker === r.member && t.state === 'passed' && t.attempts === r.attempt,
        ))
    )
      continue;
    for (const f of r.findings) latest.set(`${r.member}/${f.id}`, f);
  }
  return latest;
}
// An open target cannot be certified by the same person choosing both the quote and its meaning.
// Only an expectation bound before review, a matching check, or a recomputed result is mechanical.
function basisFor(w: Work | undefined, id: string, spec: Target | undefined, row: Finding | undefined, computed: string[]) {
  if (!w || !id.startsWith('C')) return 'general';
  if (spec?.contains) return 'literal';
  const output = w.plan.outputs.find((o) => o.id === spec?.output);
  if (output?.check && row?.check === output.check) return 'check';
  if (computed.includes(id) && w.request.calculations?.some((r) => r.id === id && (!spec || r.artifact === spec.output)))
    return 'calculation';
  return 'judgment';
}
export function coverage(room: Room, items: { id: string; target: string }[], latest: Map<string, Finding>, computed: string[] = []) {
  const lead = room.members[0];
  return items.map(({ id, target }) => {
    const spec = room.work?.intent?.targets.find((t) => t.id === id);
    const owner = latest.get(lead + '/' + id);
    const basis = basisFor(room.work, id, spec, owner, computed);
    const independent =
      basis === 'judgment' ||
      !!room.swarm ||
      room.members.length > 1 ||
      !!room.work?.plan.needsReview ||
      !!room.work?.needsIndependent ||
      !!spec?.review;
    const eligible = room.members.slice(1).filter((m) => !room.entries.some((e) => e.topic === 'work.' + m) &&
      !room.work?.implementers?.includes(m) && !Object.values(room.work?.authors ?? {}).some((a) => a.includes(m)));
    const others = eligible.map((m) => latest.get(m + '/' + id)).filter((f): f is Finding => !!f);
    const supported = (f?: Finding) => {
      if (!f?.ok || f.support !== 'supports') return false;
      if (id !== 'W' || f.check) return true;
      // An asserted effect is not an observation. The concrete result must be present
      // in an eligible, checked quotation supplied by this same reviewer on this revision.
      const member = f === owner ? lead : eligible.find((m) => latest.get(m + '/W') === f);
      return (
        !!f.trial &&
        !!member &&
        items.some((i) => {
          const row = latest.get(member + '/' + i.id);
          return row?.ok && row.support === 'supports' && row.observed?.includes(f.trial!.result);
        })
      );
    };
    const checked = others.some(
      (f) =>
        supported(f) &&
        f.evidence.trim() !== owner?.evidence.trim() &&
        (!room.work?.plan.sources.includes(id) || !!f.excerpt),
    );
    const rows = [owner, ...others].filter(Boolean);
    const state = rows.some((f) => !f!.ok && f!.support !== 'uncertain')
      ? 'failed'
      : !owner
        ? 'missing'
        : rows.some((f) => f!.support === 'uncertain')
          ? 'uncertain'
          : !supported(owner)
            ? 'pending'
            : independent && !checked
              ? 'review_required'
              : 'supported';
    return {
      id,
      target,
      ...spec,
      basis,
      leadSupport: owner?.support,
      authorSupport: !owner?.artifact || room.work?.authors[owner.artifact]?.includes(lead) ? owner?.support : undefined,
      independentSupport: checked,
      independent,
      state,
      observed: owner?.observed,
      check: owner?.check,
      artifact: owner?.artifact ?? owner?.file,
    };
  });
}
