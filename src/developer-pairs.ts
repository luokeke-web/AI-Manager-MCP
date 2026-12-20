import { digest, type Spec, type Task } from './spec.ts';
import type { State } from './store.ts';
import type { Catalog } from './catalog.ts';
import { briefFor, route } from './routing.ts';

// No inferred sharing. A pair is two isolated, independently checked leaves;
// only the declared partner can see the other file. Retries always split.
export function developerPairs(s: Spec, x: State) {
  const eligible = new Map<string, Task>();
  if (!s.developerPairs?.length || s.auto || x.modules || s.context !== 'compact' ||
      x.round !== 1 || x.failures || x.excluded || x.repeated || s.knowledge?.length ||
      s.optionalRead?.length || s.preserve?.length || s.baseline?.length || s.corrections?.length ||
      s.checks.some((c) => c.independent) ||
      digest(s.tasks) !== digest(x.tasks)) return eligible;
  const leaf = (t: Task) => !x.done.includes(t.id) && !t.module && !t.after.length && t.write.length === 1 &&
    !x.tasks.some((other) => other.after.includes(t.id)) && t.goal.length <= 240 &&
    Object.hasOwn(s.base, t.write[0]) && x.files[t.write[0]] === s.base[t.write[0]] &&
    Buffer.byteLength(s.base[t.write[0]]) <= 1024;
  const probe = (t: Task) => s.checks.find((c) => c.affectedTasks?.length === 1 &&
    c.affectedTasks[0] === t.id && c.covers?.length === 1 && c.covers[0].startsWith('C'));
  for (const [first, second] of s.developerPairs) {
    const a = x.tasks.find((t) => t.id === first), b = x.tasks.find((t) => t.id === second);
    if (!a || !b || a.role !== b.role || !leaf(a) || !leaf(b)) continue;
    const leftCheck = probe(a), rightCheck = probe(b);
    if (!leftCheck || !rightCheck || leftCheck.script === rightCheck.script ||
        leftCheck.covers![0] === rightCheck.covers![0]) continue;
    if (s.readScopes) {
      const left = s.readScopes[first], right = s.readScopes[second];
      if (!left || !right || left.length !== right.length || !left.every((f) => right.includes(f))) continue;
    }
    eligible.set(first, b);
  }
  return eligible;
}

// Split only BEFORE a real request; never turn an ambiguous reply into a free retry.
export class SplitPair extends Error {}
export function pairRoute(s: Spec, x: State, catalog: Catalog, first: string, second: Task) {
  const parts = [first, second.id].map((id) => briefFor(s, x, 'developer', id));
  const both = route(catalog, {kind: 'developer', round: x.round, files: 2, dependencies: 0,
    goal: [s.wish, ...s.criteria, second.role, ...parts.map((p) => p.goal)].join('\n'),
    criteria: Math.max(s.criteria.length, s.checks.length)}, x.excluded);
  if (!both.model || !both.effort || both.level !== 'standard' ||
      !['exact','above'].includes(both.effortStatus) || !parts.every((part) => {
        const single = route(catalog, part, x.excluded);
        if (single.level !== 'simple' || single.model !== both.model || single.effort !== both.effort) return false;
        // A short leaf label must not hide substantive work in the original request.
        const scope = [s.wish, ...s.criteria, second.role, part.goal].join('\n');
        return route(catalog, {...part, goal:scope}, x.excluded).level === 'simple';
      })) return;
  return both;
}
