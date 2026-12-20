import { effortNames, matchCapabilities, chooseDeclared } from './host.ts';
import { modelId, type Catalog } from './catalog.ts';
import { route } from './routing.ts';
import { assert } from './spec.ts';

export const levels = ['simple', 'standard', 'complex', 'critical'] as const;
export type Complexity = (typeof levels)[number];
export { effortNames, checkHost, hostSchema, intersect } from './host.ts';
export type Profile = { model: string; reasoning_effort: string };
export function checkProfile(a: any) {
  if (a.model !== undefined || a.reasoning_effort !== undefined)
    assert(a.ok && modelId(a.model) && effortNames.includes(a.reasoning_effort), '实际模型与档位须一起核实');
}
export function same(a?: Profile, b?: Profile) {
  return !!a && !!b && a.model === b.model && a.reasoning_effort === b.reasoning_effort;
}
type Part = {
  needs?: string[];
  kind: string;
  after: string[];
  files: string[];
  attempts: number;
  risk: boolean;
  complexity?: Complexity;
};
// Deliberately avoid domain vocabulary. The host judges meaning; structural signals impose floors.
export function assignModel(directory: Catalog, t: Part, rejected: string[] = [], stage?: string) {
  const reasons: string[] = [];
  let index = t.complexity ? levels.indexOf(t.complexity) : 1;
  if (t.complexity) reasons.push('子任务判断 ' + t.complexity);
  else if (stage) {
    index = Math.max(0, effortNames.indexOf(stage) - 1);
    reasons.push('沿用阶段判断 ' + stage);
  }
  function floor(n: number, reason: string) {
    index = Math.max(index, n);
    reasons.push(reason);
  }
  if (t.kind === 'verify') floor(2, '独立复核');
  if (t.risk) floor(2, '风险已标记');
  if (t.after.length >= 2 || t.files.length >= 5) floor(2, '多项依赖或较大范围');
  else if (t.after.length || t.files.length > 1) floor(1, '有依赖或多项成果');
  if (t.attempts) floor(t.attempts >= 2 ? 3 : 2, '第 ' + (t.attempts + 1) + ' 轮执行');
  const target = effortNames[index + 1];
  const needs = t.needs ?? [];
  directory = matchCapabilities(directory, needs);
  if (needs.length) reasons.push('任务要求 ' + needs.join(', '));
  const declared = !!needs.length || directory.models.some((m) => m.lifecycle || m.capabilities);
  const result = declared
    ? undefined
    : route(directory, { kind: 'developer', goal: '', workEffort: target }, { models: rejected, efforts: [] });
  const choice = declared
    ? chooseDeclared(directory, index + 1, rejected, needs)
    : result?.model && result.effort && ['exact', 'above'].includes(result.effortStatus)
      ? { model: result.model, reasoning_effort: result.effort }
      : undefined;
  const profile = directory.models.find(m => m.id === choice?.model);
  const measured = needs.filter(n => profile?.probes?.some(p => p.capability === n && p.effort === choice?.reasoning_effort && p.ok));
  if (measured.length) reasons.push('宿主同档实测 ' + measured.join(', '));
  return {
    choice,
    ...(needs.length && choice ? {capabilityEvidence: {measured, declaredOnly: needs.filter(n=>!measured.includes(n))}} : {}),
    target,
    needs,
    lifecycle: profile?.lifecycle,
    level: levels[index],
    source: directory.source,
    reasons: reasons.length ? reasons : ['常规子任务'],
    candidates: directory.models
      .filter((m) => !rejected.includes(m.id) && m.efforts.some((e) => effortNames.indexOf(e) >= index + 1))
      .map((m) => m.id),
    warning: choice
      ? result?.warning
      : needs.length && !directory.models.length
        ? '没有明确支持全部所需能力的宿主模型'
        : '没有满足目标档位的可用模型，请核对工具能力和目录',
  };
}
export type Selection = ReturnType<typeof assignModel>;
