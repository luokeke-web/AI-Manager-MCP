import { modelId, type Catalog, type ModelInfo } from './catalog.ts';
import { assert } from './spec.ts';

// Provider-neutral declarations. Labels are supplied by the host, not inferred from model names.
export const effortNames = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'];
export const labels = {
  type: 'array',
  minItems: 1,
  maxItems: 16,
  uniqueItems: true,
  items: { type: 'string', pattern: '^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$' },
};
export function checkLabels(v: unknown) {
  assert(
    Array.isArray(v) &&
      v.length >= 1 &&
      v.length <= 16 &&
      new Set(v).size === v.length &&
      v.every((x) => typeof x === 'string' && new RegExp(labels.items.pattern).test(x)),
    '能力或依赖标识无效',
  );
}
export const hostSchema = {
  type: 'array',
  minItems: 1,
  maxItems: 64,
  description: '当前创建工具实际允许的模型、档位、可选能力及生命周期。',
  items: {
    type: 'object',
    required: ['id', 'efforts'],
    additionalProperties: false,
    properties: {
      id: { type: 'string', maxLength: 96 },
      efforts: {
        type: 'array',
        minItems: 1,
        maxItems: 6,
        uniqueItems: true,
        items: { type: 'string', enum: effortNames },
      },
      capabilities: labels,
      probes: {type:'array',minItems:1,maxItems:96,items:{type:'object',additionalProperties:false,
        required:['capability','effort','receipt','ok','at'],properties:{
          capability:labels.items, effort:{type:'string',enum:effortNames}, receipt:{type:'string',format:'uuid'},
          ok:{type:'boolean'},at:{type:'integer',minimum:1},
        }}},
      lifecycle: { type: 'string', enum: ['reusable', 'single_use'] },
    },
  },
};
export function checkHost(list: ModelInfo[]) {
  assert(
    Array.isArray(list) &&
      list.length > 0 &&
      list.length <= 64 &&
      new Set(list.map((m) => m?.id)).size === list.length,
    '宿主模型或推理档位清单无效',
  );
  const receipts = new Set<string>();
  for (const m of list) {
    assert(
      modelId(m?.id) &&
        Object.keys(m).every((k) => Object.hasOwn(hostSchema.items.properties, k)) &&
        Array.isArray(m.efforts) &&
        m.efforts.length > 0 &&
        m.efforts.length <= 6 &&
        new Set(m.efforts).size === m.efforts.length &&
        m.efforts.every((e) => effortNames.includes(e)) &&
        (m.lifecycle === undefined || ['reusable', 'single_use'].includes(m.lifecycle)),
      '宿主模型或推理档位清单无效',
    );
    if (m.capabilities !== undefined) checkLabels(m.capabilities);
    if (m.probes !== undefined) {
      assert(Array.isArray(m.probes) && m.probes.length > 0 && m.probes.length <= 96, '实测能力清单无效');
      const pairs = new Set<string>();
      for (const p of m.probes) {
        assert(p && Object.keys(p).length === 5 && m.capabilities?.includes(p.capability) && m.efforts.includes(p.effort) &&
          typeof p.ok === 'boolean' && Number.isSafeInteger(p.at) && p.at > 0 && p.at <= Date.now() &&
          typeof p.receipt === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(p.receipt) &&
          !receipts.has(p.receipt.toLowerCase()) && !pairs.has(p.capability+'/'+p.effort),
          '实测须对应宿主已声明能力和档位，使用唯一回执、有效时间与通过状态');
        receipts.add(p.receipt.toLowerCase());
        pairs.add(p.capability+'/'+p.effort);
      }
    }
  }
}
export function intersect(host: ModelInfo[], directory?: Catalog): Catalog {
  checkHost(host);
  if (!directory) return { source: 'host', models: host };
  return {
    ...directory,
    source: directory.source + ' ∩ host',
    models: directory.models.flatMap((m) => {
      const allowed = host.find((h) => h.id === m.id);
      if (!allowed) return [];
      const efforts = m.efforts.filter((e) => allowed.efforts.includes(e));
      const { capabilities, lifecycle, probes: _directoryProbes, ...base } = m;
      return efforts.length
        ? [
            {
              ...base,
              ...allowed,
              efforts,
              ...(allowed.capabilities && capabilities
                ? { capabilities: capabilities.filter((c) => allowed.capabilities!.includes(c)) }
                : {}),
              ...(lifecycle === 'single_use' ? { lifecycle } : {}),
            },
          ]
        : [];
    }),
  };
}
// Explicit opt-in per capability: a measured capability must be proven at the exact
// effort. Never broaden declarations, promote a failed probe, or infer tool support
// from task completion. Receipts are host attestations, not independent grading.
export function matchCapabilities(c: Catalog, needs: string[], now = Date.now()) {
  if (!needs.length) return c;
  return { ...c, models: c.models.flatMap((m) => {
    if (!needs.every((n) => m.capabilities?.includes(n))) return [];
    const efforts = m.efforts.filter((effort) => needs.every((n) => {
      const observations = m.probes?.filter((p) => p.capability === n);
      return !observations?.length || observations.some((p) => p.effort === effort && p.ok && now >= p.at && now-p.at < 86400000);
    }));
    return efforts.length ? [{...m, efforts}] : [];
  }) };
}

// When capability profiles are present, use the smallest sufficient effort and host
// default as a tie-breaker. Never infer the ability to use a tool from a model id.
export function chooseDeclared(c: Catalog, floor: number, rejected: string[], needs: string[] = []) {
  const options = c.models
    .filter((m) => !rejected.includes(m.id))
    .flatMap((m) =>
      m.efforts
        .filter((e) => effortNames.indexOf(e) >= floor)
        .map((e) => ({
          model: m.id,
          reasoning_effort: e,
          rank: effortNames.indexOf(e),
          measured: needs.filter(n => m.probes?.some(p => p.capability === n && p.effort === e && p.ok)).length,
          preferred: m.isDefault || m.id === c.configuredModel ? 1 : 0,
        })),
    );
  const best = options.sort((a, b) => a.rank - b.rank || b.measured - a.measured || b.preferred - a.preferred)[0];
  return best ? { model: best.model, reasoning_effort: best.reasoning_effort } : undefined;
}
