import { assignModel, checkHost, checkProfile, hostSchema, intersect, levels, same, effortNames, type Complexity, type Selection, type Profile } from './assignment.ts';
import type {Catalog, ModelInfo} from './catalog.ts';
import {scheduling,feedback,dispatchQueue,pathForecast,tailEstimate,timingKey} from './strategy.ts';
export {scheduling} from './strategy.ts';
import {inputs} from './shared.ts';
import {labels,checkLabels} from './host.ts';
import {blocked} from './work.ts';
import { randomUUID } from 'node:crypto';
import { assert, digest, field, inside, text } from './spec.ts';
import { lstatSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { fileDigest } from './file-digest.ts';
import { balance, count, normalize, reserve, settle, tokenLimit } from './budget.ts';
import type { Room } from './team-board.ts';
import type { Store } from './store.ts';

// Host calls are a durable outbox. Only the owning chat can turn them into native tool calls.
export const swarmFields = {
  propose: ['task'],
  decide: ['taskId', 'ok', 'note'],
  dispatch: ['tasks', 'limit', 'compact', 'preview', 'hostModels', 'since', 'dryRun', 'keepWarm', 'costAware', 'mergeAnalysis', 'paceTail', 'acks', 'mailLimit', 'adaptive', 'capacity'],
  next: ['compact','ifView','knownInputs','checkTopics','since','ifUpstream','knownNotes','autoNotes','mailLimit','adaptive','estimate','collect'],
  ack: ['compact','since','mailLimit','actionId', 'agentId', 'ok', 'note', 'acks','model','reasoning_effort','modelRejected'],
  accept: ['note'],
  abort: ['note'],
};
const names = ['analyze', 'change', 'verify'] as const;
type Kind = (typeof names)[number];
type Scope = { goal: string; criteria: string[]; files: string[]; maxAgents: number };
type Task = {
  id: string;
  goal: string;
  kind: Kind;
  files: string[];
  after: string[];
  owner?: string;
  priority: number;
  estimate: number;
  risk: boolean;
  uses?:string[];obsolete?:boolean;
  needs?:string[];
  complexity?: Complexity;
  selection?:Selection;
  author: string;
  key: string;
  state: 'review' | 'ready' | 'running' | 'passed' | 'failed' | 'rejected' | 'stale';
  attempts: number;
  worker?: string;
  editors?: string[];
  note?: string;
  decision?: string;
  version?: string;
  lease?: string;
  until?: number;
  started?: boolean;
  timingGroup?:string;
  assignedAt?:number;
  claimedAt?:number;
  collected?:{id:string;revision:string;binding?:string}[];
};
type Action = {
  actionId: string;
  selection?:Selection;
  tool: 'spawn_agent' | 'resume_agent' | 'send_input' | 'close_agent';
  at: number;
};
type Slot = {
  member: string;
  agentId?: string;
  state: 'open' | 'closed' | 'lost';
  pending?: Action;
  actual?:Profile;
  runs: number;
  kind?: Kind;
  last?: string;
  summary?: string;
  // Fingerprints only. Never store another copy of a member's note bodies.
  page?:{key:string;group?:string;rows:(string|null)[]};
  at: number;
};
export type Swarm = Scope & {
  tasks: Task[];
  slots: Slot[];
  accepted?: string;
  aborted?: string;
  duplicates: number;
  failureStreak?:number;replanRequired?:boolean;
  hostModels?:ModelInfo[];
  managed?:boolean;
  refreshHost?:boolean;
  rejected?:string[];
  routes?:{task:string;member:string;tool:string;at:number;selection:Selection;actual?:Profile;status:string}[];
  feedback?:{task:string;state:string;at:number;member?:string;kind:Kind;
    claimWaitMs?:number|null;elapsedMs?:number|null;tokens?:number|null;handoffMs?:number|null}[];
};
const specId = { type: 'string', maxLength: 64 };
const fileList = { type: 'array', items: { type: 'string', maxLength: 200 }, minItems: 1, maxItems: 100 };
const taskSchema = {
  type: 'object',
  required: ['id', 'goal', 'kind', 'files'],
  additionalProperties: false,
  properties: {
    id: specId,
    goal: { type: 'string', maxLength: 500 },
    kind: { type: 'string', enum: names },
    files: fileList,
    after: { type: 'array', items: specId, maxItems: 30 },
    owner: specId,
    priority: { type: 'integer', minimum: 0, maximum: 9 },
    estimate: { type: 'integer', minimum: 1, maximum: 1e9 },
    risk: { type: 'boolean' },
    needs:labels,uses:labels,
    timingGroup:{...labels.items,description:'组长为可比的分析任务指定同单计时组。用于自适应排序和收尾估计，不改变权限或选型。'},
    complexity: {type:'string',enum:levels,description:'按本项工作判断简单、常规、复杂或关键。风险、依赖、复验及重试会提高下限。'},
  },
};
const receiptSchema = {
  type: 'object',
  required: ['actionId', 'ok'],
  additionalProperties: false,
  properties: {
    actionId: { type: 'string', format: 'uuid' },
    agentId: { type: 'string', format: 'uuid' },
    model: {type:'string',maxLength:96},reasoning_effort:{type:'string',enum:effortNames},modelRejected:{type:'boolean'},
    ok: { type: 'boolean' },
    note: { type: 'string', maxLength: 500 },
  },
};
export const swarmSchema = {
  capacity:{type:'object',additionalProperties:false,required:['freeBytes','reserveBytes','perAgentBytes','cpuSlots'],
    properties:{freeBytes:{type:'integer',minimum:0},reserveBytes:{type:'integer',minimum:0},perAgentBytes:{type:'integer',minimum:1},cpuSlots:{type:'integer',minimum:0}},
    description:'仅自适应派单。用本次实测可用字节、系统预留、单项预算和剩余 CPU 名额收紧新增并行，不关闭在途成员。'},
  collect:{type:'boolean',enum:[true],description:'next 时显式同领本人普通分析范围内 1–6 项检查，每项按 estimate 单独预留。需逐项实测，finish 带 checkResults。'},
  checkResults:{type:'array',minItems:1,maxItems:6,items:{type:'object',additionalProperties:false,required:['topic','lease','note'],
    properties:{topic:{type:'string'},lease:{type:'string',format:'uuid'},note:{type:'string',maxLength:500}}},
    description:'仅同领任务成功 finish：全部未结检查的本人租约与实测摘要；任一不匹配则整批拒绝。失败按原入口逐项处理。'},
  taskStats:{type:'boolean',enum:[true],description:'仅组长 board(compact=true) 使用，统计最近至多 300 项蜂群反馈。缺失用量留空，非整单请求数。'},
  adaptive:{type:'boolean',enum:[true],description:'compact=true 时可选。dispatch 仅在获准的自适应协作内合并同批同配置普通分析并启用有保护的成本排序；next 默认按分析范围回读检查；同时传 checkTopics 和 estimate 默认最多预留一项；多项同领另需 collect。'},
  swarm: {
    type: 'object',
    required: ['goal', 'criteria', 'files'],
    additionalProperties: false,
    properties: {
      goal: { type: 'string', maxLength: 500 },
      criteria: { type: 'array', items: { type: 'string', maxLength: 250 }, minItems: 1, maxItems: 20 },
      files: fileList,
      maxAgents: { type: 'integer', minimum: 1, maximum: 6 },
    },
  },
  task: taskSchema,
  hostModels:hostSchema,model:receiptSchema.properties.model,reasoning_effort:receiptSchema.properties.reasoning_effort,modelRejected:receiptSchema.properties.modelRejected,
  tasks: { type: 'array', minItems: 1, maxItems: 12, items: taskSchema },
  limit: { type: 'integer', minimum: 1, maximum: 6 },
  compact: { type: 'boolean' },
  mergeAnalysis:{type:'boolean',enum:[true],description:'dispatch 新提案批内合并同配置的普通分析。后项 after 可引用重复编号；只保存真实任务，跨批须用 proposals 返回的 taskId。'},
  paceTail:{enum:[true,'measured'],description:'dispatch(compact=true,costAware=true,limit>=2) 仅两项同组分析收尾。measured 另计实测交接等待，不足时并行；true 为旧估计。推迟时先完成首项再重新派单。'},
  costAware:{type:'boolean',enum:[true],description:'dispatch 仅本次按启动成本细分同级普通分析，历史不稳或轮换紧张时停用相应估时。'},
  autoNotes:{type:'string',pattern:'^(full|[a-f0-9]{64})$',description:'next(compact=true) 自动选择整页、逐条或全文交接。用 autoNoteReader 单实例读写，首次 full，不与其他交接键混用。'},
  knownNotes:{type:'array',maxItems:36,uniqueItems:true,items:{type:'string',pattern:'^[a-f0-9]{64}$'},
    description:'next(compact=true) 普通分析按条回读交接和公共检查。首次 []，以后只传本人仍有原文的 noteKey，按 sameNoteKey 还原 note。勿与 ifUpstream 混用。'},
  ifUpstream:{type:'string',pattern:'^(full|[a-f0-9]{64})$',description:'next(compact=true) 首传 full，之后仅在本人仍有完整上游交接时传 upstreamKey。命中从该键还原 task.upstream。'},
  keepWarm:{type:'boolean',enum:[true],description:'自适应派单可短暂保留明确即将接手下一项分析的在岗成员，限本次调度。'},
  dryRun:{type:'boolean',enum:[true],description:'dispatch 只读试排，比较首项与追加任务的并发和预算预留，不派单，不能据此执行或 ack。与 preview、since 互斥。'},
  knownInputs:{type:'array',maxItems:28,uniqueItems:true,items:{type:'string',pattern:'^[a-f0-9]{64}$'},
    description:'next(compact=true) 首次 []，再传本人仍有全文的 inputKeys[].key。仅按 sameInputAs 原位还原 shared/results；缺原文去键补读。'},
  checkTopics:{type:'array',minItems:1,maxItems:6,uniqueItems:true,items:specId,
    description:'next(compact=true) 分析任务回读本范围检查。claim 可按序批查，至多新增一个 claimed；pending 未认领，不与 topic 混用。'},
  preview: { type: 'boolean', description: 'MCP 批量预判新建成员的模型和推理档位。' },
  acks: { type: 'array', minItems: 1, maxItems: 6, items: receiptSchema,
    description:'ack 批回执可加 compact=true 同取等待提示，按需带 since 收件，先通知成员领取。仅成功的 close_agent 也可随下一次 dispatch(compact=true) 确认，不能与新提案、换目录或试排混用。' },
  taskId: specId,
  actionId: { type: 'string', format: 'uuid' },
  agentId: { type: 'string', format: 'uuid' },
};
function keys(obj: any, expected: object) {
  assert(
    obj &&
      typeof obj === 'object' &&
      !Array.isArray(obj) &&
      Object.keys(obj).every((k) => Object.hasOwn(expected, k)),
    '蜂群配置包含未知字段',
  );
}
const pathKey = (v: string) => (process.platform === 'win32' ? v.toUpperCase() : v);
function files(list: unknown) {
  assert(Array.isArray(list) && list.length > 0 && list.length <= 100, '请声明 1 至 100 个项目相对文件');
  const values = list.map(field).sort();
  assert(new Set(values.map(pathKey)).size === values.length, '文件清单重复');
  return values;
}
export function makeSwarm(raw: any): Swarm {
  keys(raw, swarmSchema.swarm.properties);
  assert(
    text(raw.goal, 500) &&
      Array.isArray(raw.criteria) &&
      raw.criteria.length &&
      raw.criteria.length <= 20 &&
      raw.criteria.every((s: unknown) => text(s, 250)),
    '需要工作目标及验收标准',
  );
  const maxAgents = raw.maxAgents === undefined ? 4 : raw.maxAgents;
  assert(count(maxAgents) && maxAgents >= 1 && maxAgents <= 6, '每单并发须为 1 至 6');
  return {
    goal: raw.goal,
    criteria: raw.criteria,
    files: files(raw.files),
    maxAgents,
    tasks: [],
    slots: [],
    duplicates: 0,
  };
}
export function validateSwarm(a: any, validId: (v: unknown) => boolean, uuid: (v: unknown) => boolean) {
  if(a.adaptive!==undefined)assert(a.adaptive===true && a.compact===true && a.costAware===undefined &&
    a.mergeAnalysis===undefined && a.keepWarm===undefined && a.paceTail===undefined &&
    (a.checkTopics===undefined || a.estimate!==undefined),
    '自适应只接受紧凑模式，不与显式调度或检查选项混用');
  if(a.collect!==undefined)assert(a.collect===true && a.adaptive===true && a.estimate!==undefined && a.checkTopics!==undefined,'同领需要显式检查清单、每项估算和自适应模式');
  if(a.capacity!==undefined){
    const c=a.capacity;
    assert(a.adaptive && c && typeof c==='object' && !Array.isArray(c) && Object.keys(c).length===4 &&
      ['freeBytes','reserveBytes','perAgentBytes','cpuSlots'].every(k=>Object.hasOwn(c,k)&&count(c[k])) && c.perAgentBytes>0,
      '资源限流需要本次可用内存、预留、单项开销及剩余 CPU 名额');
  }
  if (a.op==='next') {
    if(a.estimate!==undefined){
      assert(a.adaptive===true && a.checkTopics!==undefined,'预留检查须显式给出 adaptive、checkTopics 和 estimate');
      tokenLimit(a.estimate,1);
    }
    if(a.autoNotes!==undefined)assert(a.compact===true && a.knownNotes===undefined && a.ifUpstream===undefined &&
      typeof a.autoNotes==='string' && /^(full|[a-f0-9]{64})$/.test(a.autoNotes),'自动交接需 compact=true 和 full 或有效页键，不与其他交接键混用');
    if(a.knownNotes!==undefined)assert(a.compact===true && a.ifUpstream===undefined && Array.isArray(a.knownNotes) &&
      a.knownNotes.length<=36 && a.knownNotes.every((k:unknown)=>typeof k==='string' && /^[a-f0-9]{64}$/.test(k)) &&
      new Set(a.knownNotes).size===a.knownNotes.length,'按条回读需 compact=true 和最多 36 个不重复的原文键，不与 ifUpstream 混用');
    if(a.ifUpstream!==undefined)assert(a.compact===true && typeof a.ifUpstream==='string' &&
      /^(full|[a-f0-9]{64})$/.test(a.ifUpstream),'上游回读需 compact=true 和 full 或有效的 upstreamKey');
    if (a.knownInputs!==undefined) assert(a.compact===true && Array.isArray(a.knownInputs) && a.knownInputs.length<=28 &&
      a.knownInputs.every((k:unknown)=>typeof k==='string' && /^[a-f0-9]{64}$/.test(k)) &&
      new Set(a.knownInputs).size===a.knownInputs.length,'成员增量读取需 compact=true 和最多 28 个不重复的已读键');
    if (a.checkTopics!==undefined) assert(a.compact===true && Array.isArray(a.checkTopics) && a.checkTopics.length>=1 &&
      a.checkTopics.length<=6 && a.checkTopics.every(validId) && new Set(a.checkTopics).size===a.checkTopics.length,
      '成员检查回读需 compact=true 和 1 至 6 个不同的检查编号');
  }
  if ((a.op==='next' || a.op==='dispatch') && a.since!==undefined)
    assert(a.compact===true && count(a.since),'合并收件需 compact=true 和有效消息游标');
  if (a.op === 'dispatch') {
    if(a.mergeAnalysis!==undefined)assert(a.mergeAnalysis===true && Array.isArray(a.tasks) && a.tasks.length>=2,
      '合并分析需 mergeAnalysis=true 和至少两个新提案');
    if(a.paceTail!==undefined)assert((a.paceTail===true || a.paceTail==='measured') && a.compact===true && a.costAware===true &&
      (a.limit??(a.dryRun?6:1))>=2,'收尾调速需 compact=true、costAware=true 和至少两个调度名额');
    if(a.costAware!==undefined)assert(a.costAware===true,'成本保护只接受 costAware=true');
    if(a.acks!==undefined) {
      assert(a.compact===true && a.dryRun===undefined && a.preview===undefined && a.tasks===undefined && a.hostModels===undefined,
        '合并回收需 compact=true，不能同时试排、预判、新提案或换目录');
      validateSwarm({op:'ack',acks:a.acks},validId,uuid);
      assert(a.acks.every((r:any)=>r.ok && r.agentId && !r.model),'调度只能合并成功的回收回执');
    }
    if (a.keepWarm!==undefined) assert(a.keepWarm===true,'短暂保留成员只接受 keepWarm=true');
    if (a.dryRun!==undefined) assert(a.dryRun===true && a.preview===undefined && a.since===undefined,
      '只读试排仅传 dryRun=true，不与 preview 或收件混用');
    if(a.hostModels!==undefined)checkHost(a.hostModels);
    assert(a.preview === undefined || typeof a.preview === 'boolean', '模型预判标志无效');
    assert(a.limit === undefined || (count(a.limit) && a.limit >= 1 && a.limit <= 6), '每次最多调度 6 个动作');
    if (a.tasks !== undefined) {
      assert(Array.isArray(a.tasks) && a.tasks.length >= 1 && a.tasks.length <= 12, '每批可提 1 至 12 项任务');
      for (const task of a.tasks) validateSwarm({ op: 'propose', task }, validId, uuid);
    }
  }
  if(a.op==='ack' && (a.since!==undefined || a.mailLimit!==undefined))assert(a.compact===true && count(a.since),'回执收件需 compact=true 和有效消息游标');
  if(a.op==='ack' && a.compact!==undefined)assert(a.compact===true && Array.isArray(a.acks),'等待提示仅用于批量确认');
  if (a.op === 'ack' && a.acks !== undefined) {
    assert(Object.keys(a).every((k) => ['op', 'ticket', 'acks','compact','since','mailLimit'].includes(k)), '不能混用单条和批量回执');
    assert(Array.isArray(a.acks) && a.acks.length >= 1 && a.acks.length <= 6, '每批可确认 1 至 6 个动作');
    for (const receipt of a.acks) {
      keys(receipt, receiptSchema.properties);
      validateSwarm({ op: 'ack', ...receipt }, validId, uuid);
    }
    return;
  }
  if (a.op === 'propose') {
    const t = a.task;
    keys(t, swarmSchema.task.properties);
    assert(validId(t.id) && text(t.goal, 500) && names.includes(t.kind), '任务编号、类型或目标无效');
    files(t.files);
    if(t.timingGroup!==undefined){
      checkLabels([t.timingGroup]);
      assert(t.kind==='analyze' && !t.risk,'计时组仅适用普通分析任务');
    }
    if(t.needs!==undefined)checkLabels(t.needs);
    if(t.uses!==undefined)checkLabels(t.uses);
    assert(t.complexity===undefined||levels.includes(t.complexity),'子任务复杂度无效');
    assert(
      t.after === undefined ||
        (Array.isArray(t.after) &&
          t.after.length <= 30 &&
          t.after.every(validId) &&
          new Set(t.after).size === t.after.length),
      '前置任务无效',
    );
    assert(
      (t.owner === undefined || validId(t.owner)) &&
        (t.priority === undefined || (count(t.priority) && t.priority <= 9)) &&
        (t.risk === undefined || typeof t.risk === 'boolean'),
      '任务负责人、优先级或风险标志无效',
    );
    tokenLimit(t.estimate, 25000);
  }
  if (a.op === 'decide') assert(validId(a.taskId) && typeof a.ok === 'boolean', '需要任务编号与决定');
  if(a.op==='ack'){
    checkProfile(a);
    assert(a.modelRejected===undefined||(!a.ok&&a.modelRejected===true),'仅宿主明确拒绝模型时标记');
  }
  if (a.op === 'ack')
    assert(
      uuid(a.actionId) && typeof a.ok === 'boolean' && (a.agentId === undefined || uuid(a.agentId)),
      '需要动作编号和真实执行结果',
    );
  if (['decide', 'abort', 'accept'].includes(a.op) || (a.op === 'ack' && !a.ok))
    assert(text(a.note, 500), '需要决定依据或失败原因');
  if (a.note !== undefined) assert(text(a.note, 500), '说明过长');
}
const overlaps = (a: Task, b: Task) => a.files.some((f) => b.files.includes(f));
const current = (s: Swarm, m: string) => s.tasks.find((t) => t.worker === m && t.state === 'running');
const byId = (s: Swarm, id: string) => s.tasks.find((t) => t.id === id)!;
const active = (s: Swarm) => s.slots.filter((w) => w.state !== 'closed' || !!w.pending);
const norm = (v: string) => v.trim().replace(/\s+/g, ' ').normalize('NFC');
function snapshot(room: Room, t: Task) {
  assert(!room.project || realpathSync(room.project) === room.project, '项目根目录已变化');
  return digest(
    t.files.map((f) => {
      const inline=room.work?.plan.outputs.find(o=>!o.path && 'out.'+o.id===f);
      if(inline)return [f,digest(room.work!.results[inline.id]??null)];
      assert(room.project,'无目录任务只接受登记的成果编号');
      let file = room.project;
      for (const part of f.split('/')) {
        file = join(file, part);
        const st = lstatSync(file, { throwIfNoEntry: false });
        if (!st) return [f, null]; // New and deleted files are legitimate change targets.
        assert(!st.isSymbolicLink() && inside(room.project, realpathSync(file)), '拒绝链接输入');
      }
      const st = lstatSync(file, { bigint: true });
      assert(st.isFile() && st.size <= 32 * 1024 * 1024, '验证文件必须为不超过 32 MiB 的普通文件');
      return [f, fileDigest(file, st)];
    }),
  );
}
function invalidate(s: Swarm, t: Task) {
  t.state = 'stale';
  delete s.accepted;
  // Dependencies always point to earlier tasks. Do not silently accept invalid upstream work.
  for (const other of s.tasks)
    if (other.state === 'passed' && other.after.some((id) => byId(s, id).state === 'stale'))
      other.state = 'stale';
}
function refreshChecks(room: Room) {
  const s = room.swarm!;
  for (const t of s.tasks)
    if (t.kind === 'verify' && t.state === 'passed') {
      try {
        if (t.version === snapshot(room, t)) continue;
      } catch {
        /* missing or replaced inputs */
      }
      invalidate(s, t);
    }
}
function eligible(s: Swarm, t: Task, member: string) {
  if (
    t.state !== 'ready' ||
    s.slots.some((w) => w.state === 'lost') ||
    (t.owner && t.owner !== member) ||
    t.after.some((id) => byId(s, id).state !== 'passed')
  )
    return false;
  return !s.tasks.some(
    (o) =>
      overlaps(o, t) &&
      ((o.state === 'running' && (o.kind === 'change' || t.kind === 'change')) ||
        (t.kind === 'verify' && o.kind === 'change' && o.editors?.includes(member))),
  );
}
function busy(room: Room, m: string) {
  return room.entries.some((e) => e.owner === m && e.state === 'running');
}
function release(t: Task) {
  delete t.lease;
  delete t.until;
  delete t.started;
  delete t.assignedAt;
  delete t.claimedAt;
  delete t.collected;
}
export function discardObsolete(room:Room){
  const s=room.swarm;if(!s)return;
  for(const t of s.tasks){
    if(!t.obsolete||t.started||t.state!=='running'||s.slots.some(w=>w.member===t.worker&&w.pending))continue;
    delete room.ledger.pending[t.lease!];release(t);t.state='stale';delete t.obsolete;
  }
}
const maxRuns = 6;
const ttl = 600000;
export function reconcile(room: Room, notify: (member: string, ref: string, note: string) => unknown) {
  const s = room.swarm;
  if (!s || room.closed) return;
  for (const t of s.tasks)
    if (t.state === 'running' && t.until! <= Date.now()) {
      const w = s.slots.find((w) => w.member === t.worker)!;
      settle(room.ledger, t.lease!);
      release(t);
      w.state = 'lost';
      t.state = 'failed';
      t.note = '租约过期，核对原代理和未完成变更后再派';
      feedback(room,t);
      notify('lead', randomUUID(), `${t.id} ${t.note}`);
    }
}
export function view(room: Room, lead: boolean, compact = false) {
  const s = room.swarm!;
  return {
    goal: s.goal,
    criteria: s.criteria,
    maxAgents: s.maxAgents,
    occupied: active(s).length,
    ...(room.work?{scheduling:scheduling(room)}:{}),
    duplicates: s.duplicates,
    accepted: s.accepted,
    aborted: s.aborted,
    tasks: s.tasks.map(
      ({ id, kind, worker, state, after, owner, attempts, note, risk, decision, goal, files }) => ({
        id,
        kind,
        worker,
        state,
        after,
        owner,
        attempts,
        risk,
        ...(lead && !compact ? { goal, files, note, decision } : {}),
      }),
    ),
    ...(lead ? { agents: s.slots.map(({ summary, page, ...w }) => ({
      ...w, summary: compact ? undefined : summary, current: current(s, w.member)?.id,
    })) } : {}),
  };
}
function context(s: Swarm, t: Task) {
  const notes = new Map<string, string>();
  const upstream = t.after.map((id) => {
    const note = byId(s, id).note;
    if (note && note.length >= 96) {
      const sameNoteAs = notes.get(note);
      if (sameNoteAs) return { id, sameNoteAs };
      notes.set(note, id);
    }
    return { id, note };
  });
  return {
    id: t.id,
    kind: t.kind,
    goal: t.goal,
    files: t.files,
    criteria: s.criteria,
    upstream,
  };
}
function assign(room: Room, t: Task, w: Slot) {
  const lease = randomUUID();
  reserve(room.ledger, lease, t.estimate, room.limit);
  delete t.obsolete;
  const now=Date.now();
  Object.assign(t, { state: 'running', worker: w.member, lease, until: now + ttl, started: false, assignedAt:now });
  delete t.note;
  delete t.version;
}
function proposal(room: Room, r: any, me: string) {
  const s = room.swarm!;
  const input = files(r.files).map((f) => s.files.find((p) => pathKey(p) === pathKey(f)));
  assert(input.every(Boolean), '超出本单文件范围，请组长重新核定范围');
  const after: string[] = [...(r.after ?? [])].sort();
  assert(
    after.every((id) => byId(s, id) && byId(s, id).state !== 'rejected'),
    '只能依赖已存在且未驳回的任务',
  );
  assert(!r.owner || (r.owner !== 'lead' && room.members.includes(r.owner)), '只能指定本单已获准成员');
  const goal = norm(r.goal),
    kind: Kind = r.kind;
  const risk =
    !!r.risk ||
    !room.work && /权限|授权|生产|迁移|发布|删除|支付|密钥|账号|deploy|production|credential|migration|delete|permission|auth|payment/i.test(
      [goal, ...input].join(' '),
    );
  if(r.timingGroup!==undefined)assert(me==='lead' && !risk,'仅组长可指定普通分析任务计时组');
  const needs:string[]|undefined=r.needs?.slice().sort();
  const uses:string[]|undefined=r.uses?.slice().sort();
  inputs(room.work,uses);
  const key = digest([kind, goal, input, after,...(needs?[{needs}]:[]),...(uses?[{uses}]:[])]);
  const old = byId(s, r.id);
  assert(!old || old.key === key, '同名任务内容不同');
  const duplicate = old ?? s.tasks.find((t) => t.key === key && t.state !== 'rejected');
  if (duplicate) {
    assert(r.timingGroup===undefined || r.timingGroup===duplicate.timingGroup,'不得改写已有任务的计时组');
    if(r.complexity&&levels.indexOf(r.complexity)>levels.indexOf(duplicate.complexity??'standard')){
      assert(['ready','review'].includes(duplicate.state),'在途任务不可更换复杂度');
      duplicate.complexity=r.complexity;
    }
    if (risk && !duplicate.risk) {
      assert(
        duplicate.state === 'ready' || duplicate.state === 'review',
        '风险升级需组长核查在途或已完成任务',
      );
      duplicate.risk = true;
      duplicate.state = 'review';
    }
    s.duplicates++;
    return { state: 'duplicate', taskId: duplicate.id };
  }
  assert(s.tasks.length < 100, '本单最多 100 项，需拆分任务');
  const task: Task = {
    id: r.id,
    goal,
    kind,
    risk,needs,uses,complexity:r.complexity,timingGroup:r.timingGroup,
    files: input as string[],
    owner: r.owner,
    after,
    author: me,
    key,
    attempts: 0,
    priority: me === 'lead' ? (r.priority ?? 5) : 3,
    estimate: tokenLimit(r.estimate, 25000),
    state: risk || (me !== 'lead' && (kind === 'change'||scheduling(room).central)) ? 'review' : 'ready',
  };
  s.tasks.push(task);
  delete s.accepted;
  return { state: task.state, taskId: task.id };
}
// Only resolve references within a single transaction. Never turn a duplicate
// of a previously completed, stale or in-flight task into an implicit result.
function analysisBatch(room:Room, tasks:any[], me:string) {
  const s = room.swarm!;
  assert(new Set(tasks.map(t => t.id)).size === tasks.length && tasks.every(t => !byId(s,t.id)),
    '合并分析只能使用本批全新且不重复的编号');
  const aliases = new Map<string,string>();
  const originals = new Map<string,any>();
  return tasks.map(raw => {
    const after = [...new Set<string>((raw.after ?? []).map((id:string) => aliases.get(id) ?? id))];
    const result = proposal(room, {...raw, after}, me);
    if (result.state !== 'duplicate') {
      originals.set(raw.id,raw);
      return result;
    }
    // proposal already matched goal, files, canonical parents, needs and uses.
    // Do not let its legacy upgrade/priority rules coalesce different contracts.
    const first = originals.get(result.taskId), task = byId(s,result.taskId);
    assert(first && task.kind === 'analyze' && task.state === 'ready' && !task.risk &&
      first.goal === raw.goal && digest(first.files) === digest(raw.files) &&
      first.owner === raw.owner && first.timingGroup === raw.timingGroup &&
      (first.complexity ?? 'standard') === (raw.complexity ?? 'standard') &&
      task.priority === (raw.priority ?? 5) && task.estimate === tokenLimit(raw.estimate,25000),
      '只能合并同批新建、配置一致的普通分析，请明确原任务编号或拆分提案');
    aliases.set(raw.id,task.id);
    return { ...result, alias:raw.id };
  });
}
function command(w: Slot, tool: Action['tool'], t?: Task) {
  w.pending = { actionId: randomUUID(), tool, at: Date.now(),...(t?.selection?{selection:t.selection}:{}) };
  return {
    state: 'host_action',
    ...w.pending,
    ...(tool==='spawn_agent'&&t?.selection?{...t.selection.choice,fork_context:false}:{}),
    member: w.member,
    agentId: tool === 'spawn_agent' ? undefined : w.agentId,
    taskId: t?.id,
    kind: t?.kind,
    goal: t?.goal,
    files: t?.files,
    after: t?.after.length,
    summary: t ? w.summary : undefined,
  };
}
// Generate only uncovered checks once edits settle. Never grant another worker write access.
function planChecks(room: Room) {
  const s = room.swarm!;
  if (
    s.aborted ||
    s.accepted ||
    s.tasks.some((t) => t.kind === 'change' && !['passed', 'rejected'].includes(t.state))
  )
    return;
  const changes = s.tasks.filter((t) => t.kind === 'change' && t.state === 'passed');
  for (const task of changes) {
    const uncovered = task.files.filter(
      (f) => !s.tasks.some((t) => t.kind === 'verify' && t.after.includes(task.id) && t.files.includes(f)),
    );
    if (!uncovered.length || s.tasks.length >= 100) continue;
    proposal(
      room,
      {
        id: 'verify.' + randomUUID(),
        kind: 'verify',
        goal: `按验收标准独立复验 ${task.id} 并报告反例和证据`,
        files: uncovered,
        after: [task.id],
        estimate: task.estimate,
        priority: 2,
        risk: task.risk,
      },
      'lead',
    );
  }
}
// Only cancel reservations that no worker has claimed. Pending host calls must first be reconciled.
export function stopReservations(room:Room){
  const s=room.swarm;
  if(!s)return;
  for(const t of s.tasks){
    if(t.state!=='running'||t.started||s.slots.some(w=>w.member===t.worker&&w.pending))continue;
    delete room.ledger.pending[t.lease!];
    release(t);
    t.state='review';
  }
}
// Rank already eligible idle slots only. A recent assignment is a locality
// hint, not a read receipt: next still checks the caller's exact input keys.
function locality(room:Room, t:Task, slots:Slot[]) {
  const scores=new Map<Slot,number>();
  if (slots.length<2 || !t.uses?.length || t.owner || t.risk || t.attempts || t.kind==='verify') return scores;
  const sizes=new Map<string,number>();
  for (const row of room.work?.shared?.entries ?? []) {
    if (row.status!=='current' || !t.uses.includes(row.id)) continue;
    const bytes=Buffer.byteLength(row.value);
    if (bytes>=512) sizes.set(row.id,bytes);
  }
  if (!sizes.size) return scores;
  for (const w of slots) {
    if (!w.last || !w.runs || !w.agentId || w.kind!==t.kind) continue;
    const last=byId(room.swarm!,w.last);
    if (last?.state!=='passed' || last.worker!==w.member || last.risk || last.attempts!==1 || last.kind!==t.kind) continue;
    scores.set(w,last.uses?.reduce((n,id)=>n+(sizes.get(id)??0),0)??0);
  }
  return scores;
}
// Estimate only within this dispatch snapshot. Costs are ordinal host
// operations, never token prices, latency claims or permission to change model.
function dispatchContext(room:Room,directory:Catalog|undefined,keepWarm:boolean,costAware:boolean) {
  const s=room.swarm!;
  const catalog=s.hostModels?intersect(s.hostModels,directory):undefined;
  const adaptive=catalog && room.work && (room.work.plan.decision?.coordination??'adaptive')==='adaptive' && s.maxAgents>1;
  const enabled=!!adaptive && !!catalog?.models.length && costAware && !s.replanRequired && !blocked(room) && !s.aborted && !s.accepted &&
    !s.slots.some(w=>w.state==='lost') && !(s.feedback??[]).slice(-4).some(r=>r.state!=='passed');
  const timed=adaptive && s.tasks.some(t=>t.state==='ready'&&t.timingGroup);
  const profiles=new Map<Task,Selection>();
  // Only a sorting hint. Reuse equivalent structural selections within this
  // snapshot; actual assignment below still checks the current model/probes.
  const hints=new Map<string,Selection>();
  const profile=(t:Task)=>{
    const prior=profiles.get(t);
    if(prior)return prior;
    const key=JSON.stringify([t.kind,t.risk,t.attempts,t.complexity,t.needs,t.files.length,t.after.length]);
    const result=hints.get(key)??assignModel(catalog!,t,s.rejected,room.work?.plan.effort);
    hints.set(key,result);profiles.set(t,result);
    return result;
  };
  const demand=()=>{
    const loads=new Map<string,number>();
    for(const t of s.tasks){
      if(t.state!=='ready'||t.attempts||t.kind!=='analyze'||t.risk||t.owner||t.obsolete)continue;
      const route=profile(t);
      if(!route.choice || route.lifecycle==='single_use')continue;
      const key=JSON.stringify(route.choice);
      loads.set(key,(loads.get(key)??0)+1);
    }
    return loads;
  };
  const loads=enabled?demand():undefined;
  // No speculative extra slots. A reserved assignment consumes one future
  // run even before the host confirms it. Never extend the rotation ceiling.
  const guard=loads?{unstable:0,rotation:0,tight:(p:Profile)=>{
    const live=s.slots.filter(w=>w.state==='open' && w.agentId && w.pending?.tool!=='close_agent' && same(w.actual,p));
    if(!live.length)return false;
    const left=live.reduce((n,w)=>n+Math.max(0,maxRuns-w.runs-Number(!!current(s,w.member))),0);
    return (loads.get(JSON.stringify(p))??0)>=left;
  }}:undefined;
  const paths=timed && (!costAware||enabled)?pathForecast(s,t=>profile(t).choice,guard):undefined;
  // Recompute on each action: a preceding reservation can turn an in-place
  // continuation into a cold start. Assignment rechecks all eligibility.
  const queue=()=>{
    if(!enabled)return dispatchQueue(room,paths);
    const costs=new Map<string,number>();
    const free=s.slots.filter(w=>!w.pending && !current(s,w.member) && !busy(room,w.member) &&
      w.agentId && w.runs<maxRuns);
    for(const [t,route] of profiles){
      if(t.state!=='ready'||t.attempts||t.owner||t.risk||t.kind!=='analyze'||!route.choice||route.lifecycle==='single_use')continue;
      let cost=2;
      for(const w of free){
        if(!same(w.actual,route.choice)||!eligible(s,t,w.member))continue;
        if(w.state==='open'){cost=0;break;}
        if(w.state==='closed'&&w.kind===t.kind)cost=1;
      }
      costs.set(t.id,cost);
    }
    return dispatchQueue(room,paths,costs);
  };
  return {paths,keepWarm,catalog,queue,enabled,guard};
}
// No reservation, timer, implicit ack or claim. Wait only for a *claimed*
// direct predecessor; never hold a slot while any ready work could use it.
function imminent(room:Room,w:Slot,catalog:Catalog,remaining:number) {
  const s=room.swarm!,now=Date.now();
  if(w.state!=='open'||!w.agentId||w.kind!=='analyze'||!w.last||!w.runs||now<w.at||now-w.at>15000||
     byId(s,w.last)?.state!=='passed')return false;
  return s.tasks.some(t=>{
    if(t.state!=='ready'||t.owner!==w.member||t.attempts||t.risk||t.kind!=='analyze'||
      t.estimate>remaining||!t.after.length)return false;
    const deps=t.after.map(id=>byId(s,id));
    if(!deps.some(d=>d.state==='running') || !deps.every(d=>d.state==='passed'||
      (d.state==='running'&&d.started&&!d.obsolete&&!d.risk&&d.until!>now)))return false;
    const selected=assignModel(catalog,t,s.rejected,room.work?.plan.effort);
    return selected.lifecycle!=='single_use' && same(selected.choice,w.actual);
  });
}
function dispatch(room: Room,context:ReturnType<typeof dispatchContext>,initialQueue?:ReturnType<typeof dispatchQueue>,
  firstMember?:string,measured=false,atCapacity=false) {
  const {catalog,keepWarm}=context;
  const s = room.swarm!,
    remaining = balance(room.ledger, room.limit).remaining;
  const free = (w: Slot) => !w.pending && !current(s, w.member) && !busy(room, w.member);
  const idle = active(s).filter(free);
  const retiring = idle.find((w) => w.state === 'lost' || w.runs >= maxRuns);
  if (retiring) return command(retiring, 'close_agent');
  const {policy,available}=initialQueue??context.queue();
  const {cap,running,mode,strategy}=policy;
  const candidates = blocked(room) || s.aborted || s.accepted || running>=cap ? [] : available;
  if(atCapacity && candidates.length)return {state:'resource_wait'};
  let insufficient = false;
  let unavailable;
  const canWork = (t:Task,m:string) => eligible(s,t,m) && !busy(room,m) &&
    !(t.kind==='verify' && (room.work?.implementers?.includes(m) ||
      Object.values(room.work?.authors??{}).some(authors=>authors.includes(m)) ||
      !!room.work && s.tasks.some(x=>x.editors?.includes(m))));
  for (const t of candidates) {
    if(mode==='adaptive' && ((running && t.risk) || (strategy==='guarded' && !t.risk)))continue;
    if (t.estimate > remaining) {
      insufficient = true;
      continue;
    }
    const capable = (m:string) => canWork(t,m);
    if(!room.members.slice(1).some(capable))continue;
    if((s.managed||s.refreshHost||t.complexity||t.needs)&&!catalog){unavailable={state:'host_models_required',taskId:t.id};continue;}
    const selection=catalog?assignModel(catalog,t,s.rejected,room.work?.plan.effort):undefined;
    if(selection&&!selection.choice){unavailable={state:'model_unavailable',taskId:t.id,selection};continue;}
    const compatible=(w:Slot)=>!selection||selection.lifecycle!=='single_use'&&same(selection.choice,w.actual);
    // Keep task priority and all eligibility checks. Break ties within a reuse
    // tier so a flexible task doesn't occupy another ready task's only member.
    const pinned = new Set<string>();
    if (mode==='adaptive' && !t.owner && !t.risk && running+1 < cap) {
      for (const other of candidates) {
        if (!other.owner || other.risk || t.estimate+other.estimate>remaining ||
            ((t.kind==='change'||other.kind==='change') && overlaps(t,other))) continue;
        if (canWork(other,other.owner)) pinned.add(other.owner);
      }
    }
    const prefer = (a:string,b:string) => Number(pinned.has(a))-Number(pinned.has(b));
    const pool = idle.filter((w) => capable(w.member)&&compatible(w));
    const scores = mode==='adaptive' && selection?.choice && strategy!=='recovery' ? locality(room,t,pool) : undefined;
    const balanceRuns=context.enabled && selection?.lifecycle!=='single_use' && !t.risk && !t.attempts && !t.owner && t.kind==='analyze';
    const byRuns=(a:Slot,b:Slot)=>balanceRuns?a.runs-b.runs:0;
    let w: Slot | undefined = pool.sort((a,b) => prefer(a.member,b.member) ||
      Number(b.kind === t.kind)-Number(a.kind === t.kind) || (scores?.get(b)??0)-(scores?.get(a)??0) || byRuns(a,b))[0];
    if (!w && active(s).length < cap) {
      const slots = pinned.size || balanceRuns ? [...s.slots].sort((a,b)=>prefer(a.member,b.member)||byRuns(a,b)) : s.slots;
      const prior = slots.find(
        (w) =>
          w.state === 'closed' &&
          free(w) &&
          capable(w.member) &&
          w.runs < maxRuns &&
          w.agentId &&
          w.kind === t.kind && compatible(w),
      );
      const unused = room.members.slice(1).sort(prefer).find((m) => capable(m) && !s.slots.some((w) => w.member === m));
      w =
        prior ??
        (unused ? undefined : slots.find((w) => w.state === 'closed' && free(w) && capable(w.member)));
      if (!w && unused) {
        w = { member: unused, runs: 0, state: 'closed', at: Date.now() };
      }
    }
    if (!w) continue;
    inputs(room.work,t.uses);
    if (t.kind === 'verify') {
      try {
        snapshot(room, t);
      } catch {
        t.state = 'failed';
        t.note = '验证输入无法读取，请核对范围、路径及大小';
        continue;
      }
    }
    const tool =
      w.state === 'open' ? 'send_input' : w.agentId && w.runs < maxRuns && compatible(w) ? 'resume_agent' : 'spawn_agent';
    // Consider only the second action in this dispatch, after normal routing
    // and all eligibility checks, but before creating a slot or reservation.
    if (firstMember && context.enabled && running===1 && tool!=='send_input' && selection?.choice &&
        selection.lifecycle!=='single_use' && capable(firstMember)) {
      const warm=s.slots.find(slot=>slot.member===firstMember);
      const first=current(s,firstMember);
      if (warm?.pending?.tool==='send_input' && warm.runs+2<=maxRuns && first &&
          same(warm.actual,selection.choice) && same(first.selection?.choice,selection.choice) &&
          !s.slots.some(slot=>slot!==warm && slot.pending)) {
        const pace=tailEstimate(s,first,t,selection.choice,tool,measured);
        if (pace) return {state:'deferred_tail',afterTask:first.id,taskId:t.id,...pace};
      }
    }
    if (!s.slots.includes(w)) s.slots.push(w);
    t.selection=selection;
    assign(room, t, w);
    return command(w, tool, t);
  }
  // A slot is still occupied until the host confirms closure. Never force-close running work.
  if (idle.length) {
    const hold=keepWarm && mode==='adaptive' && catalog && running && !available.length && !policy.failed &&
      !s.aborted && !s.accepted && !s.replanRequired && !blocked(room) && !s.slots.some(w=>w.state==='lost');
    const close=hold?idle.find(w=>!imminent(room,w,catalog!,remaining)):idle[0];
    if(close)return command(close,'close_agent');
  }
  if (active(s).length)
    return { state: 'waiting', pending: s.slots.filter((w) => w.pending).map((w) => w.pending!.actionId) };
  if (s.aborted) return { state: 'aborted' };
  if (blocked(room)) return {state:'paused'};
  if(s.replanRequired)return {state:'replan_required',reason:policy.reason};
  if(unavailable)return unavailable;
  if (insufficient) return { state: 'budget_exhausted' };
  const issues = s.tasks.filter((t) => !['passed', 'rejected'].includes(t.state));
  if (issues.length)
    return {
      state: 'needs_lead',
      items: issues.map((t) => ({ id: t.id, state: t.state, after: t.after, owner: t.owner })),
    };
  return { state: s.accepted ? 'accepted' : 'review_delivery' };
}
// Advisory only, from the same transaction as the host receipts. No host calls,
// task claims or scheduling changes. Stay silent if the lead could still act.
function waitHint(room:Room){
  const s=room.swarm!, now=Date.now();
  if(blocked(room)||s.accepted||s.aborted||s.replanRequired||s.refreshHost||s.failureStreak)return;
  const slots=active(s), running=s.tasks.filter(t=>t.state==='running');
  if(!slots.length || running.length!==slots.length ||
    s.tasks.some(t=>!['running','passed','rejected'].includes(t.state)))return;
  const members:string[]=[];
  let until=Infinity;
  for(const w of slots){
    const task=current(s,w.member);
    if(w.pending || w.state!=='open' || !w.agentId || !task || task.obsolete || !task.until || task.until<=now ||
       !task.lease || !room.ledger.pending[task.lease] || !task.selection?.choice || !same(task.selection.choice,w.actual))return;
    members.push(w.member);until=Math.min(until,task.until);
  }
  return {state:'await_event',members,until};
}
function acknowledge(room: Room, a: any, store: Store, roomId: string) {
  const s = room.swarm!,
    w = s.slots.find((w) => w.pending?.actionId === a.actionId);
  assert(w?.pending, '动作已处理或不属于该工单');
  const { tool,selection } = w.pending;
  assert(!a.modelRejected||tool==='spawn_agent'&&selection?.choice,'仅新建失败可排除所选模型');
  assert(!a.model||tool!=='close_agent','回收不登记执行模型');
  const t = current(s, w.member);
  if (a.ok) {
    assert(a.agentId && (tool === 'spawn_agent' || w.agentId === a.agentId), '请核对代理编号与实际执行结果');
    if (tool === 'spawn_agent') {
      // Never share a native identity across projects, rooms or members.
      const row = store.db.prepare('SELECT room,member FROM swarm_agents WHERE agent=?').get(a.agentId);
      assert(!row, '代理已登记，禁止跨单挂接或重复创建');
      store.db.prepare('INSERT INTO swarm_agents VALUES(?,?,?)').run(a.agentId, roomId, w.member);
      delete w.page;
      w.agentId = a.agentId;
      w.runs = 0;
      delete w.actual;
    }
    if (tool === 'close_agent') {
      assert(!t && !busy(room, w.member), '原代理仍有在途工作');
      if (w.state === 'lost' || w.runs >= maxRuns || s.hostModels?.some(m=>m.id===w.actual?.model&&m.lifecycle==='single_use')) delete w.agentId;
      w.state = 'closed';
    } else w.state = w.state === 'lost' ? 'lost' : 'open';
  } else if (tool !== 'close_agent') {
    // Only a confirmed non-start is free. Once execution began it must finish or expire.
    assert(t ? !t.started : w.state === 'lost', '已收到执行回执，请核实宿主状态');
    if (t) {
      delete room.ledger.pending[t.lease!];
      release(t);
      t.state = 'failed';
      t.note = a.note;feedback(room,t);
    }
    if (tool === 'resume_agent') delete w.agentId;
    if (tool === 'send_input') w.state = 'lost';
    else w.state = 'closed';
  }
  let status:string|undefined;
  if(a.ok&&a.model)w.actual={model:a.model,reasoning_effort:a.reasoning_effort};
  if(selection&&selection.choice){
    const actual=a.ok&&a.model?w.actual:undefined;
    status=!a.ok?'failed':!actual?'unverified':same(selection.choice,actual)?'matched':'mismatch';
    const log=s.routes??=[];
    log.push({task:t?.id??'',member:w.member,tool,at:Date.now(),selection,actual,status});
    if(log.length>300)log.shift();
    if(a.modelRejected)s.rejected=[...new Set([...s.rejected??[],selection.choice.model])];
    if(a.ok&&status!=='matched'){
      w.state='lost';
      if(t){
        settle(room.ledger,t.lease!);release(t);t.state='failed';
        t.note=status==='mismatch'?'实际模型或档位与派单不符，请回收并重派':'未核实宿主实际配置，请回收并重派';
        feedback(room,t);
      }
    }
  }
  if(w.state!=='open')delete w.page;
  delete w.pending;
  discardObsolete(room);
  if(blocked(room))stopReservations(room);
  w.at = Date.now();
  return { state: w.state, member: w.member, confirmed: a.ok,...(status?{routing:status}:{}) };
}
function claimNext(room: Room, w: Slot, read?:MemberRead) {
  const s = room.swarm!,
    t = current(s, w.member);
  if (!t) return { state: 'idle' };
  if(t.obsolete)return {state:'stale',reason:'依赖已变化，请停止该项工作'};
  if(t.selection&&w.pending)return {state:'awaiting_model_receipt'};
  if(t.selection)assert(same(t.selection.choice,w.actual),'请先核实宿主模型与档位并回执');
  assert(w.state !== 'lost' && !s.aborted, '需组长核查后重新派单');
  if (t.started) return read ? assignmentView(room,w,t,read,'busy')
    : { state: 'busy', taskId: t.id, lease: t.lease, until: t.until };
  t.started = true;
  t.claimedAt = Date.now();
  t.attempts++;
  if (t.kind === 'change') {
    t.editors = [...new Set([...(t.editors ?? []), w.member])];
  }
  t.until = Date.now() + ttl;
  if (t.kind === 'verify') {
    try {
      t.version = snapshot(room, t);
    } catch {
      settle(room.ledger, t.lease!);
      release(t);
      t.state = 'failed';
      t.note = '认领时无法核实验证输入';
      return { state: 'failed', reason: t.note };
    }
  }
  return assignmentView(room,w,t,read,'claimed');
}

// A read receipt is scoped to one confirmed native agent. The member must
// explicitly still hold the exact content. Resolve permissions and current
// versions before considering a reference. Reviewers always get full bodies.
type MemberRead = { roomId:string; ifView?:string; knownInputs?:string[]; ifUpstream?:string };
function reusableReader(w:Slot,t:Task) {
  return !w.pending && w.state === 'open' && w.agentId && !t.risk && t.attempts === 1 &&
    t.kind !== 'verify' && t.selection?.lifecycle !== 'single_use' && same(t.selection?.choice,w.actual);
}

// Only decorate freshly authorized response rows. The reader owns the bodies;
// a reference never grants access, bypasses a fingerprint, or changes a lease.
export function referenceNotes(room:Room,roomId:string,member:string,result:any,keys:string[]|string) {
  const s=room.swarm!, w=s.slots.find(slot=>slot.member===member), t=current(s,member);
  if (!w || !t || t.kind!=='analyze' || t.obsolete || !t.started || !reusableReader(w,t) ||
      result.task?.id!==t.id || result.lease!==t.lease) return;
  const held=Array.isArray(keys)?new Set(keys):undefined;
  const entries=new Map<any,string>();
  const bind=(row:any,origin:unknown)=>{
    if (typeof row.note!=='string' || Buffer.byteLength(row.note)<512) return;
    const key=digest(['member-note-v1',roomId,member,w.agentId,w.actual,t.files,origin,row.note]);
    if (!held) { entries.set(row,key); return; }
    if (!held.has(key)) { row.noteKey=key; return; }
    delete row.note;
    row.sameNoteKey=key;
    result.partial=true;
    result.reusedFields??=[];
  };
  for(const row of result.task.upstream) {
    const parent=byId(s,row.id);
    if (parent?.state==='passed' && parent.kind==='analyze' && !parent.risk && parent.attempts===1 && !parent.obsolete)
      bind(row,['parent',parent.id,parent.key,parent.worker,parent.attempts]);
  }
  for(const row of result.checks??[]) {
    if(row.state==='reuse') bind(row,['check',row.id,row.revision,row.owner]);
  }
  if (typeof keys==='string' && entries.size) autoPage(w,result,keys,entries);
}
// The member confirms ONE previously decoded window, never a list of guesses.
// Whole-page omission requires *every* row to be freshly eligible. Otherwise
// keep current metadata and reference individual, byte-identical bodies only.
function autoPage(w:Slot,result:any,receipt:string,entries:Map<any,string>) {
  const upstream=result.task.upstream, checks=result.checks??[];
  const rows=[...upstream,...checks];
  const keys=rows.map(row=>entries.get(row)??null);
  const prior=w.page?.key===receipt?w.page:undefined;
  const group=entries.size===rows.length?digest([upstream.length,keys]):undefined;
  if(group && prior?.group===group){
    result.samePage=prior.key;
    delete result.task.upstream;
    delete result.checks;
    result.partial=true;
    result.reusedFields??=[];
    return;
  }
  // null positions cannot ever be referenced but still occupy a wire slot.
  // Keep the same order on both sides, including sameNoteAs and failed checks.
  const indexes=keys.map(key=>key && prior?prior.rows.indexOf(key):-1);
  const hit=indexes.some(i=>i>=0);
  const window=hit?keys.concat(prior!.rows).slice(0,36):keys;
  const key=digest(['member-page-v1',upstream.length,window,rows.map((row,i)=>keys[i]?null:row)]);
  if(hit){
    result.basePage=prior!.key;
    for(const [i,fromNote] of indexes.entries())if(fromNote>=0){
      delete rows[i].note;
      rows[i].fromNote=fromNote;
    }
    result.partial=true;
    result.reusedFields??=[];
  }
  w.page={key,group,rows:window};
  result.notePage=key;
}
function assignmentView(room: Room, w:Slot, t:Task, read:MemberRead|undefined, state:'claimed'|'busy') {
  const {criteria, ...local} = context(room.swarm!,t);
  const contract = room.quality?.contract;
  const common = { criteria:contract?.criteria ?? criteria,
    ...(room.work ? { plan:room.work.plan } : {}),
    ...(contract ? { wish:contract.wish, baseline:contract.baseline, corrections:contract.corrections } : {}) };
  const eligible = read && reusableReader(w,t);
  const viewKey = eligible && Buffer.byteLength(JSON.stringify(common)) >= 512
    ? digest(['member-context-v1',read.roomId,w.member,w.agentId,w.actual,t.kind,common]) : undefined;
  const reused = !!viewKey && read?.ifView === viewKey;
  // The predecessor list is ordered, including sameNoteAs references. A
  // retry, new member, new scope, or changed body requires a full handoff.
  const parents=eligible && read.ifUpstream && t.kind==='analyze' && t.after.length &&
    Buffer.byteLength(JSON.stringify(local.upstream))>=512 ? t.after.map(id=>byId(room.swarm!,id)) : undefined;
  const upstreamKey=parents?.every(p=>p.state==='passed' && !p.risk && p.kind==='analyze' && p.attempts===1)
    ? digest(['member-upstream-v1',read!.roomId,w.member,w.agentId,w.actual,t.kind,t.files,
      parents.map(p=>[p.id,p.key,p.attempts,p.worker]),local.upstream]) : undefined;
  const sameUpstream=!!upstreamKey && read?.ifUpstream===upstreamKey;
  const known = eligible && read.knownInputs ? new Set(read.knownInputs) : undefined;
  const inputKeys:{field:'shared'|'results';id:string;key:string}[]=[];
  let references=0;
  const material = (field:'shared'|'results',id:string,body:unknown) => {
    if (!known || Buffer.byteLength(JSON.stringify(body))<512) return body;
    const key=digest(['member-input-v1',read!.roomId,w.member,w.agentId,w.actual,t.kind,field,id,body]);
    inputKeys.push({field,id,key});
    if (!known.has(key)) return body;
    references++;
    return {sameInputAs:key};
  };
  const {upstream,...identity}=local;
  const task = { ...(reused ? {} : common), ...identity, ...(sameUpstream?{}:{upstream}),
    ...(t.uses ? { shared:inputs(room.work,t.uses).map(row=>material('shared',row.id,row)) } : {}),
    ...(room.work ? { results:Object.fromEntries(Object.entries(room.work.results)
      .filter(([id])=>t.files.includes('out.'+id)).map(([id,value])=>[id,material('results',id,value)])) } : {}),
    ...(contract ? { preserve:contract.preserve.filter(p=>t.files.includes(p.file)),
      expected:contract.expected.filter(p=>t.files.includes(p.file)) } : {}) };
  return { state, lease:t.lease, until:t.until, task, ...(state==='busy'?{taskId:t.id}:{}),
    ...(viewKey ? { viewKey } : {}), ...(known ? {inputKeys} : {}),
    ...(upstreamKey ? {upstreamKey} : {}),
    ...(reused || references || sameUpstream ? {partial:true,reusedFields:[...(reused?Object.keys(common):[]),
      ...(sameUpstream?['upstream']:[])]} : {}),
    remaining:balance(room.ledger,room.limit).remaining };
}
function finishTask(room: Room, w: Slot, t: Task, a: any, notify: Notify) {
  const s = room.swarm!;
  const usage=normalize(a.usage), now=Date.now();
  const timed=t.assignedAt!==undefined && t.claimedAt!==undefined && t.assignedAt<=t.claimedAt && t.claimedAt<=now;
  // Only a matched in-place send can measure the additional lead round trip.
  // A closed/resumed slot or an unrelated previous task is not a sample.
  const route=t.timingGroup && t.selection ? s.routes?.findLast(r=>r.task===t.id) : undefined;
  const prior=route?.tool==='send_input' && route.status==='matched' && route.member===w.member && w.runs && w.last
    ? s.feedback?.findLast(r=>r.member===w.member) : undefined;
  const previous=prior?.task===w.last && prior?.state==='passed' ? byId(s,prior.task) : undefined;
  const gap=timed && previous?.state==='passed' && previous.attempts===1 && timingKey(previous)===timingKey(t) &&
    previous.kind==='analyze' && !previous.risk && !previous.owner && !previous.obsolete &&
    same(previous.selection?.choice,w.actual) ? t.assignedAt!-prior!.at : -1;
  const metrics={...(route?.tool==='send_input'?{handoffMs:gap>=0 && gap<=ttl?gap:null}:{}),
    claimWaitMs:timed?t.claimedAt!-t.assignedAt!:null,
    elapsedMs:timed?now-t.claimedAt!:null,tokens:usage?usage.input+usage.output:null};
  settle(room.ledger, t.lease!, usage);
  release(t);
  t.state = t.obsolete?'stale':a.ok ? 'passed' : 'failed';
  delete t.obsolete;
  t.note = a.note;
  w.kind = t.kind;
  w.runs++;
  w.at = Date.now();
  w.last = t.id;
  w.summary = t.note;
  refreshChecks(room);
  if (t.state === 'passed' && t.after.some((id) => byId(s, id).state !== 'passed')) invalidate(s, t);
  feedback(room,t,metrics);
  const unlocked = s.tasks.filter(
    (o) =>
      o.after.includes(t.id) && o.state === 'ready' && o.after.every((id) => byId(s, id).state === 'passed'),
  );
  for (const o of unlocked)
    if (o.owner && o.owner !== w.member) notify(o.owner, randomUUID(), `依赖已满足 ${o.id}，由调度器分配`);
  notify('lead', randomUUID(), `${t.id} ${t.state} ${t.note}`);
  // A worker can immediately take another compatible task without a host round trip.
  let next: Task | undefined;
  // A managed assignment always needs a new dispatch and a matched host
  // receipt. Do not build a queue we are forbidden to consume here.
  if (!s.hostModels&&!s.managed&&!s.refreshHost&&!blocked(room) && t.state === 'passed' && !s.aborted && !w.pending && w.runs < maxRuns && !busy(room, w.member)) {
    const {policy,available}=dispatchQueue(room);
    if(!policy.central && policy.running<policy.cap)next = available.find(
      (o) =>
        !(policy.mode==='adaptive' && o.risk) && !o.complexity && !o.needs && o.kind === t.kind &&
        !(o.kind==='verify'&&room.work?.implementers?.includes(w.member)) && eligible(s, o, w.member) &&
        o.estimate <= balance(room.ledger, room.limit).remaining,
    );
    if (next) assign(room, next, w);
  }
  // Only claim an already eligible assignment, using the same lease, version and attempt checks as next.
  const continuation = next && a.takeNext ? claimNext(room, w) : undefined;
  return { state: t.state, unlocked: unlocked.map((o) => o.id), next: next?.id,
    ...(continuation ? { continuation } : {}), stop: !next || (!!continuation && continuation.state !== 'claimed') };
}
function acceptance(room: Room) {
  const s = room.swarm!;
  if (s.tasks.some((t) => t.state !== 'passed' && t.state !== 'rejected'))
    return '还有未审定、失败或待完成的工作';
  if (room.entries.some((e) => e.topic === 'work.lead' && e.state === 'failed'))
    return '组长的集成验收未通过';
  const checks = s.tasks.filter((t) => t.state === 'passed' && t.kind === 'verify');
  if (!checks.length) return '缺少有效的独立验证记录';
  for (const t of s.tasks)
    if (t.kind === 'change' && t.state === 'passed') {
      if (
        !t.files.every((f) =>
          checks.some(
            (c) => !t.editors?.includes(c.worker!) && c.files.includes(f) && c.after.includes(t.id),
          ),
        )
      )
        return `缺少修改后的独立验证 ${t.id}`;
    }
  if (active(s).length || room.entries.some((e) => e.state === 'running'))
    return '还有在途工作或未确认回收的代理';
}
export function canClose(room: Room) {
  const s = room.swarm!;
  assert(
    !room.entries.some((e) => e.state === 'running') &&
      !active(s).length &&
      !s.tasks.some((t) => t.state === 'running'),
    '请先处理在途任务并由宿主确认关闭代理',
  );
  if (!s.aborted) assert(s.accepted && !acceptance(room), '交付条件未满足，不能作为成功结单');
  return s.aborted ? 'aborted' : 'accepted';
}
type Notify = (member: string, ref: string, note: string) => unknown;
export function swarmOperation(
  room: Room,
  a: any,
  me: string,
  notify: Notify,
  store: Store,
  roomId: string,
  directory?:Catalog,
): any {
  const s = room.swarm!;
  const lead = me === 'lead',
    w = s.slots.find((w) => w.member === me);
  if (['dispatch', 'decide', 'accept', 'ack', 'abort'].includes(a.op))
    assert(lead, '仅组长可调度、核准或确认宿主操作');
  if (!s.aborted && (s.accepted || ['accept', 'dispatch', 'decide'].includes(a.op))) refreshChecks(room);
  if (s.aborted || s.accepted) assert(['dispatch', 'ack', 'finish', 'renew'].includes(a.op), '已终止或验收');
  switch (a.op) {
    case 'propose': {
      assert(lead || current(s, me)?.started, '成员仅能在本人执行期间提出新工作');
      const result = proposal(room, a.task, me);
      if (!lead && result.state !== 'duplicate')
        notify('lead', randomUUID(), `发现任务 ${result.taskId} ${result.state}`);
      return result;
    }
    case 'decide': {
      const t = byId(s, a.taskId);
      if(a.ok)inputs(room.work,t?.uses);
      assert(
        t && ['failed', 'review', 'stale', 'ready'].includes(t.state),
        '只能处理尚未执行、待审或待重派的任务',
      );
      if (!a.ok) assert(!(t.attempts && t.kind === 'change'), '已执行的修改须复核后重派或中止');
      if (a.ok) {
        assert(
          t.attempts < 3 && !s.slots.some((w) => w.state === 'lost' && w.member === t.worker),
          '已达三次尝试上限或原代理尚未回收',
        );
        assert(
          t.after.every((id) => byId(s, id).state !== 'rejected'),
          '依赖已被驳回',
        );
      }
      t.state = a.ok ? 'ready' : 'rejected';
      t.decision = a.note;
      if (t.author !== 'lead') notify(t.author, randomUUID(), `${t.id} ${t.state} ${a.note}`);
      return { state: t.state };
    }
    case 'dispatch': {
      // Process genuine closures in the same transaction as the next outbox
      // batch. A stale/invalid receipt or a later error rolls both back.
      const receipts=a.acks?.map((r:any)=>{
        assert(s.slots.some(w=>w.pending?.actionId===r.actionId && w.pending.tool==='close_agent'),
          '只能合并本单待确认的回收动作');
        return {actionId:r.actionId,...acknowledge(room,r,store,roomId)};
      });
      if(directory&&(room.work||a.hostModels||s.hostModels))s.managed=true;
      if(a.hostModels){s.hostModels=a.hostModels;delete s.refreshHost;}
      if(s.managed&&!directory)directory={source:'missing',models:[]};
      if (a.tasks) assert(!s.aborted && !s.accepted, '本单已停止派单');
      // Opt in per request. Do not change caps, approve risks, defer a tail,
      // reuse a rejected model, or reinterpret a modification as analysis.
      const auto=a.adaptive && room.work && (room.work.plan.decision?.coordination??'adaptive')==='adaptive' &&
        s.managed && s.maxAgents>1 && !s.aborted && !s.accepted && !s.replanRequired && !blocked(room) &&
        !s.slots.some(w=>w.state==='lost') && !(s.feedback??[]).slice(-4).some(r=>r.state!=='passed');
      const ordinary=auto && a.tasks?.length>1 && a.tasks.every((t:any)=>t.kind==='analyze' && !t.risk && !byId(s,t.id));
      // Enable alias rewriting only if there is an exact repeat. analysisBatch
      // also checks normalized upstreams, estimates, owners and scope.
      const seen=new Set<string>();
      const merge=ordinary && a.tasks.some(({id,...task}:any)=>{
        const key=digest(Object.keys(task).sort().map(k=>[k,task[k]]));
        if(seen.has(key))return true;
        seen.add(key);return false;
      });
      if(a.adaptive)a={...a,costAware:!!auto,mergeAnalysis:!!merge};
      const proposals = a.mergeAnalysis ? analysisBatch(room,a.tasks,me)
        : a.tasks?.map((task: any) => proposal(room, task, me));
      const initial=a.dryRun ? new Set(s.tasks.map(t=>t.id)) : undefined;
      if(!blocked(room))planChecks(room);
      const context=dispatchContext(room,directory,a.keepWarm===true,a.costAware===true);
      if (!a.tasks && a.limit === undefined && !a.compact && !a.preview && !a.dryRun) return dispatch(room,context);
      const actions = [];
      let stop;
      const initialQueue = a.dryRun ? context.queue() : undefined;
      // Bound additional work, not the number of cleanup actions. No active
      // slot is preempted and a stale or missing measurement is never inferred.
      const c=a.capacity;
      const headroom=c?Math.min(6,c.cpuSlots,Math.floor(Math.max(0,c.freeBytes-c.reserveBytes)/c.perAgentBytes)):undefined;
      let admitted=0;
      const before = a.dryRun ? balance(room.ledger,room.limit).remaining : 0;
      for (let i = 0; i < (a.limit ?? (a.dryRun ? 6 : 1)); i++) {
        const firstMember=a.paceTail && i===1 && actions[0].tool==='send_input' ? actions[0].member : undefined;
        const action = dispatch(room,context,i===0?initialQueue:undefined,firstMember,a.paceTail==='measured',headroom!==undefined && admitted>=headroom);
        if (!('actionId' in action)) { stop = action; break; }
        if(action.tool!=='close_agent')admitted++;
        const { files, summary, ...rest } = action;
        actions.push(a.compact ? { ...rest, fileCount: files?.length } : action);
      }
      const policy=a.adaptive?{adaptive:{...(headroom!==undefined?{headroom,admitted}:{}),costOrder:context.enabled,aliases:proposals?.filter((p:any)=>p.alias).length??0}}:{};
      if (initialQueue) {
        const baseline=initialQueue.policy;
        // This room exists only inside a read snapshot. Never return executable
        // action IDs, native IDs, leases, or an auto-created verification ID.
        const planned=actions.filter(a=>a.tool!=='close_agent');
        const split=planned.map(action=>({member:action.member,kind:action.kind,taskId:initial!.has(action.taskId!)?action.taskId:undefined,
          mode:action.tool==='spawn_agent'?'new':'reuse',profile:action.selection?.choice,
          ...(a.costAware?{startup:action.tool==='spawn_agent'?'spawn':action.tool==='resume_agent'?'resume':'send'}:{}),
          ...(context.paths?.has(action.taskId!)?{pathMs:context.paths.get(action.taskId!)}:{})}));
        // One additional assignment is the first productive action of the
        // same simulation. Do not change maxAgents, assume closures have been
        // acknowledged or count an existing lease as a newly available slot.
        const estimate=before-balance(room.ledger,room.limit).remaining;
        const newAgents=split.filter(p=>p.mode==='new').length;
        const single={tasks:split.length?1:0,newAgents:Number(split[0]?.mode==='new'),
          estimate:split.length?current(s,split[0].member)!.estimate:0};
        const comparison={running:baseline.running,cap:baseline.cap,strategy:baseline.strategy,
          dependencies:baseline.blockedBy.length,approval:s.tasks.filter(t=>t.state==='review').length,
          atLimit:actions.length===(a.limit??6),single,
          extra:{tasks:split.length-single.tasks,newAgents:newAgents-single.newAgents,estimate:estimate-single.estimate}};
        return {state:'simulation',...policy,split,parallel:split.length,newAgents,comparison,
          ...(a.costAware?{costPolicy:{active:context.enabled,unstable:context.guard?.unstable??0,rotation:context.guard?.rotation??0}}:{}),
          ...(stop?.state==='deferred_tail'?{tail:stop}:{}),
          release:actions.length-split.length,estimate,
          stop:stop?.state,proposals,delivered:false};
      }
      return { state: 'batch', ...policy, ...(receipts?{receipts}:{}), proposals, actions, stop,...(room.work?{scheduling:scheduling(room)}:{}), ...(a.preview ? { criteriaCount: s.criteria.length,...(room.work?{universal:true,workEffort:room.work.plan.effort}:{}) } : {}) };
    }
    case 'ack': {
      if (!a.acks) return acknowledge(room, a, store, roomId);
      // The caller's SQLite transaction includes the identity table and all pending slots.
      const receipts = a.acks.map((r: any) => ({ actionId: r.actionId, ...acknowledge(room, r, store, roomId) }));
      const wait=a.compact && a.acks.every((r:any)=>r.ok) ? waitHint(room) : undefined;
      return { state: 'batch', receipts, ...(wait?{wait}:{}) };
    }
    case 'next':
      assert(w, '未注册的成员');
      return claimNext(room, w, a.compact ? { roomId, ifView:a.ifView, knownInputs:a.knownInputs, ifUpstream:a.ifUpstream } : undefined);
    case 'finish':
    case 'renew': {
      const t = current(s, me);
      assert(w && t && t.lease === a.lease && t.started, '任务租约无效');
      if (a.op === 'renew') {
        assert(!t.obsolete,'依据已变更，请停止并上报失效任务');
        t.until = Date.now() + ttl;
        return { state: 'running', until: t.until };
      }
      return finishTask(room, w, t, a, notify);
    }
    case 'accept': {
      const problem = acceptance(room);
      if (problem) return { state: 'blocked', reason: problem };
      s.accepted = a.note;
      return { state: 'accepted' };
    }
    case 'abort': {
      assert(!s.tasks.some((t) => t.state === 'running'), '仍有在途分工，请先等候回执或核实中断');
      s.aborted = a.note;
      return { state: 'aborted' };
    }
  }
}
export function checkSwarm(room: Room) {
  refreshChecks(room);
}
