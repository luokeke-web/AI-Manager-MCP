import { lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { assert, data, digest } from './spec.ts';
import { balance, count, jobLimit, type Ledger, type Usage } from './budget.ts';
import { localPerformance } from './performance.ts';
import { localDirectory } from './quick-resume.ts';
import { cost } from './spend.ts';

const ratio = (u: Usage) => u.input ? Math.round(u.cached * 10000 / u.input) / 100 : null;
const valid = (u: Usage) => count(u?.input) && count(u.cached) && u.cached <= u.input && count(u.output) && count(u.input + u.output);
const round = (n: number) => Number(n.toFixed(8));
const receipt = (u: Usage) => ({ ...u, measured: 1, unknown: 0, reserved: 0 });
type Profile = { rates?: any; source?: string; freshInput?: number; resume?: Usage; error?: string };
type Forecast = { remainingRequests?: number; ready?: boolean };

// A reference price is local to these reports. It never changes billing or the work ledger.
function profile(dir: string): Profile {
  function read(file: string) {
    const path = join(dir, file);
    const st = lstatSync(path, {throwIfNoEntry:false});
    if (!st) return;
    assert(st.isFile() && st.nlink === 1 && st.size <= 2048, '配置无效');
    const parsed = JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, ''));
    assert(parsed && typeof parsed === 'object' && !Array.isArray(parsed), '配置无效');
    return parsed;
  }
  try {
    const configured = read('rates.json');
    const p = read('report-profile.json');
    const rates = configured ?? p?.rates;
    if (rates === undefined) return {};
    cost(receipt({input:0,cached:0,output:0}), rates);
    const result: Profile = { rates, source: configured ? 'rates.json' : 'report-profile.json' };
    if (p && valid(p.resume) && p.resume.input > 0 && count(p.freshInput) && p.freshInput > 0)
      Object.assign(result, { freshInput:p.freshInput, resume:p.resume });
    return result;
  } catch { return {error:'费率或参考配置无效'}; }
}
function price(p: Profile, u: Parameters<typeof cost>[0]) {
  if (!p.rates) return {estimate:null, reason:p.error ?? '未配置费率'};
  return { estimate: {source:p.source, ...cost(u, p.rates)} };
}

// Compare equal amounts of future work at a constant context size. Include a preparation
// call and the complete, separately sampled resume turn. No conversation is started here.
export function forecast(rows: Usage[], p: Profile, options: Forecast) {
  const {rates, freshInput, resume} = p;
  if (!rates || !freshInput || !resume) return {action:'unavailable', reason:'缺少费率或续办基线'};
  if (rows.length < 2 || rows.some(u => !valid(u) || !u.input))
    return {action:'unavailable', reason:'需至少两笔有效请求'};
  const sum = rows.reduce((v,u) => ({input:v.input+u.input, cached:v.cached+u.cached, output:v.output+u.output}),
    {input:0,cached:0,output:0});
  const lastInput = rows.at(-1)!.input;
  const unit = (n: number) => cost(receipt({input:n,cached:Math.floor(n * (sum.cached/sum.input)),
    output:Math.ceil(sum.output/rows.length)}),rates).calculated!;
  const current = unit(lastInput), fresh = unit(freshInput);
  const transfer = current + cost(receipt(resume), rates).calculated!;
  const delta = current - fresh;
  const breakEven = delta > 0 ? Math.floor(transfer / delta) + 1 : null;
  const n = options.remainingRequests;
  const summary = {currency:rates.currency, samples:rows.length, lastInput, freshInput,
    recentCachePercent:ratio(sum), overhead:round(transfer), breakEvenRequests:breakEven};
  if (n === undefined) return {...summary, action: breakEven ? 'estimate_remaining' : 'stay'};
  const keep = round(n*current), change = round(transfer + n*fresh), saving = round(keep-change);
  return {...summary, remainingRequests:n, keep, change, saving,
    action:saving <= 0 ? 'stay' : options.ready ? 'suggest_handoff' : 'wait_for_checkpoint'};
}

export function turnReport(result: ReturnType<typeof localPerformance>, recent: Usage[], p: Profile, options: Forecast) {
  if (!('turn' in result) || !result.turn) return result;
  const {details,omitted,...summary} = result.turn;
  const first = details[0];
  return {scope:'completed-turn', ...summary, first:{...first,cachePercent:ratio(first)},
    ...price(p,receipt(summary)), forecast:forecast(recent,p,options)};
}

export function readManager<T>(dir: string, fn: (db: DatabaseSync) => T): T {
  const path = join(dir, 'manager.sqlite');
  assert(lstatSync(path,{throwIfNoEntry:false})?.isFile(),'没有可读的本机工单库');
  const db = new DatabaseSync(path,{readOnly:true});
  try { db.exec('BEGIN'); return fn(db); } finally { db.close(); }
}
function totals(p: Profile, raw: unknown, limit: number) {
  if (typeof raw !== 'string') return {tokens:null, estimate:null, reason:'缺少计量记录'};
  const ledger: Ledger = JSON.parse(raw);
  assert(valid(ledger) && count(ledger.measured) && count(ledger.unknown) && count(ledger.estimated) &&
    Object.values(ledger.pending).every(count) && count(limit), '用量记录无效');
  const b = balance(ledger,limit);
  return {tokens:{...b,cachePercent:ledger.measured ? ratio(b) : null}, ...price(p,b)};
}
// Older jobs have receipts but no budget ledger. Never combine the two streams.
function eventTotals(db: DatabaseSync, id: string, calls: unknown, p: Profile) {
  const incomplete = {tokens:null, estimate:null, reason:'历史回执缺失或冲突'};
  if (!count(calls) || !calls || calls > 10000) return incomplete;
  const rows = db.prepare(`SELECT json_extract(detail,'$.instance') AS instance,
    json_extract(detail,'$.usage.input_tokens') AS input, json_extract(detail,'$.usage.output_tokens') AS output,
    coalesce(json_extract(detail,'$.usage.cached_input_tokens'),
      json_extract(detail,'$.usage.input_tokens_details.cached_tokens')) AS cached
    FROM events WHERE id=? AND kind='agent_finished' LIMIT 10001`).all(id);
  const seen = new Map<string,Usage>();
  const sum = {input:0, cached:0, output:0};
  if (rows.length > 10000) return incomplete;
  for (const row of rows) {
    const u = {input:row.input,cached:row.cached,output:row.output} as Usage;
    if (typeof row.instance !== 'string' || !row.instance || !valid(u)) return incomplete;
    const prev = seen.get(row.instance);
    if (prev) {
      if (prev.input!==u.input || prev.cached!==u.cached || prev.output!==u.output) return incomplete;
      continue;
    }
    seen.set(row.instance,u);
    sum.input+=u.input; sum.output+=u.output; sum.cached+=u.cached;
  }
  if (seen.size !== calls || !valid(sum)) return incomplete;
  return {source:'agent_finished', tokens:{...sum,uncached:sum.input-sum.cached,actual:sum.input+sum.output,
    measured:seen.size,cachePercent:ratio(sum)},...price(p,receipt(sum))};
}
function jobReport(db: DatabaseSync, id: string, p: Profile) {
  const row = db.prepare(`SELECT status,updated-created AS elapsed, json_extract(state,'$.ledger') AS ledger,
    json_extract(spec,'$.maxTokens') AS cap, json_extract(state,'$.calls') AS calls,
    json_extract(state,'$.round') AS round FROM jobs WHERE id=?`).get(id);
  assert(row,'任务不存在');
  // Only numerical fields are read. Never send job descriptions, raw errors or prompts.
  const stats = db.prepare(`SELECT count(*) FILTER (WHERE kind IN ('retry','reroute','lease_recovered','check_retry')) AS retries,
    count(*) FILTER (WHERE kind='rework') AS rework,
    count(*) FILTER (WHERE kind='check_retry') AS checkRetries,
    count(*) FILTER (WHERE kind='rework' AND json_extract(detail,'$.repeated')=1) AS repeated,
    sum(CASE WHEN kind='verified' THEN json_extract(detail,'$.resumed') END) AS resumed,
    sum(CASE WHEN kind='verified' THEN json_array_length(detail,'$.results') END) AS checked,
    sum(CASE WHEN kind='verified' THEN json_extract(detail,'$.executed') END) AS executed,
    sum(CASE WHEN kind='check_progress' THEN json_extract(detail,'$.executed')
      WHEN kind='verified' THEN json_extract(detail,'$.executed')-coalesce(json_extract(detail,'$.checkpointed'),0)
      END) AS recordedExecutions,
    sum(CASE WHEN kind='verified' THEN json_extract(detail,'$.reused') END) AS reused
    FROM events WHERE id=?`).get(id);
  const roles = db.prepare(`SELECT json_extract(detail,'$.kind') AS role, count(*) AS calls
    FROM events WHERE id=? AND kind='dispatch' AND json_extract(detail,'$.kind') IN ('lead','owner','developer','review')
    GROUP BY role ORDER BY role`).all(id);
  return {scope:'background-job', recordedStatus:row.status, elapsedToLastUpdateMs:row.elapsed,
    round:row.round, calls:row.calls, roles, ...stats, ...(row.ledger == null ? eventTotals(db,id,row.calls,p) : totals(p,row.ledger,Number(row.cap ?? jobLimit)))};
}
function nativeReport(db: DatabaseSync, ticket: string, project: string, p: Profile) {
  const row = db.prepare(`SELECT json_extract(state,'$.ledger') AS ledger, json_extract(state,'$.limit') AS cap,
    json_extract(state,'$.closed') AS closed, json_extract(state,'$.saved') AS saved,
    json_extract(state,'$.delivery') AS recordedVerdict,
    json_array_length(state,'$.quality.contract.criteria') AS targets,
    json_array_length(state,'$.quality.contract.corrections') AS corrections,
    json_array_length(state,'$.quality.contract.baseline') AS baseline,
    json_array_length(state,'$.quality.history') AS reviews,
    (SELECT count(*) FROM json_each(r.state,'$.quality.history') h WHERE EXISTS
      (SELECT 1 FROM json_each(h.value,'$.findings') f WHERE json_extract(f.value,'$.ok')=0)) AS rejectedReviews
    FROM rooms r JOIN participants a ON r.id=a.room WHERE a.ticket=? AND a.member='lead'
    AND json_extract(state,'$.project')=?`).get(digest(ticket),project===''?'':localDirectory(project));
  assert(row,'请核对组长票据与项目');
  const quality={recordedVerdict:row.recordedVerdict??'unverified',targets:row.targets,corrections:row.corrections,
    baseline:row.baseline,reviews:row.reviews,rejectedReviews:row.rejectedReviews};
  return {scope:'native-claims', quality, closed:!!row.closed, savedChecks:row.saved, requests:null,
    ...totals(p,row.ledger,Number(row.cap))};
}
const uuid = (x: unknown): x is string => typeof x==='string' && /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(x);
export function report(req: any, dir=data) {
  assert(req && typeof req==='object' && !Array.isArray(req),'需要报告参数对象');
  const p = profile(dir);
  if ('jobId' in req) {
    assert(uuid(req.jobId) && Object.keys(req).length===1,'只传后台工单 jobId');
    return readManager(dir,db=>jobReport(db,req.jobId,p));
  }
  if ('ticket' in req) {
    assert(uuid(req.ticket) && (req.project===undefined?Object.keys(req).length===1:typeof req.project==='string' && !!req.project && Object.keys(req).length===2),'只传组长票据及适用的项目');
    return readManager(dir,db=>nativeReport(db,req.ticket,req.project??'',p));
  }
  assert(Object.keys(req).every(k=>['remainingRequests','ready'].includes(k)) &&
    (req.remainingRequests===undefined || (count(req.remainingRequests) && req.remainingRequests<=1000)) &&
    (req.ready===undefined || typeof req.ready==='boolean'), '仅支持预计剩余请求数 0 至 1000 和阶段是否就绪');
  let recent: Usage[] = [];
  const result = localPerformance('turn', rows => {recent=rows});
  return turnReport(result,recent,p,req);
}
