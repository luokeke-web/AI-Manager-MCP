import type { Catalog, ModelInfo } from './catalog.ts';
import { assert, field, text, type Spec } from './spec.ts';
import type { State } from './store.ts';
import { moduleLeaves } from './teams.ts';

export const kinds = ['lead', 'owner', 'developer', 'review'] as const;
export type Kind = (typeof kinds)[number];
export type Brief = {
  kind: Kind;
  workEffort?:string;
  goal: string;
  files?: number;
  dependencies?: number;
  criteria?: number;
  round?: number;
};
// Count only the proposed scope. Never resolve, store or read the supplied paths.
function plannedFileKey(value: unknown): string {
  assert(text(value, 200), '需要有效的相对文件名');
  const path = value.replaceAll('\\', '/');
  try {
    field(path);
  } catch {
    throw new Error('不支持的项目相对路径');
  }
  assert(!/(?:^|\/)(?:com|lpt)[¹²³](?:\.|\/|$)/i.test(path), '不支持的设备名');
  // Uppercase a single UTF-16 unit at a time. Preserve surrogate pairs and expansions.
  return path.replace(/[\s\S]/g, unit => {
    const folded = unit.toUpperCase();
    return folded.length === 1 ? folded : unit;
  });
}

export function parseBrief(input: unknown): Brief {
  assert(input && typeof input === 'object' && !Array.isArray(input), '无效的派单范围');
  const { paths, ...b } = input as Brief & { paths?: unknown };
  if (Object.hasOwn(input, 'paths')) {
    assert(!Object.hasOwn(b, 'files'), '文件清单和文件数只能提供一项');
    assert(Array.isArray(paths) && paths.length > 0 && paths.length <= 1024, '文件清单应为 1 至 1024 项');
    b.files = new Set(Array.from(paths, plannedFileKey)).size;
  }
  assert(kinds.includes(b.kind) && text(b.goal), '请提供任务角色和脱敏目标');
  assert(Object.keys(b).every(k => ['kind','goal','files','dependencies','criteria','round'].includes(k)), '未知任务字段');
  for (const key of ['files','dependencies','criteria','round'] as const) {
    const n = b[key];
    assert(n === undefined || (Number.isSafeInteger(n) && n >= (key === 'round' ? 1 : 0) && n <= 100000), '任务范围无效');
  }
  return b;
}

// Use only goal and scope metadata. Never score source code, model instructions or test scripts.
export function briefFor(s: Spec, x: Pick<State,'tasks'|'modules'|'round'>, kind: Kind, task: string): Brief {
  const part = kind === 'developer' ? x.tasks.find(t => t.id === task)
    : kind === 'owner' ? x.modules?.find(m => m.id === task) : undefined;
  const full = !part || part.write.length === s.write.length;
  // Check ownership is defined on modules, not the generated module:leaf identifiers.
  const moduleId = kind === 'owner' ? part?.id : part?.module;
  const module = moduleId ? x.modules?.find(m => m.id === moduleId) : undefined;
  const scopedChecks = module ? s.checks.filter(c => c.modules?.includes(module.id)).length : undefined;
  const corrections = s.corrections ?? [];
  const baselineCount = s.baseline?.length ?? 0;
  // Explicit preservation constraints apply to every part. Do not include baseline
  // contents or check scripts in the routing text or the returned explanation.
  const goals = [kind === 'developer' && module?.goal, part?.goal];
  if (full) goals.push(s.wish, ...corrections, ...s.criteria);
  if (baselineCount) goals.push('保留基线');
  return {
    kind, round: x.round,
    goal: goals.filter(Boolean).join('\n'),
    files: part?.write.length ?? s.write.length,
    dependencies: part?.after.length ?? (x.modules ?? x.tasks).reduce((sum, t) => sum + t.after.length, 0),
    criteria: full ? Math.max(s.criteria.length + corrections.length + baselineCount, s.checks.length) : scopedChecks,
  };
}

const risk = /分布式|跨(?:服务|库|系统|租户|模块)|多租户|架构(?:设计|重构|迁移)|数据(?:库)?迁移|数据一致性|幂等|事务|并发|死锁|权限|鉴权|支付|结算|资金|容灾|故障切换|全链路|生产上线|\b(?:distributed|migration|transactions?|concurrency|deadlocks?|auth(?:orization|entication)?|payments?|failover|multi-tenant|cross-service)\b/i;
// A single document can encode an entire system. Evaluate its scope and acceptance
// requirements before treating any mention of copy or CSS as a local edit.
const structure = /架构(?:图|视图|全景图|关系图|改造|可视化)|拓扑图|数据流图|流程图|时序图|部署图|节点.{0,12}连线|(?:整体|全局|系统性|复杂)(?:改造|改版|重绘|重排|重做|重设计)|重构|重新设计|\b(?:(?:architecture|topology|data[ -]flow|sequence|deployment)[ -]diagrams?|redesign|refactor)\b/i;
const baseline = /(?:保留|保持|保全|保住|遵循|对照|对比|还原|沿用|兼容|保护)[^，。；\n]{0,12}基线|(?:功能|能力|验收)基线|基线(?:不变|保留|对比|核对|一致)|\b(?:preserve|retain|keep|match|compare)\b.{0,24}\bbaseline\b/i;
const preservation = /(?:保留|保持|保全)(?:原有|现有|全部|所有|全量)(?:功能|能力|内容|信息|交互|结构|模块|节点|连线)|(?:原有|已有|现有)(?:功能|能力|内容|交互)(?:必须|全部|都要)?保留/;
const integrity = /完整性|完整保留|无损|无遗漏|逐项(?:核验|核对|验收)|功能退化|(?:不|严禁|禁止)(?:得|可|能)?(?:丢失|遗漏|缺失|删减|缩水|漏项|退化)|\b(?:completeness|integrity|lossless)\b/i;
const independent = /独立(?:验收|复核|复验|验证|审查|评审|测试)|交叉(?:验收|验证)|\bindependent (?:acceptance|review|verification|validation|audit)\b/i;
const substantive = /改造|改版|重写|重绘|重做|逻辑|接口|数据处理|参数校验|新增功能|实现功能|\b(?:api|logic|rewrite)\b/i;
const routine = /文案|拼写|错别字|样式|对齐|颜色|注释|提示语|按钮文字|改名|格式化|\b(?:typo|rename|css|comment|copywriting)\b/i;
function assess(b: Brief) {
  const reasons: string[] = [];
  if(b.workEffort){
    const review=b.kind==='review';
    const target=review && b.workEffort!=='max'?'xhigh':b.workEffort;
    return {target,level:target==='xhigh'||target==='max'?'complex':target==='medium'?'simple':'standard',reasons:[review?'独立复核':'按主导者对当前任务的判断选择']} as const;
  }
  const round = b.round ?? 1;
  if (round > 1) reasons.push(`返工第 ${round} 轮`);
  if (b.kind === 'lead') reasons.push('全单规划');
  if (b.kind === 'review' || independent.test(b.goal)) reasons.push('独立验收');
  if (structure.test(b.goal)) reasons.push('架构图或结构性改造');
  if (baseline.test(b.goal) || preservation.test(b.goal)) reasons.push('保留或对照基线');
  if (integrity.test(b.goal)) reasons.push('完整性约束');
  if (risk.test(b.goal)) reasons.push('跨系统或高风险业务');
  if ((b.files ?? 1) >= 5) reasons.push('涉及至少 5 个文件');
  if ((b.dependencies ?? 0) >= 2) reasons.push('多项前置依赖');
  if ((b.criteria ?? 1) >= 5) reasons.push('多项验收约束');
  if (reasons.length) return { level: 'complex', target: round >= 3 ? 'max' : 'xhigh', reasons } as const;
  const local = b.kind === 'developer' && (b.files ?? 1) <= 1 && !b.dependencies && (b.criteria ?? 1) <= 2;
  if (local && routine.test(b.goal) && !substantive.test(b.goal))
    return { level: 'simple', target: 'medium', reasons: ['单点低风险改动'] } as const;
  return { level: 'standard', target: 'high', reasons: [b.kind === 'owner' ? '模块规划' : '常规开发'] } as const;
}

const efforts = ['none','minimal','low','medium','high','xhigh','max','ultra'];
// Rank only settings we can actually request. Meet the target before considering
// a lower effort or an unspecified model default, even on the preferred family.
function choose(catalog: Catalog, excluded: Exclusions, target: string, family: 'astra' | 'sol') {
  const index = efforts.indexOf(target);
  const order = [...efforts.slice(index), ...efforts.slice(0, index).reverse()];
  const preferred = family === 'astra' ? /(?:^|[-_/.])astra(?:$|[-_.])/i : /(?:^|[-_/.])sol(?:$|[-_.])/i;
  function candidate(m: ModelInfo) {
    const effort = excluded.efforts.includes(m.id) ? undefined : order.find(e => m.efforts.includes(e));
    const rank = effort ? order.indexOf(effort) : order.length;
    const preference = preferred.test(m.id) ? 0 : m.id === catalog.configuredModel ? 1 : m.isDefault ? 2 : 3;
    return { model:m.id, effort, rank, preference };
  }
  return catalog.models.filter(m => !excluded.models.includes(m.id)).map(candidate)
    .sort((a,b) => a.rank - b.rank || a.preference - b.preference || b.model.localeCompare(a.model, 'en', {numeric:true})).at(0);
}
export type Exclusions = { models: string[]; efforts: string[] };
export function route(catalog: Catalog, brief: Brief, excluded: Exclusions = {models:[], efforts:[]}) {
  const {target, level, reasons} = assess(brief);
  if (catalog.routes) {
    const id = catalog.routes[brief.kind];
    const entry = catalog.models.find(m => m.id === id && !excluded.models.includes(m.id));
    const effort = entry && !excluded.efforts.includes(id)
      ? efforts.slice(efforts.indexOf(target)).find(e => entry.efforts.includes(e)) : undefined;
    const blocked = !entry || (!!entry.efforts.length && !effort);
    const warning = blocked ? '角色没有达到目标档位的可用模型，禁止跨服务回退' :
      !effort ? '本服务未声明可选推理档位，使用已授权模型的默认设置' : undefined;
    return { level, model:blocked ? undefined : id, provider:entry?.provider, effort,
      source:catalog.source, reasons:[...reasons,'按显式角色绑定选择服务'], targetEffort:target,
      effortStatus: !effort ? 'unknown' as const : effort === target ? 'exact' as const : 'above' as const,
      availability:blocked ? 'exhausted' as const : 'catalog_only' as const, warning };
  }
  const preferredFamily = level === 'complex' ? 'astra' : 'sol';
  const selected = choose(catalog, excluded, target, preferredFamily);
  const model = selected?.model;
  const effort = selected?.effort;
  const effortStatus = !effort ? 'unknown' : effort === target ? 'exact'
    : efforts.indexOf(effort) > efforts.indexOf(target) ? 'above' : 'below';
  const exhausted = !selected && (catalog.models.length > 0 || excluded.models.length > 0 || excluded.efforts.length > 0);
  const availability = model ? 'catalog_only' : exhausted ? 'exhausted' : 'no_catalog';
  const notes = [...reasons];
  const gaps: string[] = [];
  if (excluded.models.length) notes.push('排除本单已被服务拒绝的模型');
  if (excluded.efforts.length) notes.push('已排除本单被服务拒绝的推理档位配置');
  if (!selected) {
    const fallback = availability === 'exhausted' ? '候选已用尽' : '无可用目录，沿用 Codex 默认配置';
    gaps.push(`${fallback}，无法确认是否达到目标 ${target}`);
  } else {
    if (selected.preference !== 0) gaps.push(`未选用首选 ${preferredFamily} 系列，改用 ${model}`);
    if (!effort) {
      const cause = excluded.efforts.includes(selected.model) ? '推理档位被拒' : '目录未确认推理档位';
      gaps.push(`${cause}，沿用模型默认值，无法确认是否达到目标 ${target}`);
    } else if (effortStatus === 'below') gaps.push(`可指定的最高档位 ${effort} 低于目标 ${target}`);
    else if (effortStatus === 'above') notes.push(`目标 ${target} 不可用，改用更高档位 ${effort}`);
    notes.push('仅依据可见目录，未验证服务可用性、宿主指定权限或实际生效档位');
  }
  const details = { preferredFamily, targetEffort:target, effortStatus, availability } as const;
  return {
    level, model, effort, source:catalog.source, reasons:[...notes, ...gaps],
    ...details, warning:gaps.join('。') || undefined,
  };
}
export function routePreview(catalog: Catalog, brief: Brief) {
  return {
    ...route(catalog, brief),
    files: brief.files,
    coordination: '多代理共享检查和分析通过 manager_team 或 CLI team - 先认领，只有 claimed 执行。',
  };
}
// Accept older persisted decisions and callers that only provide the original fields.
type Routed = ReturnType<typeof route>;
export type Decision = Pick<Routed, 'level' | 'model' | 'effort' | 'source' | 'reasons'> & Partial<Routed>;
export function preview(s: Spec, catalog: Catalog) {
  const known = s.modulePlans ? moduleLeaves(s.modules!, s.modulePlans) : s.tasks;
  const state = {tasks:known, modules:s.modules, round:1};
  function step(kind: Kind, task: string) {
    return {kind, task, ...route(catalog, briefFor(s,state,kind,task))};
  }
  const initial = s.tasks.length ? [] : s.modules ? s.modules.filter(m => !s.modulePlans?.some(p => p.module === m.id)).map(m => step('owner',m.id))
    : s.hierarchical ? [step('lead','lead')] : [step('owner','owner')];
  const deferred = s.modulePlans?.filter(p => !known.some(t => t.module === p.module)).map(p => p.module);
  return { source:catalog.source, warning:catalog.warning,
    ...(deferred?.length ? { deferredModules:deferred } : {}),
    steps:[...initial, ...known.map(t => step('developer', t.id)), step('review','advocate')] };
}

// A lookup happens only when there are new host agents. Keep the committed outbox
// available if discovery fails. Never silently dispatch an alternate model.
export async function previewDispatch(batch: any, discover: () => Promise<Catalog>) {
  const launches = batch.actions.filter((item: any) => item.tool === 'spawn_agent');
  if (!launches.length) return batch;
  if (batch.universal && !batch.workEffort)
    return {...batch,previewUnavailable:true,previewWarning:'未指定本阶段推理档位，交由主导者结合实际工作判断'};
  try {
    const catalog = await discover();
    if (!catalog.models.length) return { ...batch, previewUnavailable:true, previewWarning:'目录没有可选模型，无法核实目标档位' };
    for (const item of launches) {
      item.preview = route(catalog, {
        workEffort:batch.workEffort,
        kind: item.kind === 'verify' ? 'review' : 'developer', goal: item.goal,
        files: item.fileCount ?? item.files.length, dependencies: item.after, criteria: batch.criteriaCount,
      });
    }
  } catch {
    batch.previewUnavailable = true;
    batch.previewWarning = '无法根据模型目录完成预判，未核实模型或档位';
  }
  return batch;
}
