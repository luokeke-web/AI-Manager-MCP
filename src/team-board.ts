import {draftSchema,storeDrafts,loadDrafts} from './room-state.ts';
import {intent} from './intent.ts';
import {share} from './shared.ts';
import {guidance} from './strategy.ts';
import {reflect} from './evidence.ts';
import {knowledge,refresh,stampCheckpoint,handoffReview} from './knowledge.ts';
import {control,guard,hold,pool,validateOutputs} from './discipline.ts';
import {blocked,progress,type Control,design,validateShape,workSchema,type Work} from './work.ts';
import {newWork,submitResult,workScope} from './outcomes.ts';
import { contract, plan, qualityBrief, qualityView, validateFindings, assess, appendCorrection, gate, type Quality } from './quality.ts';
import { spend } from './spend.ts';
import {
  discardObsolete,scheduling,swarmFields,referenceNotes,
  makeSwarm,
  validateSwarm,
  swarmOperation,
  reconcile,
  checkSwarm,
  canClose,
  view,
  type Swarm,
} from './swarm.ts';
import { doctor } from './doctor.ts';
import { delta, type Sample } from './local-meter.ts';
import { randomUUID } from 'node:crypto';
import { fileDigest, type CheckPass } from './file-digest.ts';
import { lstatSync, realpathSync } from 'node:fs';
import { resolve, join, isAbsolute } from 'node:path';
import { assert, digest, field, inside, readJob, root, text } from './spec.ts';
import { newLedger, balance, count, normalize, reserve, settle, tokenLimit, type Ledger } from './budget.ts';
import type { Store } from './store.ts';

// Cooperative, local-only coordination. No tool input can execute a command or select an absolute file.
export const operations = [
  ...Object.keys(swarmFields),
  'share','previewChange','reflect','board','pause','resume','replan','plan','submitResult','reference','dispute','remember','recall','forget','bind','quality', 'amend', 'assess',
  'start',
  'doctor',
  'brief',
  'checkpoint',
  'lookup',
  'invite',
  'open',
  'claim',
  'renew',
  'finish',
  'send',
  'inbox',
  'status',
  'close',
] as const;
const fields: Record<string, string[]> = {
  ...swarmFields,
  share:['revision','entry'],previewChange:['decision','revision','change','project'],reflect:['revision','reflection'], board:['compact','ifView','since','mailLimit','taskStats'],pause:['note'],resume:['note','revision'],replan:['decision','revision','change','calculations','project'],plan:['work'], submitResult:['result','results','compact','knownResults'],reference:['note'],dispute:['dispute','revision'],bind:['knowledge'],remember:['knowledge'],recall:['knowledge'],forget:['knowledge'],
  quality: ['compact','ifView','knownResults'], amend: ['correction'], assess: ['revision','findings','compact'],
  start: ['work','quality','swarm', 'project', 'members', 'topics', 'maxTokens', 'requestId', 'ok', 'note', 'estimate'],
  doctor: [],
  brief: ['project', 'since'],
  checkpoint: ['project','note','paths'],
  lookup: ['topics'],
  invite: ['member'],
  open: ['name'],
  claim: ['topic', 'estimate', 'checkTopics'],
  renew: ['lease'],
  finish: ['lease', 'note', 'ok', 'usage', 'checkResults', 'takeNext', 'closeAfter', 'revision', 'findings', 'result', 'results'],
  send: ['to', 'members', 'note', 'messageId'],
  inbox: ['since', 'compact', 'mailLimit'],
  status: ['compact'],
  close: [],
};
const validId = (id: unknown): id is string =>
  text(id, 64) &&
  /^[\p{L}\p{N}][\p{L}\p{N}_.:-]*$/u.test(id) &&
  !['constructor', 'prototype', '__proto__'].includes(id);
const uuid = (id: unknown) => text(id, 36) && /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(id);
const finishingDrafts=(a:any)=>a.op==='finish' && (a.result!==undefined || a.results!==undefined);
function recordDrafts(room:Room,me:string,a:any){
  const drafts:{id:string;content:string}[]=a.results??[a.result];
  const items=drafts.map(r=>submitResult(room,me,r));
  const receipt=a.results===undefined?items[0]:{
    state:items.every(r=>r.state==='unchanged')?'unchanged':'recorded',items,delivered:false};
  return {drafts,receipt};
}
export function validateAction(a: any) {
  assert(a && typeof a === 'object' && operations.includes(a.op), '未知协作操作');
  assert(
    Object.keys(a).every(
      (k) => k === 'op' || (!['open', 'start', 'doctor'].includes(a.op) && k === 'ticket') || fields[a.op].includes(k),
    ),
    '未知协作字段',
  );
  if (a.op === 'doctor') return;
  if(a.op==='plan'){design(a.work);intent(a.work);return;}
  if(a.op==='pause'||a.op==='resume')assert(text(a.note,1000),'请记录暂停或恢复依据');
  if(a.op==='share')validateShape(a.entry,workSchema.entry);
  if(a.op==='share'||a.op==='resume'||a.op==='replan'||a.op==='previewChange'||a.op==='reflect')assert(typeof a.revision==='string'&&/^[a-f0-9]{64}$/.test(a.revision),'请先读取当前决策版本');
  if(a.op==='reflect')validateShape(a.reflection,workSchema.reflection);
  if(a.op==='replan'||a.op==='previewChange'){
    if(a.op==='previewChange')assert(a.change,'预览需完整的新范围');
    validateShape(a.decision,workSchema.decision);
    if(a.change!==undefined)validateShape(a.change,workSchema.change);
    if(a.project!==undefined)assert(a.change&&text(a.project,1024)&&isAbsolute(a.project)&&!/^[/\\]{2}/.test(a.project),'首次指定文件目录需要用户更正和本机绝对路径');
    if(a.calculations!==undefined){assert(!a.change,'请在变更内登记复算');validateShape(a.calculations,workSchema.calculations);}
  }
  if(a.op==='submitResult' || finishingDrafts(a)){
    if(finishingDrafts(a))assert(a.ok===true && !a.closeAfter && a.revision===undefined && a.findings===undefined,
      '仅成功的蜂群创作可随完成交稿，不能同时验收或结单');
    if(a.results===undefined)validateShape(a.result,workSchema.result);
    else {
      assert(a.result===undefined && Array.isArray(a.results) && a.results.length>=1 && a.results.length<=12,
        '单稿用 result 或批量用 results，最多 12 份，不可混用');
      const ids=new Set<string>();
      for(const r of a.results){
        validateShape(r,workSchema.result);
        assert(!ids.has(r.id),'同批成果编号重复');
        ids.add(r.id);
      }
      assert(Buffer.byteLength(JSON.stringify(a.results))<=65536,'批量成果超过 64 KiB，请按成果分批提交');
    }
  }
  if(a.op==='dispute'){
    validateShape(a.dispute,workSchema.dispute);
    assert(typeof a.revision==='string'&&/^[a-f0-9]{64}$/.test(a.revision),'请先核对资料版本');
  }
  if(a.op==='reference')assert(text(a.note,500),'请提供核查过的资料来源');
  if(['remember','recall','forget','bind'].includes(a.op)){
    validateShape(a.knowledge,workSchema.knowledge);
    if(a.op==='remember')assert(a.knowledge.confirmation && a.knowledge.value&&!a.knowledge.release,'保存需明确的用户授权和知识内容');
    else if(a.op==='bind')assert(!!a.knowledge.version!==!!a.knowledge.release&&Object.keys(a.knowledge).length===4,'请给出核对版本或撤销关联的原因');
    else assert(Object.keys(a.knowledge).length===3,'查询或删除仅需作用域、领域与键名');
  }
  if (a.op === 'brief' || a.op === 'checkpoint') {
    assert(uuid(a.ticket) && (a.project===undefined || (text(a.project, 1024) && isAbsolute(a.project) && !/^[/\\]{2}/.test(a.project))),
      '续办需本人票据与当前本机项目绝对路径');
    if (a.op === 'checkpoint') {
      assert(text(a.note, 1000) && (a.paths===undefined || (Array.isArray(a.paths) && a.paths.length <= 12 &&
        a.paths.every((f: string) => field(f)) && new Set(a.paths).size === a.paths.length)), '请提供简短交接和 1 到 12 个关键文件');
    }
    assert(a.since === undefined || count(a.since), '无效消息游标');
    return;
  }
  if (a.op === 'start') {
    if(a.work!==undefined){
      const p=design(a.work);
      assert(!a.quality && !a.swarm && a.ok===undefined && a.note===undefined,'通用工作不能混用旧档案或事后回执');
      assert(a.project || (!p.outputs.some(o=>o.path)&&!a.topics?.length),'文件成果和文件检查需要工作目录');
      assert(!p.readOnly,'请先理解需求，问答、澄清和只读预览不建执行单');
      assert(p.outputs.length && p.checks.length,'正式执行需明确成果与成功标准');
      assert(!a.members?.length||p.permissions.delegate,'成员分工需注明委派授权');
      assert(!p.decision?.parallel||a.members?.length,'并行分工需提供已获准的成员');
    }
    if(!a.work||a.project!==undefined)assert(
      text(a.project, 1024) && isAbsolute(a.project) && !/^[/\\]{2}/.test(a.project),
      '需要当前本机项目的绝对路径',
    );
    if (a.quality !== undefined) {
      contract(a.quality);
      assert(a.ok===undefined && a.note===undefined,'正式交付不可使用事后回执');
    }
    if (a.estimate !== undefined) {
      assert(a.ok === undefined && a.note === undefined, '单人回执不重复预留');
      assert(tokenLimit(a.estimate, 1) <= tokenLimit(a.maxTokens, 2_000_000), '预留超过总预算');
    }
    assert(a.requestId === undefined || uuid(a.requestId), '重试编号须为随机 UUID');
    assert(
      a.members === undefined ||
        (Array.isArray(a.members) &&
          a.members.length <= 39 &&
          a.members.every(validId) &&
          !a.members.includes('lead') &&
          new Set(a.members).size === a.members.length),
      '成员名称无效或重复，lead 自动加入',
    );
    assert(
      a.topics === undefined ||
        (Array.isArray(a.topics) &&
          a.topics.length <= 60 &&
          a.topics.every(
            (t: any) =>
              t &&
              ['check', 'knowledge'].includes(t.kind) &&
              validId(t.id) &&
              !t.id.startsWith('work.') &&
              Object.keys(t).every((k) =>
                ['id', 'kind', 'definition', 'files', 'owner', 'notify'].includes(k),
              ),
          )),
      '只允许验证或分析主题',
    );
    if (a.swarm !== undefined) {
      makeSwarm(a.swarm);
      assert(a.ok === undefined && a.note === undefined && a.members?.length, '蜂群需要已获准的成员');
    }
    if (a.ok !== undefined || a.note !== undefined) {
      assert(
        typeof a.ok === 'boolean' &&
          text(a.note, 500) &&
          !a.members?.length &&
          !a.topics?.length &&
          a.maxTokens === undefined,
        '单人回执仅适用于没有共享检查和指定预算的简单任务，须提供 ok 和 note',
      );
    }
    tokenLimit(a.maxTokens, 2_000_000);
    return;
  }
  if (a.op === 'open') {
    assert(
      text(a.name, 106) && /^(?!.*\.\.)[\p{L}\p{N}_][\p{L}\p{N}\p{M}_ .()-]{0,100}\.json$/u.test(a.name),
      '需要 jobs 下的清单文件名',
    );
    return;
  }
  assert(uuid(a.ticket), '需要成员票据');
  if(a.op==='amend') assert(text(a.correction,1000),'缺少用户更正原文');
  const finalReview = a.op==='finish' && (a.revision!==undefined || a.findings!==undefined);
  if(finalReview) assert(a.ok===true && a.closeAfter===true,'随验收结单需明确成功并指定 closeAfter=true');
  if(a.op==='assess'||finalReview){
    assert(typeof a.revision==='string' && /^[a-f0-9]{64}$/.test(a.revision),'请先读取当前质量版本');
    validateFindings(a.findings);
  }
  if (a.compact !== undefined) assert(typeof a.compact === 'boolean', '摘要标志无效');
  if (a.ifView !== undefined) assert(a.compact === true && typeof a.ifView === 'string' && /^[a-f0-9]{64}$/.test(a.ifView), '条件回读需 compact=true 和上次 viewKey');
  if (a.knownResults !== undefined) {
    assert(a.compact===true && a.ifView===undefined && Array.isArray(a.knownResults) && a.knownResults.length<=12 &&
      a.knownResults.every((key:unknown)=>typeof key==='string' && /^[a-f0-9]{64}$/.test(key)) &&
      new Set(a.knownResults).size===a.knownResults.length,'分稿回读需 compact=true 和最多 12 个不重复的已读键，不与 ifView 混用');
  }
  if (Object.hasOwn(swarmFields, a.op)) validateSwarm(a, validId, uuid);
  if (a.op === 'lookup') {
    assert(Array.isArray(a.topics) && a.topics.length > 0 && a.topics.length <= 6 && a.topics.every((t: any) =>
      t?.kind === 'knowledge' && validId(t.id) && text(t.definition, 500) && Array.isArray(t.files) &&
      t.files.length > 0 && t.files.length <= 12 && t.files.every((f: string) => field(f)) &&
      new Set(t.files).size === t.files.length && Object.keys(t).every(k => ['kind','id','definition','files'].includes(k))) &&
      new Set(a.topics.map((t: any) => t.id)).size === a.topics.length, '仅允许按定义和文件查询最多六项知识');
  }
  if (a.op === 'invite') assert(validId(a.member), '成员名无效');
  if (a.op === 'claim') {
    if(a.checkTopics!==undefined)assert(a.topic===undefined && Array.isArray(a.checkTopics) &&
      a.checkTopics.length>=1 && a.checkTopics.length<=6 && a.checkTopics.every(validId) &&
      new Set(a.checkTopics).size===a.checkTopics.length,'批量认领需 1 至 6 个不同的检查编号，不与 topic 混用');
    else assert(
      validId(a.topic) ||
        (typeof a.topic === 'string' && a.topic.startsWith('work.') && validId(a.topic.slice(5))),
      '需要有效主题',
    );
    tokenLimit(a.estimate, 1);
  }
  if (a.op === 'renew' || a.op === 'finish') assert(uuid(a.lease), '需要认领号');
  if (a.op === 'finish' || a.op === 'send') assert(text(a.note, 500), '摘要需为 1 至 500 字');
  if (a.op === 'finish') {
    assert(typeof a.ok === 'boolean', '必须明确是否成功');
    if(a.checkResults!==undefined){
      assert(a.ok && !a.closeAfter && !a.takeNext && !finishingDrafts(a) && !a.findings && Array.isArray(a.checkResults) &&
        a.checkResults.length>0 && a.checkResults.length<=6 && a.checkResults.every((r:any)=>r &&
        Object.keys(r).length===3 && validId(r.topic) && uuid(r.lease) && text(r.note,500)) &&
        new Set(a.checkResults.map((r:any)=>r.topic)).size===a.checkResults.length,'需逐项填写不重复的本人同领检查、租约和实测摘要');
    }
    assert(a.closeAfter === undefined || typeof a.closeAfter === 'boolean', '结束标志无效');
    assert(!a.closeAfter || !a.takeNext, '结单时不可连领');
    assert(a.takeNext === undefined || typeof a.takeNext === 'boolean', '连续认领标志无效');
    if (a.usage !== undefined)
      assert(
        normalize(a.usage) &&
          Object.keys(a.usage).every((k) =>
            ['input_tokens', 'output_tokens', 'cached_input_tokens'].includes(k),
          ),
        '用量格式无效',
      );
  }
  if (a.op === 'send') {
    assert(validId(a.messageId),'需要消息去重编号');
    if (a.members===undefined) assert(validId(a.to),'需要接收者和去重编号');
    else assert(a.to===undefined && Array.isArray(a.members) && a.members.length>=1 && a.members.length<=12 &&
      a.members.every(validId) && new Set(a.members).size===a.members.length,'群发仅指定 1 至 12 位不同的接收者，不与 to 混用');
  }
  if(a.taskStats!==undefined)assert(a.op==='board' && a.taskStats===true && a.compact===true,'任务用量只接受紧凑看板');
  if(a.op==='board' && a.since!==undefined)assert(a.compact===true && count(a.since),'看板收件需 compact=true 和有效游标');
  if(a.mailLimit!==undefined)assert(a.compact===true && (a.op==='inbox' || count(a.since)) &&
    count(a.mailLimit) && a.mailLimit>=1 && a.mailLimit<=60,'批读需紧凑收件、有效游标和 1 至 60 条上限');
  if (a.op === 'inbox') assert(a.since === undefined || count(a.since), '无效消息游标');
}
export type Topic = {
  id: string;
  kind: 'knowledge' | 'check' | 'work';
  files: string[];
  definition: string;
  notify: string[];
  owner?: string;
};
type Entry = {
  baseline?: Sample;
  topic: string;
  owner: string;
  revision: string;
  state: 'running' | 'passed' | 'recorded' | 'failed' | 'stale' | 'expired';
  lease?: string;
  until?: number;
  note?: string;
};
export type Room = {
  control?:Control;
  work?:Work;
  quality?: Quality;
  delivery?: 'unverified' | 'accepted' | 'aborted';
  checkpoint?: { at: number; note: string; versions: Record<string, string> };
  transfer?: { hash: string; expires: number; resumeFrom?: string };
  swarm?: Swarm;
  project: string;
  members: string[];
  topics: Topic[];
  ledger: Ledger;
  limit: number;
  entries: Entry[];
  saved: number;
  closed?: boolean;
};
export const leaseMs = 10 * 60_000;
export function manifest(raw: any, native = false, projectless=false) {
  assert(projectless || text(raw?.project), '缺少项目根目录');
  const project = projectless?'':realpathSync(resolve(root, raw.project));
  assert(projectless||lstatSync(project).isDirectory(), '项目目录无效');
  const members: string[] = raw.members;
  assert(
    Array.isArray(members) &&
      members.length > 0 &&
      members.length <= 40 &&
      members.every(validId) &&
      new Set(members).size === members.length,
    '成员需为 1 至 40 个不同的名称',
  );
  assert(
    Array.isArray(raw.topics) && (native || raw.topics.length > 0) && raw.topics.length <= 100,
    '需要 1 至 100 个协作主题',
  );
  const seen = new Set<string>();
  const topics: Topic[] = raw.topics.map((t: any) => {
    assert(
      validId(t.id) && !seen.has(t.id) && ['check', 'knowledge'].includes(t.kind) && text(t.definition, 500),
      '主题、类型或定义无效',
    );
    seen.add(t.id);
    const notify = t.notify ?? [];
    assert(
      Array.isArray(notify) &&
        notify.every((m: string) => members.includes(m)) &&
        new Set(notify).size === notify.length,
      '通知对象无效',
    );
    assert(!Object.hasOwn(t, 'owner') || members.includes(t.owner), '负责人无效');
    assert(
      Array.isArray(t.files) && t.files.length > 0 && t.files.length <= 4096,
      '请列出影响该结论的输入文件',
    );
    const files: string[] = t.files.map(field).sort();
    assert(new Set(files).size === files.length, '重复输入文件');
    return { id: t.id, kind: t.kind, definition: t.definition, files, notify, owner: t.owner };
  });
  return {
    project,
    members,
    topics,
    entries: [],
    ledger: newLedger(),
    limit: tokenLimit(raw.maxTokens, 2_000_000),
    saved: 0,
  } as Room;
}
// Keep only hashes of the declared files. Reject links, missing files and unexpected directories.
export function fingerprint(project: string, t: Topic) {
  return topicFingerprint(project, t);
}
function topicFingerprint(project: string, t: Topic, pass?: CheckPass) {
  if(!project && t.kind==='work')return digest(['work',t.id]);
  assert(project && realpathSync(project) === project, '项目根目录已改变');
  if (t.kind === 'work') return digest([project, t.kind, t.id]);
  const inputs = t.files.map((name) => {
    let file = project;
    for (const part of name.split('/')) {
      file = join(file, part);
      assert(!lstatSync(file).isSymbolicLink(), '拒绝链接输入');
    }
    const st = lstatSync(file, { bigint: true });
    assert(st.isFile() && st.size <= 32 * 1024 * 1024 && inside(project, realpathSync(file)), '版本输入无效');
    return [name, fileDigest(file, st, pass)];
  });
  return digest([project, t.kind, t.definition, inputs, process.platform, process.arch, process.version]);
}
const initialized=new WeakSet<object>();
function tables(store: Store) {
  if(initialized.has(store.db))return;
  store.db
    .exec(`CREATE TABLE IF NOT EXISTS swarm_agents(agent TEXT PRIMARY KEY COLLATE NOCASE,room TEXT,member TEXT);
    CREATE TABLE IF NOT EXISTS rooms(id TEXT PRIMARY KEY,state TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS starts(key TEXT PRIMARY KEY,room TEXT,spec TEXT);
    CREATE TABLE IF NOT EXISTS participants(ticket TEXT PRIMARY KEY,room TEXT,member TEXT);
    CREATE TABLE IF NOT EXISTS mailbox(seq INTEGER PRIMARY KEY,room TEXT,sender TEXT,recipient TEXT,ref TEXT,note TEXT,UNIQUE(room,sender,recipient,ref));
    CREATE INDEX IF NOT EXISTS delivery ON mailbox(room,recipient,seq);
    CREATE TABLE IF NOT EXISTS knowledge(revision TEXT PRIMARY KEY,at INTEGER,note TEXT);
    ${draftSchema}`);
  initialized.add(store.db);
}
export function sharedKnowledge(
  store: Store,
  project: string,
  inputs: { definition: string; files: string[] }[],
) {
  if (!inputs.length) return [];
  tables(store);
  const lookup = store.db.prepare('SELECT note FROM knowledge WHERE revision=? AND at>?');
  return inputs.flatMap(({ definition, files }) => {
    const revision = fingerprint(project, {
      definition,
      kind: 'knowledge',
      id: 'summary',
      files: [...files].sort(),
      notify: [],
    });
    const hit = lookup.get(revision, Date.now() - 30 * 86400000);
    return hit ? [{ definition, files, note: String(hit.note) }] : [];
  });
}
function expire(room: Room) {
  for (const entry of room.entries) {
    if (entry.state !== 'running' || (entry.until ?? 0) > Date.now()) continue;
    settle(room.ledger, entry.lease!);
    entry.state = 'expired';
    delete entry.lease;
    delete entry.until;
  }
}
function workTopic(member: string): Topic {
  return {
    id: 'work.' + member,
    kind: 'work',
    owner: member,
    definition: '执行分工并回报变更及未验证项',
    files: [],
    notify: member === 'lead' ? [] : ['lead'],
  };
}
function stableTicket(secret: string, room: string, member: string) {
  const hex = digest([secret, room, member]);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}
export function checkpointState(room: Room) {
  const saved = room.checkpoint;
  if (!saved) return;
  const paths = Object.keys(saved.versions);
  const changed = paths.filter((path) => {
    try { return checkpointVersion(room.project, path) !== saved.versions[path]; } catch { return true; }
  });
  return { at: saved.at, note: saved.note, paths, changed, recheck: changed.length > 0 };
}
function checkpointVersion(project: string, name: string) {
  return fingerprint(project, { kind: 'check', id: 'snapshot', files: [field(name)], definition: 'handoff-v1', notify: [] });
}
function claimLead(room: Room, estimate: number, sample?: Sample) {
  const lease = randomUUID(), until = Date.now() + leaseMs;
  const topic = room.topics.find(t => t.id === 'work.lead' && t.kind === 'work' && t.owner === 'lead');
  assert(topic, '无组长任务');
  reserve(room.ledger, lease, estimate, room.limit);
  room.entries.push({ topic: topic.id, owner: 'lead', revision: fingerprint(room.project, topic),
    state: 'running', lease, until, baseline: sample });
  return { lease, until };
}
// Re-read file fingerprints on this request, not at dispatch. These are
// observations only: never create a check, settle a lease or mark an alias.
function readChecks(room:Room, task:{kind:string;files:string[]}, ids:string[]) {
  const pass:CheckPass = new Map();
  return ids.map(id=>{
    const t=room.topics.find(t=>t.id===id && t.kind==='check');
    if (task.kind!=='analyze' || !t || !t.files.every(f=>task.files.includes(f))) return {id,state:'unavailable'};
    const entries=room.entries.filter(e=>e.topic===id);
    if (entries.some(e=>e.state==='running')) return {id,state:'claim_required'};
    const row=entries.find(e=>e.state==='passed');
    if (row) {
      try {
        if (topicFingerprint(room.project,t,pass)===row.revision)
          return {id,state:'reuse',revision:row.revision,owner:row.owner,note:row.note};
      } catch { /* A missing or replaced input is not evidence. */ }
    }
    return {id,state:'claim_required'};
  });
}
// Batch and single claims use the same fingerprint, owner, metering and
// budget rules. Each call reads the latest entries, including an earlier
// reservation or a verified alias in this transaction. No scheduler dispatch.
function claimTopic(room:Room, t:Topic, me:string, estimate:number, sample:Sample|undefined,
    db:Store['db'], batch?:{pass:CheckPass;reserved:boolean}) {
  const {ledger,limit,entries}=room;
  const revision=topicFingerprint(room.project,t,batch?.pass);
  const previous=entries.find(e=>e.revision===revision && ['running','passed'].includes(e.state));
  if (previous?.state==='running')return {
    state:'busy',owner:previous.owner,until:previous.until,
    ...(previous.owner===me && (!batch || previous.topic===t.id)?{lease:previous.lease}:{}),
  };
  // A changed input never legitimizes the old measurement. In batch mode
  // allow the existing owner to settle first, rather than stacking leases.
  if(batch && entries.some(e=>e.topic===t.id && e.state==='running'))return {state:'pending'};
  const cached=t.kind==='knowledge' && db.prepare('SELECT note FROM knowledge WHERE revision=? AND at>?')
    .get(revision,Date.now()-30*86400000);
  if(previous || cached){
    if(room.quality && t.kind==='check' && previous && previous.topic!==t.id){
      assert(!entries.some(e=>e.topic===t.id && e.state==='running'),'同名检查仍在执行');
      room.entries=entries.filter(e=>e.topic!==t.id);
      room.entries.push({...previous,topic:t.id});
    }
    room.saved++;
    return {state:'reuse',revision,source:previous?'team':'project',note:previous?.note || (cached && cached.note)};
  }
  if(t.owner && t.owner!==me)return {state:'assigned',owner:t.owner};
  if(batch?.reserved)return {state:'pending'};
  if(sample)assert(!entries.some(e=>e.state==='running' && e.baseline?.source===sample.source),
    '同一会话仅可同时自动计量一项任务');
  if(balance(ledger,limit).remaining<estimate)return {state:'budget_exhausted'};
  const lease=randomUUID(),until=Date.now()+leaseMs;
  reserve(ledger,lease,estimate,limit);
  room.entries=entries.filter(e=>e.topic!==t.id || e.state==='running');
  room.entries.push({baseline:sample,topic:t.id,revision,owner:me,state:'running',lease,until});
  if(batch)batch.reserved=true;
  return {state:'claimed',lease,revision,until,definition:t.definition,metering:!!sample};
}
// Explicitly batched public checks use the existing reservation, file identity,
// budget and notification rules. This is never an automatic claim for a retry.
function collectChecks(room:Room,a:any,result:any,me:string,sample:Sample|undefined,db:Store['db']){
  const s=room.swarm!;
  const t=s.tasks.find(x=>x.id===result.task.id && x.worker===me && x.state==='running' && x.started);
  assert(room.work && s.managed && (room.work.plan.decision?.coordination??'adaptive')==='adaptive' &&
    t && t.kind==='analyze' && !t.risk && !t.obsolete && t.attempts===1 && !sample &&
    !blocked(room) && !s.aborted && !s.accepted && !s.replanRequired,'仅已获准、未暂停的首次普通分析可显式同领');
  const topics:Topic[]=a.checkTopics.map((id:string)=>{
    const c=room.topics.find(x=>x.id===id && x.kind==='check');
    assert(c && c.files.every(f=>t.files.includes(f)),'未登记或超出本人分工的公共检查');return c;
  });
  const pass:CheckPass=new Map();
  const versions=topics.map(c=>({id:c.id,revision:topicFingerprint(room.project,c,pass)}));
  if(result.state==='busy'){
    assert(t.collected && t.collected.length===versions.length && versions.every((v,i)=>
      v.id===t.collected![i].id && v.revision===t.collected![i].revision),'原同领清单或版本已变化，先处理旧租约');
    result.collection='replay';
    result.reservations=t.collected.flatMap(v=>{
      const e=room.entries.find(x=>x.topic===v.id && x.owner===me && x.state==='running' && x.lease && digest(x.lease)===v.binding);
      return e?[{topic:v.id,state:'busy',lease:e.lease,until:e.until,revision:e.revision}]:[];
    });
    return;
  }
  assert(result.state==='claimed' && !t.collected && !room.entries.some(e=>e.owner===me && e.state==='running'),
    '先完成本人在途公共检查');
  const pending=topics.filter((_,i)=>result.checks[i].state!=='reuse');
  const cost=tokenLimit(a.estimate,1)*pending.length;
  if(balance(room.ledger,room.limit).remaining<cost){result.collection='budget_exhausted';return;}
  if(new Set(versions.map(v=>v.revision)).size!==topics.length || pending.some(c=>
    (c.owner && c.owner!==me) || room.entries.some(e=>e.state==='running' &&
      (e.topic===c.id || versions.some(v=>v.revision===e.revision))))){result.collection='separate';return;}
  const reservations:any[]=[];
  t.collected=versions.map((v,i)=>{
    const row=result.checks[i];
    if(row.state==='reuse'){assert(row.revision===v.revision,'检查版本变化');return v;}
    const r=claimTopic(room,topics[i],me,a.estimate,undefined,db,{pass,reserved:false});
    assert(r.revision===v.revision && (r.state==='claimed' || r.state==='reuse'),'预留状态变化，请核对本人在途记录');
    if(r.state==='reuse'){result.checks[i]={id:v.id,...r};return v;}
    reservations.push({topic:v.id,...r});return {...v,binding:digest(r.lease)};
  });
  result.reservations=reservations;
  result.collection='bound';
  result.remaining=balance(room.ledger,room.limit).remaining;
}
function settleChecks(room:Room,a:any,me:string,send:(to:string,ref:string,note:string)=>unknown){
  const s=room.swarm;
  const t=s?.tasks.find(x=>x.state==='running' && x.lease===a.lease && x.worker===me && x.started);
  if(!t?.collected){assert(!a.checkResults,'仅同领的本人任务可合并回执');return;}
  if(!a.ok)return; // Preserve independent failure and expiry handling.
  assert(!t.obsolete && !blocked(room) && t.until!>Date.now() && !s!.aborted && !s!.accepted && !s!.replanRequired,
    '分工已失效，不能批量完成');
  const results:any[]=a.checkResults??[],pass:CheckPass=new Map();
  const updates:{c:Topic;e:Entry;row:any}[]=[];
  for(const v of t.collected){
    const c=room.topics.find(x=>x.id===v.id && x.kind==='check')!;
    assert(c && c.files.every(f=>t.files.includes(f)) && topicFingerprint(room.project,c,pass)===v.revision,
      '同领输入已变，请逐项核实并报告失败');
    const e=room.entries.find(x=>x.topic===v.id && x.revision===v.revision);
    if(e?.state==='passed')continue;
    const row=results.find(x=>x.topic===v.id);
    assert(e && e.state==='running' && e.owner===me && e.until!>Date.now() && row && e.lease===row.lease &&
      digest(row.lease)===v.binding && !e.baseline,'缺少有效本人检查回执');
    updates.push({c,e,row});
  }
  assert(updates.length===results.length,'不可混入其他或已结检查');
  for(const {c,e,row} of updates){
    settle(room.ledger,e.lease!);e.state='passed';e.note=row.note;delete e.lease;delete e.until;
    for(const member of c.notify)if(member!==me)send(member,'result:'+row.lease,c.id+' passed '+e.revision.slice(0,12)+' '+row.note);
  }
  return updates.map(({c})=>c.id);
}
function adaptiveChecks(room:Room,a:any,result:any,me:string,sample:Sample|undefined,db:Store['db']){
  const {topics,entries,ledger,limit}=room;
  if (room.work && room.swarm?.managed &&
      (room.work.plan.decision?.coordination??'adaptive')==='adaptive') {
    const t=room.swarm.tasks.find(t=>t.id===result.task.id && t.worker===me && t.started && t.state==='running');
    if(t && t.kind==='analyze' && t.attempts===1 && !t.obsolete && !t.risk){
      // Advisory reads are scope-limited. Only the separate, explicitly
      // budgeted mode below may reserve one named public check.
      const scoped=topics.filter(c=>c.kind==='check' && c.files.every(f=>t.files.includes(f)) &&
        (!a.checkTopics || a.checkTopics.includes(c.id)));
      if(a.estimate!==undefined)assert(scoped.length===a.checkTopics.length,'预留检查超出本人分工或未登记');
      const warm=scoped.filter(c=>entries.some(e=>e.topic===c.id && e.state==='passed'));
      const page=warm.slice(0,6).map(c=>c.id);
      if(page.length && !a.checkTopics)result.checks=readChecks(room,t,page);
      const busy=scoped.filter(c=>entries.some(e=>e.topic===c.id && e.state==='running')).length;
      const reusable=result.checks?.filter((x:any)=>x.state==='reuse').length??0;
      if(a.estimate===undefined){
        result.checkPlan={scoped:scoped.length,reusable,busy,unread:warm.length-page.length,
          strategy:!scoped.length?'none':scoped.length===reusable?'read':
            busy || warm.length>page.length?'batch':'single'};
      }else{
        // A busy replay may recover an existing same-topic lease but never
        // reserve another check, even if the first one already settled.
        const wanted=result.checks.filter((x:any)=>x.state==='claim_required');
        const own=entries.find(e=>e.state==='running' && e.owner===me);
        const choice=own?wanted.find((x:any)=>x.id===own.topic):
          result.state==='claimed'?wanted.find((x:any)=>{
            const c=scoped.find(c=>c.id===x.id)!;
            return (!c.owner || c.owner===me) && !entries.some(e=>e.topic===x.id && e.state==='running');
          }):undefined;
        if(choice){
          assert(!blocked(room) && !room.swarm.aborted && !room.swarm.accepted && !room.swarm.replanRequired,
            '暂停或待重判时不可预留检查');
          const c=scoped.find(c=>c.id===choice.id)!;
          const r=claimTopic(room,c,me,tokenLimit(a.estimate,1),sample,db,{pass:new Map(),reserved:!!own});
          result.reservation={topic:c.id,...r};
          result.remaining=balance(room.ledger,room.limit).remaining;
        }
      }
    }
  }
}
// Feedback is a bounded window of settled attempts, not a billing ledger.
// Totals from incomplete samples must never be presented as a whole task.
function taskStats(s?:Swarm){
  const log=s?.feedback??[];
  const groups=new Map<string,typeof log>();
  for(const row of log){
    if(!groups.has(row.task))groups.set(row.task,[]);
    groups.get(row.task)!.push(row);
  }
  const metric=(rows:typeof log,key:'tokens'|'claimWaitMs'|'elapsedMs'|'handoffMs')=>{
    const values=rows.flatMap(row=>typeof row[key]==='number'?[row[key]!]:[]);
    const sum=values.reduce((a,b)=>a+b,0);
    return {samples:values.length,sum:values.length && Number.isSafeInteger(sum)?sum:null};
  };
  const recent=[...groups].sort((a,b)=>b[1].at(-1)!.at-a[1].at(-1)!.at).slice(0,12);
  return {scope:'feedback-window',attempts:log.length,atLimit:log.length>=300,requests:null,
    tokens:metric(log,'tokens'),claimWaitMs:metric(log,'claimWaitMs'),elapsedMs:metric(log,'elapsedMs'),
    handoffMs:metric(log,'handoffMs'),otherTasks:groups.size-recent.length,
    recent:recent.map(([id,rows])=>({id,attempts:rows.length,last:rows.at(-1)!.state,
      tokens:metric(rows,'tokens'),elapsedMs:metric(rows,'elapsedMs')}))};
}
function checkedEntries(room: Room) {
  const { entries, topics } = room;
  if (room.swarm && !room.closed) checkSwarm(room);
  const pass: CheckPass = new Map();
  const checked = entries.map(({ lease, baseline, revision, note, ...e }) => {
    if (e.state === 'passed') {
      try {
        if (topicFingerprint(room.project, topics.find((t) => t.id === e.topic)!, pass) !== revision)
          e.state = 'stale';
      } catch {
        e.state = 'stale';
      }
    }
    return { ...e, version: revision.slice(0, 12) };
  });
  return checked;
}
function briefSummary(room: Room, checked: ReturnType<typeof checkedEntries>, quality = qualityBrief(room)) {
  const swarm = room.swarm;
  const totals: Record<string, number> = {};
  const attention: { id: string; state: string; kind: string }[] = [];
  for (const { id, state, kind } of swarm?.tasks ?? []) {
    totals[state] = (totals[state] ?? 0) + 1;
    if (['review', 'stale', 'failed'].includes(state)) attention.push({ id, state, kind });
  }
  for (const e of checked) {
    if (['expired', 'stale', 'failed'].includes(e.state))
      attention.push({ id: e.topic, state: e.state, kind: 'topic' });
  }
  const pending = swarm?.slots.filter((w) => w.pending).map(({ member, pending, agentId }) => ({
    member, ...pending, agentId: pending?.tool === 'spawn_agent' ? undefined : agentId,
  }));
  return {
    ...(room.quality ? {quality} : {}),
    totals, pending, active: swarm?.slots.filter((w) => w.state !== 'closed' || w.pending).length,
    accepted: !!swarm?.accepted, aborted: !!swarm?.aborted,
    checks: checked.length, runningChecks: checked.filter((e) => e.state === 'running').length,
    attention: attention.slice(0, 8), moreAttention: Math.max(0, attention.length - 8),
  };
}
// A handoff has already drained all running tasks. Use the same stale-file and
// attention checks as brief, inside the transfer transaction, without a second fingerprint pass.
export function resumeLead(room: Room, estimate: number, sample?: Sample) {
  const lead = claimLead(room, estimate, sample);
  return { claim: { state: 'claimed', lease: lead.lease, until: lead.until, metering: !!sample },
    brief: briefSummary(room, checkedEntries(room)) };
}
export function coordinate(store: Store, a: any, sample?: Sample, directory?:import('./catalog.ts').Catalog) {
  validateAction(a);
  if (a.op === 'doctor') return doctor(store);
  if(a.op==='plan')return {...design(a.work),...(a.work.targets?{targets:a.work.targets}:{})};
  tables(store);
  const db = store.db;
  if (a.op === 'open' || a.op === 'start') {
    const native = a.op === 'start';
    const manifestFile = native ? undefined : readJob(a.name);
    const room = native
      ? manifest(
          {
            project: a.project,
            members: ['lead', ...(a.members ?? [])],
            topics: a.topics ?? [],
            maxTokens: a.maxTokens,
          },
          true,!!a.work&&a.project===undefined,
        )
      : manifest(manifestFile);
    if (a.swarm) room.swarm = makeSwarm(a.swarm);
    if(a.work){
      const w=room.work=newWork(a.work);
      validateOutputs(room);
      if(w.plan.decision?.parallel)room.swarm=pool(room,w.plan.decision.parallel);
    }
    if (native) room.topics.push(...(room.swarm ? ['lead'] : room.members).map(workTopic));
    const initial = native ? a.work ?? a.quality ?? (room.swarm && {
      wish:room.swarm.goal,criteria:room.swarm.criteria,files:room.swarm.files,
    }) : manifestFile?.quality;
    // The idempotency key binds to the request, never to later changes to a file.
    // Receipt records a finished one-person operation. No validation or token usage is inferred.
    if (native && typeof a.ok === 'boolean') {
      room.closed = true;
      room.delivery = 'unverified';
      room.ledger.unknown = 1;
      room.entries.push({
        topic: 'work.lead',
        owner: 'lead',
        revision: digest([room.project, 'work', 'work.lead']),
        state: a.ok ? 'recorded' : 'failed',
        note: a.note,
      });
    }
    const key = a.requestId && digest(a.requestId);
    // Keep idempotency keys from pre-intent rooms valid across upgrades.
    const inputRoom=room.work?{...room,work:{...room.work,intent:undefined}}:room;
    const originalSignature = a.estimate === undefined ? digest(inputRoom) : digest([inputRoom, a.estimate]);
    const signature = a.quality ? digest([originalSignature,a.quality]) : originalSignature;
    return store.tx(() => {
      const prior = key && db.prepare('SELECT room,spec FROM starts WHERE key=?').get(key);
      if (prior) assert(prior.spec === signature, '同一重试编号的项目或分工已发生变化');
      const id = prior ? String(prior.room) : randomUUID();
      if (!prior) {
        if (initial) {
          // Legacy swarm clients can coordinate, but may not certify a retrofit without a baseline.
          if(native && !a.quality && !a.work && room.swarm) {
            const existing=room.swarm.files.some(f=>lstatSync(join(room.project,f),{throwIfNoEntry:false}));
            if(!existing)room.quality=plan(room,initial);
          } else room.quality=plan(room,initial);
        }
        if (a.estimate !== undefined) claimLead(room, a.estimate, sample);
        db.prepare('INSERT INTO rooms VALUES(?,?)').run(id, JSON.stringify(room));
        if (key) db.prepare('INSERT INTO starts VALUES(?,?,?)').run(key, id, signature);
      }
      if (room.closed)
        return { room: id, closed: true, mode: 'receipt', verdict:'unverified', delivered:false, resumed: !!prior, ok: a.ok, metered: false };
      const tickets = Object.fromEntries(
        room.members.map((m) => {
          // A random request ID is a private retry capability. Never persist it in plaintext.
          const ticket = key ? stableTicket(a.requestId, id, m) : randomUUID();
          if (!prior) db.prepare('INSERT INTO participants VALUES(?,?,?)').run(digest(ticket), id, m);
          else assert(db.prepare('SELECT 1 FROM participants WHERE ticket=? AND room=? AND member=?')
            .get(digest(ticket), id, m), '该工单已经转交，请使用新组长身份');
          return [m, ticket];
        }),
      );
      const current: Room = prior
        ? JSON.parse(String(db.prepare('SELECT state FROM rooms WHERE id=?').get(id)!.state))
        : room;
      assert(!current.transfer, '工单正在交接');
      const claimed = !blocked(current) && a.estimate !== undefined && current.entries.find(e => e.topic === 'work.lead' && e.state === 'running');
      return {
        room: id,
        tickets,
        ...(claimed && claimed.until! > Date.now() ? { claim: { state: 'claimed', lease: claimed.lease,
          until: claimed.until, metering: !!claimed.baseline } } : {}),
        quality:qualityBrief(current),
        ...(current.work||current.control?{control:progress(current)}:{}),
        ...(current.work?{plan:current.work.plan,scope:workScope(current.work)}:{}),
        limit: current.limit,
        topics: current.topics.map((t) => t.id),
        ...(native
          ? {
              resumed: !!prior,
              closed: !!current.closed,
              mode: current.swarm ? 'swarm' : current.members.length > 1 ? 'team' : 'solo',
              remaining: balance(current.ledger, current.limit).remaining,
            }
          : {}),
      };
    });
  }
  const actor = db.prepare('SELECT room,member FROM participants WHERE ticket=?').get(digest(a.ticket));
  assert(actor, '协作票据无效');
  const id = String(actor.room),
    me = String(actor.member);
  function send(to: string, ref: string, note: string) {
    const r = db
      .prepare('INSERT OR IGNORE INTO mailbox(room,sender,recipient,ref,note) VALUES(?,?,?,?,?)')
      .run(id, me, to, ref, note);
    if (!r.changes)
      assert(
        db
          .prepare('SELECT note FROM mailbox WHERE room=? AND sender=? AND recipient=? AND ref=?')
          .get(id, me, to, ref)?.note === note,
        '相同编号对应不同消息',
      );
    return { delivered: !!r.changes };
  }
  // One page never points outside itself. Keep every sender, reference and
  // sequence, including distinct messages with the same text. The extra row
  // is a lookahead, never a reason to advance the caller's cursor.
  function inbox(compact:boolean) {
    const limit=a.mailLimit??10;
    type Mail={seq:number;sender:string;ref:string;note:string};
    const page = db.prepare(
      `SELECT seq,sender,ref,note FROM mailbox WHERE room=? AND recipient=? AND seq>?
       AND EXISTS(SELECT 1 FROM participants WHERE room=? AND member=? AND ticket=?) ORDER BY seq LIMIT ?`,
    ).iterate(id,me,a.since??0,id,me,digest(a.ticket),limit+1);
    const seen=new Map<string,number>();
    const messages:(Omit<Mail,'note'> & {note?:string;sameNoteAs?:number})[]=[];
    let more=false,bytes=2; // brackets of JSON.stringify(messages)
    for(const value of page){
      if(messages.length===limit){more=true;break;}
      const row=value as Mail;
      const {seq,sender,ref,note}=row;
      const key=compact && note.length>=96?sender+'\0'+note:undefined;
      const sameNoteAs=key===undefined?undefined:seen.get(key);
      const item=sameNoteAs===undefined?row:{seq,sender,ref,sameNoteAs};
      if(a.mailLimit!==undefined){
        bytes+=Buffer.byteLength(JSON.stringify(item))+(messages.length?1:0);
        if(bytes>24*1024){
          assert(messages.length,'单条消息超过批读限制，请用原分页读取');
          more=true;break;
        }
      }
      if(key!==undefined && sameNoteAs===undefined)seen.set(key,seq);
      messages.push(item);
    }
    return {messages,next:messages.at(-1)?.seq??a.since??0,...(compact?{more}:{})};
  }
  if (a.op === 'inbox') return inbox(!!a.compact);
  const snapshotOnly=a.op==='quality' || (a.op==='dispatch' && a.dryRun===true);
  return store.tx(() => {
    const original = String(db.prepare('SELECT state FROM rooms WHERE id=?').get(id)!.state);
    const room: Room = JSON.parse(original);
    const { ledger, limit, entries, topics, members } = room;
    if (a.op === 'brief' || a.op === 'checkpoint') {
      assert(me===members[0] && (room.project? a.project && realpathSync(a.project)===room.project : a.project===undefined && room.work),'请核对组长身份和工单所属项目');
      if(a.op==='checkpoint')assert(room.project ? a.paths?.length : !a.paths?.length,'有目录时需提供关键文件，无目录时请省略文件');
    }
    // Recheck ownership inside the write transaction, including after a cross-chat transfer.
    assert(db.prepare('SELECT 1 FROM participants WHERE room=? AND member=? AND ticket=?').get(id,me,digest(a.ticket)), '票据已失效');
    if(room.work){
      refresh(db,room.work);
      if(!room.closed&&!room.work.intent){
        const w=room.work;
        w.intent=intent(w.archives?.[0]?.request??w.request);
        // A legacy open approval cannot certify a new contract. Preserve sealed history as-is.
        if(room.swarm)delete room.swarm.accepted;
      }
    }
    expire(room);
    // Snapshot reads must leave all expiry notifications to a committing operation.
    reconcile(room, snapshotOnly ? ()=>{} : send);
    const save = (result: object) => {
      storeDrafts(db,id,room.work);
      const state = JSON.stringify(room);
      if (state !== original) db.prepare('UPDATE rooms SET state=? WHERE id=?').run(state, id);
      const tokens = balance(ledger, limit);
      const cost = spend(store.dir, tokens);
      const assurance=room.work?.intent&&room.closed&&'delivered' in result&&result.delivered===true?
        {assurance:room.members.length>1?'independent_review':'self_review'}:{};
      return { ...result, ...assurance,tokens, ...(cost ? { cost } : {}) };
    };
    if (a.op === 'status' || a.op === 'brief') {
      const checked = checkedEntries(room);
      const quality=qualityBrief(room), valid=quality.delivered;
      const common = { ...(room.work||room.control?{control:progress(room)}:{}), closed: !!room.closed, saved: room.saved, delivered:valid,
        ...(room.delivery ? {verdict:room.delivery==='accepted' && !valid?'stale':room.delivery} : {}) };
      if (a.op === 'brief') {
        // Omit chat text by default. An explicit cursor opts into a bounded, lossless inbox page.
        const page = a.since === undefined ? undefined : db.prepare(
          'SELECT seq,sender,ref,note FROM mailbox WHERE room=? AND recipient=? AND seq>? ORDER BY seq LIMIT 4',
        ).all(id, me, a.since);
        const messages = page?.slice(0, 3);
        return save({
          ...common, checkpoint: room.checkpoint&&handoffReview(room), ...briefSummary(room, checked, quality),
          ...(messages ? { messages, next: messages.at(-1)?.seq ?? a.since, moreMessages: page!.length > 3 } : {}),
        });
      }
      return save({
        ...common, entries: checked, quality,
        ...(room.swarm ? { swarm: view(room, me === 'lead', a.compact) } : {}),
      });
    }
    // A read receipt, never an authorization or an assessment. Build the live
    // projection first, including current control, reviews and visible evidence.
    const conditional = <T extends object>(view:T) => {
      if(a.compact !== true) return view;
      // The quality revision already hashes the entire results object (outputDigest).
      const stamp = a.op==='quality' && 'revision' in view ? {...view,results:undefined} : view;
      const viewKey = digest(['read-v1',id,me,a.op,stamp]);
      if(a.ifView!==viewKey) return {...view,viewKey};
      return {unchanged:true,viewKey,...('revision' in view?{revision:view.revision}:{})};
    };
    // Only omit bodies the caller holds or has just submitted. These two
    // sources are distinct: never replace a new body with an old cached copy.
    const draftView = (live:ReturnType<typeof qualityView>,submitted:string[]) => {
      assert(room.work && live.results,'分稿回读仅适用于通用单');
      const known=new Set<string>(a.knownResults);
      const resultKeys=Object.entries(live.results).map(([name,content])=>({id:name,key:digest(['result-v1',id,me,name,content])}));
      const reusedResults=resultKeys.filter(r=>!submitted.includes(r.id) && known.has(r.key)).map(r=>r.id);
      const omitted=new Set([...submitted,...reusedResults]);
      const results=Object.fromEntries(Object.entries(live.results).filter(([name])=>!omitted.has(name)));
      return {...live,results,resultKeys,reusedResults,submittedIds:submitted,partial:omitted.size>0};
    };
    if(a.op==='board'){
      assert(me===members[0],'仅主导者可查看全单进展');
      const checked=checkedEntries(room);
      const q=room.quality, p=room.work?.plan;
      const check=q&&!room.closed?gate(room,checked):undefined;
      const {revision:_,...assessment}=check??{};
      const w=room.work,s=room.swarm;
      const detail=a.compact===false?{
        shared:w?.shared,intent:w?.intent,scheduling:s?scheduling(room):undefined,feedback:s?.feedback,changes:w?.changes,routes:s?.routes,rejectedModels:s?.rejected,
        events:room.control?.events,phases:w?.phases,decisions:w?.previous,
        members:room.members,transfer:!!room.transfer,checkpoint:room.checkpoint&&handoffReview(room),
        entries:checked.map(({topic,owner,state})=>({topic,owner,state})),
        tasks:s?.tasks.map(({id,goal,kind,worker,after,state,attempts,owner,uses,obsolete,needs,timingGroup})=>({id,goal,kind,worker,after,state,attempts,owner,uses,obsolete,needs,timingGroup})),
        agents:s?.slots.map(({member,state,runs,actual})=>({member,state,runs,actual})),
        metrics:{retries:s?.tasks.reduce((n,t)=>n+Math.max(0,t.attempts-1),0)??0,duplicates:s?.duplicates??0,
          failures:s?.tasks.filter(t=>t.state==='failed'||t.state==='stale').length??0,repairs:w?.repairs?.length??0},
        versions:w?.versions?.map(({id,at,author,hash})=>({id,at,author,hash})),
      }:undefined;
      const quality=qualityBrief(room);
      // Never cache mail inside the board key. A valid board hit can still
      // carry new messages, and a cursor change is not a change of plan.
      const board=conditional(save({detail,...(a.taskStats?{taskStats:taskStats(s)}:{}),strategy:guidance(room,check?.state),control:progress(room),wish:q?.contract.wish,corrections:q?.contract.corrections,
        goal:p?.decision?.goal,unknowns:p?.decision?.unknowns,assumptions:p?.decision?.assumptions,
        ...briefSummary(room,checked,quality),assessment:check?assessment:undefined,delivered:quality.delivered}));
      return a.since===undefined?board:{...board,inbox:inbox(true)};
    }
    if (a.op==='quality') {
      if(!room.quality) return conditional(qualityBrief(room));
      assert(me===members[0] || (!room.swarm && members.includes(me)) || room.swarm?.tasks.some(t=>t.worker===me && t.kind==='verify' && t.state==='running' && t.started),'请使用组长或在验成员票据');
      const live=qualityView(room,me);
      if(a.knownResults!==undefined) return draftView(live,[]);
      return conditional({...live,...(me===members[0]&&a.compact===false?{drafts:loadDrafts(db,id,room.work)}:{})});
    }
    assert(!room.closed, '该协作已结束');
    // Expired transfers remain withdrawable. Never overwrite a pending receipt.
    assert(!room.transfer, '工单已交接，请先由本机组长领取或撤回');
    if(['pause','resume','replan','previewChange'].includes(a.op)){
      assert(me===members[0],'仅主导者可调整执行状态');
      const previous=[...members];
      if(a.project!==undefined){
        assert(!room.project&&room.control?.rethink&&a.change.outputs.some((o:any)=>o.path),'只能在首次新增文件时指定项目目录');
        const project=realpathSync(a.project);assert(lstatSync(project).isDirectory(),'项目目录无效');
        room.project=project;
        for(const e of room.entries.filter(e=>e.topic==='work.lead'))e.revision=fingerprint(project,room.topics.find(t=>t.id===e.topic)!);
      }
      const result=control(room,a);
      if(a.op==='previewChange')return {state:'preview',diff:result.diff,plan:room.work!.plan,delivered:false};
      for(const member of previous)if(!room.members.includes(member)){
        db.prepare('DELETE FROM participants WHERE room=? AND member=?').run(id,member);
      }
      if(blocked(room))for(const m of members.slice(1))send(m,randomUUID(),'停止当前执行，核实在途工作后上报停止结果，不再连领');
      return save(result);
    }
    guard(room,a);
    if(a.op==='share'){
      assert(me===members[0]&&room.work,'仅主导者可更新本单共享依据');
      assert(qualityView(room,me).revision===a.revision,'请先核对本单最新依据和成果版本');
      const result=share(room,a.entry);
      discardObsolete(room);
      return save(result);
    }
    if(a.op==='reflect'){
      assert(me===members[0]&&room.work,'仅主导者可复盘通用任务');
      return save(reflect(room,a.revision,a.reflection));
    }
    if(room.work&&!room.work.plan.permissions.delegate)assert(!['invite','dispatch','propose','next','decide'].includes(a.op)||blocked(room),'缺少委派授权');
    if(['submitResult','reference','dispute','remember','recall','forget','bind'].includes(a.op)){
      assert(room.work,'请使用通用工作单');
      if(a.op==='submitResult'){
        // All items go through the same per-output checks before one save.
        // If any item is invalid, nothing (including draft versions) commits.
        if(a.knownResults!==undefined)assert(me===members[0],'仅主导者可随提交回读分稿');
        const {drafts,receipt}=recordDrafts(room,me,a);
        if(!a.compact || me!==members[0])return save(receipt);
        // Same transaction and version. Never expose lead-only material to contributors.
        const live=qualityView(room,me);
        if(a.knownResults!==undefined)return save({...receipt,quality:draftView(live,drafts.map(d=>d.id))});
        const {revision,items:requirements,goals,missing,unmet,regression,verification}=live;
        return save({...receipt,quality:{revision,items:requirements,goals,missing,unmet,regression,verification}});
      }
      assert(me===members[0],'仅组长可维护资料');
      if(a.op==='dispute'){
        const w=room.work,{left,right,reason,chosen}=a.dispute;
        assert(qualityView(room,me).revision===a.revision,'资料或成果已变化，请重新核实');
        assert(left!==right&&[left,right].every(v=>w.plan.references.includes(v)),'需引用两条不同的已登记资料');
        const clashes=w.disputes??=[];
        const open=clashes.find(d=>!d.chosen&&[d.left,d.right].includes(left)&&[d.left,d.right].includes(right));
        if(chosen){
          assert(open&&[left,right].includes(chosen)&&reason!==open.reason,'请说明取舍理由并选择冲突中的有效资料');
          open.chosen=chosen;open.resolution=reason;
        }else{
          assert(!open,'已有待核对的冲突');clashes.push({left,right,reason,at:Date.now()});
        }
        if(room.swarm){delete room.swarm.accepted;for(const t of room.swarm.tasks)if(t.kind==='verify'&&t.state==='passed')t.state='stale';}
        return save({state:chosen?'resolved':'source_conflict',delivered:false});
      }
      if(a.op==='reference'){
        const refs=[...room.work.plan.references,a.note];
        const request={...room.work.request,references:refs};
        room.work={...room.work,request,plan:design(request)};
        if(room.swarm){delete room.swarm.accepted;for(const t of room.swarm.tasks)if(t.kind==='verify'&&t.state==='passed')t.state='stale';}
        return save({state:'recorded',references:refs.length,delivered:false});
      }
      const outcome=knowledge(db,room.work,a.op,a.knowledge,room);
      if(a.op==='bind'&&room.swarm){delete room.swarm.accepted;for(const t of room.swarm.tasks)if(t.kind==='verify'&&t.state==='passed')t.state='stale';}
      return a.op==='bind'?save(outcome):outcome;
    }
    // Both explicit assessment and the opt-in final review use the same checks.
    const review = () => {
      assert(room.quality,'旧单没有质量档案，不能补签交付');
      assert(!room.swarm?.aborted && !room.swarm?.accepted,'该单已验收或中止');
      const checks=checkedEntries(room);
      for(const f of a.findings)if(f.ok && f.check)assert(checks.some(e=>e.topic===f.check && e.state==='passed'),'检查已失效，请先核对当前版本');
      const receipt=assess(room,me,a.revision,a.findings);
      return {receipt,checks};
    };
    if (a.op==='assess' || a.op==='amend') {
      assert(room.quality,'旧单没有质量档案，不能补签交付');
      if(a.op==='amend') {
        assert(me===members[0],'仅组长可追加用户更正');
        appendCorrection(room,a.correction);
        if(room.work){
          hold(room,'amend',a.correction);
          for(const m of members.slice(1))send(m,randomUUID(),'用户更正，停止旧任务并核实在途工作');
        }
        return save({state:'amended',quality:qualityBrief(room),...(room.work?{control:progress(room)}:{})});
      }
      const {receipt,checks}=review();
      if(a.compact && me===members[0]){
        const assessment=gate(room,checks);
        return save({...receipt,assessment,strategy:guidance(room,assessment.state)});
      }
      if(room.work?.repairs?.at(-1)?.candidate===a.revision)gate(room,checkedEntries(room));
      return save(receipt);
    }
    if ((room.quality || room.swarm) && room.checkpoint && (a.op === 'accept' || (a.op === 'close' && !room.swarm?.aborted)))
      assert(!checkpointState(room)?.recheck, '交接文件已变化，请核对并更新交接摘要后再验收');
    if (a.op === 'checkpoint') {
      assert(me === 'lead' && topics.some(t => t.kind === 'work' && t.id === 'work.lead'), '仅原生单组长可交接');
      assert(!a.note.includes(a.ticket) && !/\b[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}\b/i.test(a.note), '交接摘要不得附带票据或租约');
      assert(!room.swarm || (a.paths??[]).every((f: string) => room.swarm!.files.includes(f)), '交接文件超出分工范围');
      room.checkpoint = { at: Date.now(), note: a.note, versions: Object.fromEntries((a.paths??[]).map((f: string) =>
        [f, checkpointVersion(room.project, f)])) };
      stampCheckpoint(room);
      return save({ state: 'saved', count: a.paths?.length??0 });
    }
    if (a.op === 'lookup') {
      assert(!room.swarm || a.topics.every((t: Topic) => t.files.every(f => room.swarm!.files.includes(f))), '知识文件超出分工范围');
      assert(room.project && me === members[0], '仅组长可按需查阅项目知识');
      const hits = a.topics.flatMap((t: Topic) => {
        const [hit] = sharedKnowledge(store, room.project, [t]);
        return hit ? [{ id: t.id, note: hit.note }] : [];
      });
      return { hits };
    }
    // A finish may also be a check or a single-lead lease. Never let it
    // publish drafts against a different, simultaneously running assignment.
    const completedChecks=a.op==='finish'?settleChecks(room,a,me,send):undefined;
    let submission:ReturnType<typeof recordDrafts>['receipt']|undefined;
    if(finishingDrafts(a)){
      assert(room.work && room.swarm && me!==members[0],'随完成交稿仅适用于蜂群创作成员');
      checkSwarm(room);
      const task=room.swarm.tasks.find(t=>t.lease===a.lease && t.worker===me);
      const slot=room.swarm.slots.find(w=>w.member===me);
      assert(task?.kind==='change' && task.state==='running' && task.started && !task.obsolete &&
        task.until!>Date.now() && slot?.state==='open' && !slot.pending,'仅限已确认、已领取且有效的本人创作租约');
      submission=recordDrafts(room,me,a).receipt;
      store.log(id,'swarm.submitResult',{member:me,task:task.id,state:submission.state});
    }
    if (a.closeAfter) {
      assert(!room.swarm && members.length === 1 && me === 'lead' &&
        entries.filter(e => e.state === 'running').length === 1 &&
        entries.some(e => e.topic === 'work.lead' && e.lease === a.lease && e.state === 'running'),
        '仅可随单人组长任务完成结单，不能存在其他在途工作');
    }
    if (
      Object.hasOwn(swarmFields, a.op) ||
      (['renew', 'finish'].includes(a.op) && room.swarm?.tasks.some((t) => t.lease === a.lease))
    ) {
      assert(room.swarm, '该协作单未启用蜂群');
      if(a.op==='accept' && me==='lead' && !room.swarm.aborted && !room.swarm.accepted){
        const assessment=gate(room,checkedEntries(room));
        if(assessment.state!=='verified')return save({state:'blocked',quality:assessment,delivered:false});
      }
      const result = swarmOperation(room, a, me, snapshotOnly ? ()=>{} : send, store, id, directory);
      if(completedChecks){
        assert(result.state==='passed','原任务已失效，未结算检查');
        result.completedChecks=completedChecks;result.delivered=false;
      }
      if(submission){
        assert(result.state==='passed','任务依据已变化，未保存本批成果');
        result.submission=submission;
        result.delivered=false;
      }
      if (snapshotOnly) return result; // Discard the in-memory dispatch simulation before logs or persistence.
      if ((a.op==='next' || a.op==='dispatch' || a.op==='ack') && a.since!==undefined) {
        result.inbox=inbox(true);
        if (a.op==='ack' && result.inbox.messages.length) delete result.wait;
      }
      if (a.op==='next' && a.checkTopics && result.task) result.checks=readChecks(room,result.task,a.checkTopics);
      if(a.op==='next' && a.collect && result.task)collectChecks(room,a,result,me,sample,db);
      else if(a.op==='next' && a.adaptive && result.task)adaptiveChecks(room,a,result,me,sample,db);
      if (a.op==='next' && (a.knownNotes || a.autoNotes) && result.task)
        referenceNotes(room,id,me,result,a.knownNotes??a.autoNotes);
      const log = (op: string, item: any, request: any) => store.log(id, 'swarm.' + op, {
        member: me,
        state: item.state,
        task: item.taskId ?? request.taskId,
        tool: item.tool,
        confirmed: item.confirmed,
        actionId: item.actionId ?? request.actionId,
        cause: op === 'ack' && !request.ok ? request.note : undefined,
      });
      if (result.receipts) {
        result.receipts.forEach((r: any, i: number) => log('ack', r, a.acks[i]));
      }
      if (result.actions) {
        for (const item of result.proposals ?? []) log('propose', item, a);
        for (const item of result.actions) log('dispatch', item, a);
        if (!result.actions.length) log('dispatch', result.stop, a);
      } else if (!result.receipts) log(a.op, result, a);
      return save(result);
    }
    if (room.swarm) {
      if (a.op === 'close') {
        assert(me === 'lead', '仅组长可结单');
        checkSwarm(room);
        const verdict = canClose(room);
        if(verdict==='accepted'){
          const verified=gate(room,checkedEntries(room));
          assert(verified.state==='verified','验收已失效，请按当前目标和文件重新核对');
          room.quality!.signed=verified.revision;
        }
        room.closed = true;
        room.delivery=verdict;
        return save({ closed: true, verdict, delivered:verdict==='accepted' });
      }
      if (['invite', 'claim'].includes(a.op))
        assert(!room.swarm.aborted && !room.swarm.accepted, '本单已停止派单');
      if (a.op === 'claim' && me !== 'lead')
        assert(
          room.swarm.tasks.some((t) => t.state === 'running' && t.started && t.worker === me),
          '请先认领分配的蜂群任务',
        );
    }
    if (a.op === 'invite') {
      assert(me === members[0] && topics.some((t) => t.kind === 'work'), '仅原生协作单组长可追加成员');
      assert(!members.includes(a.member) && !room.work?.retired?.includes(a.member) && members.length < 40, '成员已存在或人数超限');
      if (!balance(ledger, limit).remaining) return save({ state: 'budget_exhausted' });
      const ticket = randomUUID(),
        topic = workTopic(a.member);
      db.prepare('INSERT INTO participants VALUES(?,?,?)').run(digest(ticket), id, a.member);
      room.members.push(a.member);
      if (!room.swarm) room.topics.push(topic);
      return save(room.swarm ? { ticket, member: a.member } : { ticket, topic: topic.id });
    }
    if (a.op === 'close') {
      assert(
        members[0] === me && !entries.some((e) => e.state === 'running'),
        '仅组长可在所有认领结束后关闭',
      );
      if(room.quality) {
        const assessment=gate(room,checkedEntries(room));
        if(assessment.state!=='verified')return save({...assessment,closed:false,delivered:false});
        room.quality.signed=assessment.revision;
        const leadWork=topics.find(t=>t.id==='work.'+members[0]);
        if(leadWork && !entries.some(e=>e.topic===leadWork.id && ['passed','recorded'].includes(e.state)))
          return save({state:'needs_rework',closed:false,delivered:false,reason:'请先完成组长认领'});
      }
      room.closed = true;
      room.delivery=room.quality?'accepted':'unverified';
      return save({ closed: true,verdict:room.delivery,delivered:!!room.quality });
    }
    if (a.op === 'send') {
      if (a.members) {
        assert(a.members.every((to:string)=>members.includes(to) && to!==me),'接收者无效');
        const receipts=a.members.map((to:string)=>({to,...send(to,'msg:'+a.messageId,a.note)}));
        return save({receipts});
      }
      assert(members.includes(a.to) && a.to !== me, '接收者无效');
      return save(send(a.to, 'msg:' + a.messageId, a.note));
    }
    if (a.op === 'claim') {
      const estimate=tokenLimit(a.estimate,25_000);
      if(a.checkTopics!==undefined){
        // Validate the complete scope before reading the first input. A caller
        // must not turn a batch into a cross-assignment lookup or a work claim.
        const task=room.swarm && me!=='lead'?room.swarm.tasks.find(t=>t.state==='running' && t.worker===me && t.started):undefined;
        const checks:Topic[]=a.checkTopics.map((id:string)=>{
          const topic=topics.find(t=>t.id===id && t.kind==='check');
          assert(topic && (!task || (!task.obsolete && topic.files.every(f=>task.files.includes(f)))),
            '仅可批量认领已登记且在本人分工范围内的公共检查');
          return topic;
        });
        // A repeat after a lost reply may rediscover the owner's lease, but
        // must not silently allocate the next pending check to that member.
        const reserved=room.entries.some(e=>e.owner===me && e.state==='running' &&
          topics.some(t=>t.id===e.topic && t.kind==='check'));
        const batch={pass:new Map() as CheckPass,reserved};
        const items=checks.map(t=>({topic:t.id,...claimTopic(room,t,me,estimate,sample,db,batch)}));
        return save({state:'batch',items});
      }
      const t=topics.find(t=>t.id===a.topic);
      assert(t,'协作主题不存在');
      return save(claimTopic(room,t,me,estimate,sample,db));
    }
    const entry = entries.find((e) => e.state === 'running' && e.lease === a.lease && e.owner === me);
    assert(entry, '认领已失效或不属于该成员');
    if (a.op === 'renew') {
      entry.until = Date.now() + leaseMs;
      return save({ state: 'running', until: entry.until });
    }
    const t = topics.find((t) => t.id === entry.topic)!;
    if (a.ok && entry.topic === 'work.lead' && room.checkpoint) {
      assert(!checkpointState(room)?.recheck, '交接文件已变化，请核对并更新交接摘要后再完成');
    }
    if(a.op==='finish' && a.findings!==undefined){
      // closeAfter was already limited to one live, single-lead assignment.
      // Inconclusive evidence is recorded, not settled. Preserve the reservation
      // for rework and do not step past any failure, review or repair gate.
      const {receipt,checks}=review();
      const assessment=gate(room,checks);
      if(assessment.state!=='verified' || receipt.state!=='recorded'){
        return save({...receipt,state:assessment.state==='verified'?receipt.state:assessment.state,
          assessment,strategy:guidance(room,assessment.state),closed:false,settled:false,delivered:false});
      }
      assert(assessment.revision===a.revision && entry.until!>Date.now(),'版本或认领已失效，请核对原单');
      if(room.checkpoint) assert(!checkpointState(room)?.recheck,'交接文件已变化，请核对并更新交接摘要后再完成');
    }
    const measured = entry.baseline ? delta(entry.baseline, sample) : normalize(a.usage);
    settle(ledger, a.lease, measured);
    delete entry.baseline;
    delete entry.lease;
    delete entry.until;
    let current = false;
    try {
      current = entry.revision === fingerprint(room.project, t);
    } catch {
      /* Missing or replaced inputs invalidate this result. */
    }
    if (!current) {
      entry.state = 'stale';
      return save({ state: 'stale' });
    }
    entry.state = a.ok ? 'passed' : 'failed';
    entry.note = a.note;
    if (a.ok && t.kind === 'knowledge')
      db.prepare('INSERT OR REPLACE INTO knowledge VALUES(?,?,?)').run(entry.revision, Date.now(), a.note);
    for (const member of t.notify)
      if (member !== me)
        send(member, 'result:' + a.lease, `${t.id} ${entry.state} ${entry.revision.slice(0, 12)} ${a.note}`);
    if(a.closeAfter){
      if(room.quality && a.ok){
        const assessment=gate(room,checkedEntries(room));
        if(a.findings!==undefined)assert(assessment.state==='verified' && assessment.revision===a.revision,
          '验收至结单期间状态变化，请核对原单后重新实测');
        if(assessment.state!=='verified'){
          entry.state='recorded';
          return save({...assessment,closed:false,delivered:false,metered:!!measured});
        }
        room.quality.signed=assessment.revision;
      }
      room.closed=true;
      room.delivery=!a.ok?'aborted':room.quality?'accepted':'unverified';
      if(!room.quality && a.ok)entry.state='recorded';
      return save({state:entry.state,closed:true,verdict:room.delivery,delivered:room.delivery==='accepted',metered:!!measured});
    }
    return save({ state: entry.state, metered: !!measured,delivered:false });
  },snapshotOnly?'read':'write');
}
