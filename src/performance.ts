import { DatabaseSync } from 'node:sqlite';
import { lstatSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { count, normalize, type Usage } from './budget.ts';
import { inside } from './spec.ts';
import { rolloutTail } from './local-meter.ts';
import { ToolTimeline, quantiles } from './timing.ts';
import { FlowMeter } from './flow.ts';

// Output is numeric only. Ignore partial, foreign, aborted or active turns. Do not sum
// both token_count and token_usage_record for the same provider request.
type Step = { at: number; kind: 'start' | 'http' };
export function stepToHeaders(events: Step[], expected: number) {
  let start: number | undefined;
  const elapsed: number[] = [];
  if (!expected) return null;
  for (const { at, kind } of events) {
    if (kind === 'start') {
      if (start !== undefined) return null;
      start = at;
    } else {
      if (start === undefined || at < start) return null;
      elapsed.push(Math.round(at - start));
      start = undefined;
    }
  }
  return start === undefined && elapsed.length === expected ? elapsed : null;
}

// Optional local correlation. No URLs, headers, prompts, credentials, or log bodies are selected.
function httpSteps(home: string, id: string, start: number, end: number): Step[] {
  const path = join(home, 'logs_2.sqlite');
  if (!lstatSync(path, { throwIfNoEntry: false })?.isFile() || !inside(realpathSync(home), realpathSync(path))) return [];
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const rows = db.prepare(`SELECT ts,ts_nanos,target FROM logs
      WHERE thread_id=? AND ts BETWEEN ? AND ? AND target IN ('codex_skills_extension::step_state','codex_http_client::client')
      ORDER BY ts,ts_nanos,id LIMIT 1025`).all(id, Math.floor(start / 1000), Math.floor(end / 1000));
    if (rows.length > 1024) return [];
    return rows.map((row) => ({
      at: Number(row.ts) * 1000 + Number(row.ts_nanos) / 1e6,
      kind: row.target === 'codex_http_client::client' ? 'http' as const : 'start' as const,
    })).filter((row) => row.at >= start && row.at <= end + 1);
  } finally { db.close(); }
}

function completedTurns(lines: string[], thread: string, home?: string, stages = false) {
  const completed: { from: number; to: number; report: { requests: number | null; [key: string]: unknown } }[] = [];
  let turn: string | undefined;
  let calls = 0, input = 0, output = 0, cached = 0, tools = 0, managerCalls = 0, compacted = 0;
  let started = 0, firstMessage: number | undefined;
  const seen = new Set<string>();
  let timeline = new ToolTimeline();
  for (const line of lines) {
    if (!/task_started|task_complete|turn_aborted|token_usage_record|function_call|response_item|compacted/.test(line)) continue;
    let event;
    try { event = JSON.parse(line); } catch { continue; }
    const p = event?.payload;
    const at = Date.parse(event?.timestamp);
    if (!p || !Number.isFinite(at) || (p.thread_id && p.thread_id !== thread)) continue;
    if (event.type === 'event_msg' && p.type === 'task_started') {
      turn = typeof p.turn_id === 'string' ? p.turn_id : undefined;
      started = at;
      firstMessage = undefined;
      calls = input = output = cached = tools = managerCalls = compacted = 0;
      seen.clear(); timeline = new ToolTimeline();
      continue;
    }
    if (!turn || at < started || (p.turn_id && p.turn_id !== turn)) continue;
    if (event.type === 'compacted') compacted++;
    if (event.type === 'event_msg' && p.type === 'turn_aborted') turn = undefined;
    if (event.type === 'token_usage_record' && p.thread_id === thread && p.turn_id === turn) {
      const u = normalize(p.usage);
      if (!u || !p.response_id || seen.has(p.response_id)) continue;
      seen.add(p.response_id);
      calls++; input += u.input; cached += u.cached; output += u.output;
    }
    if (event.type === 'response_item') {
      if (p.type === 'message' && p.role === 'assistant') firstMessage ??= at - started;
      if (p.type === 'function_call' || p.type === 'custom_tool_call') {
        timeline.event(at, p.call_id, true);
        tools++;
        if (/^(mcp__ai_manager__)?manager_/.test(p.name)) managerCalls++;
      }
      if (p.type === 'function_call_output' || p.type === 'custom_tool_call_output')
        timeline.event(at, p.call_id, false);
    }
    if (event.type === 'event_msg' && p.type === 'task_complete' && p.turn_id === turn) {
      const ttft = p.time_to_first_token_ms;
      const segments = timeline.segments(started,at);
      completed.push({ from: started, to: at, report: {
        durationMs: Number.isSafeInteger(p.duration_ms) && p.duration_ms >= 0 ? p.duration_ms : at - started,
        firstTokenMs: Number.isSafeInteger(ttft) && ttft >= 0 ? ttft : null,
        firstMessageCompleteMs: firstMessage ?? null,
        requests: calls || null, input: calls ? input : null, cached: calls ? cached : null,
        uncached: calls ? input - cached : null, output: calls ? output : null,
        cachePercent: input ? Math.round(10000 * cached / input) / 100 : null,
        tools, managerCalls, toolWindowMs: segments.toolWindowMs, compacted,
        ...(stages ? segments : {}),
      } });
      turn = undefined;
    }
  }
  return completed.slice(stages ? -100 : -3).map(({ from, to, report }) => {
    let stepToHeadersMs = null;
    if (home && report.requests) {
      try { stepToHeadersMs = stepToHeaders(httpSteps(home, thread, from, to), report.requests); }
      catch { /* Partial logs, schema changes and read locks must not become false zeroes. */ }
    }
    return { ...report, stepToHeadersMs };
  });
}
export function performanceSummary(lines: string[], thread: string, home?: string) {
  return completedTurns(lines,thread,home);
}
export function stageSummary(lines: string[], thread: string, home?: string) {
  const rows = completedTurns(lines,thread,home,true);
  const keys = ['durationMs','wallMs','firstTokenMs','firstMessageCompleteMs','beforeToolsMs','toolWindowMs',
    'betweenToolsMs','afterToolsMs','nonToolMs','requests','tools','toolRounds','managerCalls'];
  const metrics = Object.fromEntries(keys.map(k=>[k,quantiles(rows.map((r: Record<string, unknown>)=>r[k] as number | null))]));
  return { turns: rows.length, method: 'nearest_rank', metrics,
    stepToHeadersMs: quantiles(rows.flatMap(r=>r.stepToHeadersMs ?? [])),
    incompleteTools: rows.filter((r: Record<string, unknown>)=>r.toolWindowMs === null).length,
    last: rows.at(-1) ?? null };
}
// A relay screenshot may cover only a window of an unfinished turn. Only use unique,
// per-response records here. Never infer costs from local counts or expose identifiers.
export function recentUsage(lines: string[], thread: string, limit: number) {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw Error('请指定 1 到 100 条请求');
  const seen = new Set<string>();
  const turns = new Set<string>();
  let input = 0, output = 0, cached = 0;
  let firstInput: number | undefined, lastInput: number | undefined;
  let from: number | undefined, to: number | undefined;
  for (let i = lines.length - 1; i >= 0 && seen.size < limit; i--) {
    if (!lines[i].includes('token_usage_record')) continue;
    let event;
    try { event = JSON.parse(lines[i]); } catch { continue; }
    const p = event?.payload;
    const at = Date.parse(event?.timestamp);
    if (event?.type !== 'token_usage_record' || p?.thread_id !== thread || !p.turn_id || !p.response_id ||
        !Number.isFinite(at) || seen.has(p.response_id)) continue;
    const u = normalize(p.usage);
    if (!u) continue;
    seen.add(p.response_id);
    turns.add(p.turn_id);
    firstInput = u.input;
    lastInput ??= u.input;
    from = at;
    to ??= at;
    input += u.input;
    output += u.output;
    cached += u.cached;
  }
  if (!seen.size) return null;
  return { requests: seen.size, turns: turns.size, from, to, firstInput, lastInput, input, output, cached,
    uncached: input - cached, meanUncached: Math.round((input - cached) / seen.size),
    cachePercent: input ? Math.round(10000 * cached / input) / 100 : null };
}
// A work lease may start after this turn. Only rollout events define the interval.
const detailLimit = 20;
const missingTurn = (reason: 'incomplete' | 'missing' | 'conflict' | 'unavailable') => ({ turn: null, reason });
const equalUsage = (a: Usage, b: Usage) => a.input === b.input && a.cached === b.cached && a.output === b.output;

function checkedUsage(raw: any) {
  const u = normalize(raw);
  if (!u || !count(raw.cached_input_tokens ?? raw.input_tokens_details?.cached_tokens) ||
      (raw.total_tokens !== undefined && raw.total_tokens !== u.input + u.output) ||
      (raw.input_tokens_details?.cached_tokens !== undefined && raw.input_tokens_details.cached_tokens !== u.cached)) return;
  return u;
}

function fields({ input, cached, output }: Usage) {
  return { input, cached, uncached: input - cached, output, total: input + output };
}

type Turn = {
  id: string; start: number; latest: number; receipts: Map<string, Usage>; snapshots: Usage[];
  issue?: 'missing' | 'conflict' | 'incomplete'; unanchored?: boolean;
};

function summarizeTurn(t: Turn, durationMs: number) {
  if (t.issue) return missingTurn(t.issue);
  const direct = t.receipts.size > 0;
  const rows = direct ? [...t.receipts.values()] : t.snapshots;
  if (!rows.length || (!direct && t.unanchored)) return missingTurn('missing');
  // Two streams describe the same requests. Never splice partial streams together.
  if (direct && t.snapshots.length && (t.snapshots.length !== rows.length ||
      !t.snapshots.every((u, i) => equalUsage(u, rows[i])))) return missingTurn('conflict');
  const sum = { input: 0, cached: 0, output: 0 };
  for (const u of rows) {
    sum.input += u.input; sum.cached += u.cached; sum.output += u.output;
  }
  if (!count(sum.input + sum.output)) return missingTurn('conflict');
  return { turn: {
    source: direct ? 'token_usage_record' : 'token_count', durationMs, requests: rows.length, ...fields(sum),
    cachePercent: sum.input ? Math.round(10000 * sum.cached / sum.input) / 100 : null,
    details: rows.slice(0, detailLimit).map(fields), omitted: Math.max(0, rows.length - detailLimit),
  } };
}

export function turnUsage(lines: string[], thread: string, fromStart = true, capture?: (recent: Usage[]) => void, flow?: FlowMeter,
  completed?:(id:string|undefined,r:ReturnType<typeof summarizeTurn>,span?:{from:number;to:number;firstTokenMs:number|null})=>void) {
  let result: ReturnType<typeof summarizeTurn> = missingTurn('incomplete');
  let t: Turn | undefined;
  let previous: { total: Usage; last?: Usage } | undefined;
  // A later turn may replay the preceding request before its own first response.
  // Only the initial turn can assume a zero baseline when total equals last.
  let priorTurn = !fromStart;
  for (const line of lines) {
    if (!line.trim()) continue;
    let event;
    try { event = JSON.parse(line); } catch {
      if (t) t.issue = 'incomplete';
      previous = undefined;
      continue;
    }
    const p = event?.payload;
    if (!p) {
      if (t && event?.type === 'token_usage_record') t.issue = 'missing';
      continue;
    }
    if (event.type === 'session_meta' && p.id !== thread) return missingTurn('unavailable');
    if (p.thread_id !== undefined && p.thread_id !== thread) continue;
    const kind = event.type === 'event_msg' ? p.type : undefined;
    const at = typeof event.timestamp === 'string' ? Date.parse(event.timestamp) : NaN;
    if (kind === 'task_started') {
      if (t && t.id === p.turn_id) { t.issue = 'incomplete'; continue; }
      if (t) { priorTurn = true; previous = undefined; }
      flow?.start();
      t = { id: p.turn_id, start: at, latest: at, receipts: new Map(), snapshots: [] };
      continue;
    }
    if (kind === 'task_complete') {
      result = t && typeof t.id === 'string' && t.id.trim() && t.id === p.turn_id && at >= t.latest && count(at - t.start)
        ? summarizeTurn(t, count(p.duration_ms) ? p.duration_ms : at - t.start)
        : missingTurn('incomplete');
      if (flow && result.turn && t) flow.finish(t.start, at, t.receipts.size ? [...t.receipts.values()] : t.snapshots);
      completed?.(t?.id,result,t && result.turn ? {from:t.start,to:at,firstTokenMs:count(p.time_to_first_token_ms)?p.time_to_first_token_ms:null} : undefined);
      // Keep the real tail, even when the public per-request list stops at 20.
      if (capture && result.turn && t) capture((t.receipts.size ? [...t.receipts.values()] : t.snapshots).slice(-5));
      // A receipt-only turn advanced the provider counter without advancing our
      // snapshot. A still older cumulative value is not a valid baseline either.
      if (!t || !result.turn || !t.snapshots.length) previous = undefined;
      priorTurn = true;
      t = undefined;
      continue;
    }
    if (t && p.turn_id !== undefined && p.turn_id !== t.id) continue;
    if (kind === 'turn_aborted') { priorTurn = true; previous = undefined; t = undefined; continue; }
    if (t && flow) flow.trace.event(event.type, p, at);
    if (kind === 'token_count' && p.info != null) {
      // Rate-limit notifications can repeat a snapshot. Count only an advancing
      // cumulative counter whose delta is exactly one last_token_usage.
      const before = previous;
      const total = checkedUsage(p.info.total_token_usage);
      const last = checkedUsage(p.info.last_token_usage);
      previous = total ? { total, last } : undefined;
      if (!t) continue;
      t.latest = Math.max(t.latest, at);
      if (!total || !count(at - t.start)) { t.issue = 'missing'; continue; }
      if (before && equalUsage(before.total, total)) {
        if (before.last && last && !equalUsage(before.last, last)) t.issue = 'conflict';
        continue;
      }
      if (!before && !total.input && !total.output && (!last || equalUsage(total, last))) continue;
      if (!last || !(last.input + last.output)) { t.issue = 'missing'; continue; }
      if (!before && (priorTurn || !equalUsage(total, last))) {
        t.unanchored = true;
        if (total.cached < last.cached || total.input - total.cached < last.input - last.cached ||
            total.output < last.output) t.issue = 'conflict';
      }
      if (before && (total.input - before.total.input !== last.input || total.cached - before.total.cached !== last.cached ||
          total.output - before.total.output !== last.output)) t.issue = 'conflict';
      t.snapshots.push(last);
    }
    if (t && event.type === 'token_usage_record') {
      t.latest = Math.max(t.latest, at);
      const u = checkedUsage(p.usage);
      if (p.thread_id !== thread || p.turn_id !== t.id || typeof p.response_id !== 'string' || !p.response_id.trim() ||
          !count(at - t.start) || !u || !(u.input + u.output)) { t.issue = 'missing'; continue; }
      const old = t.receipts.get(p.response_id);
      if (old && !equalUsage(old, u)) t.issue = 'conflict';
      t.receipts.set(p.response_id, u);
    }
  }
  return result;
}

export function flowSummary(lines: string[], thread: string, fromStart = false) {
  const meter = new FlowMeter();
  const usage = turnUsage(lines, thread, fromStart, undefined, meter);
  if (!usage.turn || !meter.last) return usage;
  const { details, omitted, ...totals } = usage.turn;
  return { turn: { ...totals, ...meter.last } };
}

// Reuse the validated turn and its complete receipt stream, not the first 20
// detail rows. Never attribute an idle interval to a model, host or a worker.
export function focusSummary(lines:string[],thread:string,fromStart=false) {
  let peak=0,peakIndex=0;
  class FocusMeter extends FlowMeter {
    override finish(start:number,end:number,rows:Usage[]){
      super.finish(start,end,rows);peak=0;peakIndex=0;
      rows.forEach(({input,cached},i)=>{if(input-cached>peak){peak=input-cached;peakIndex=i+1;}});
    }
  }
  const meter=new FocusMeter();
  const verified=turnUsage(lines,thread,fromStart,undefined,meter);
  if(!verified.turn || !meter.last)return verified;
  const {details,omitted,...total}=verified.turn;
  const {tools,requestTokens,compactions}=meter.last;
  const percent=(n:number,d:number)=>d?Math.round(10000*n/d)/100:null;
  const opportunities:string[]=[];
  if(tools && tools.toolRounds>1 && tools.betweenToolsMs!==null && tools.betweenToolsMs>tools.toolWindowMs!)
    opportunities.push('review_serial_rounds');
  if(tools?.repeatedExactCalls)opportunities.push('inspect_repeats');
  if(tools?.repeatedLongLineBytes)opportunities.push('review_output_reuse');
  if(requestTokens.uncached.p50!==null && total.requests>=3 && peak>2*requestTokens.uncached.p50)
    opportunities.push('inspect_uncached_peak');
  return {turn:{...total,requestTokens,compactions,
    peak:{uncached:peak,ordinal:peakIndex||null,sharePercent:percent(peak,total.uncached)},
    tools:tools?{...tools,windowPercent:percent(tools.toolWindowMs!,tools.wallMs!),
      betweenPercent:tools.betweenToolsMs===null?null:percent(tools.betweenToolsMs,tools.wallMs!)}:null,
    opportunities}};
}

// One pass over the same bounded log. Report completed turns only, never names,
// call arguments, tool output, request IDs or inferred model/transport latency.
export function trendSummary(lines:string[],thread:string,fromStart=false){
  const meter=new FlowMeter();
  const seen=new Set<string>(),duplicates=new Set<string>();
  const rows=new Map<string,{requests:number;durationMs:number;input:number;cached:number;uncached:number;
    firstUncached:number;firstCachePercent:number|null;toolRounds:number|null;toolWindowMs:number|null;
    betweenToolsMs:number|null;repeatedCalls:number|null;review:string[]}>();
  let rejected=0;
  const result=turnUsage(lines,thread,fromStart,undefined,meter,(id,r)=>{
    if(!id || !r.turn || !meter.last){rejected++;return;}
    if(seen.has(id)){duplicates.add(id);return;}
    seen.add(id);
    const {requests,durationMs,input,cached,uncached,details}=r.turn;
    const {tools}=meter.last,first=details[0];
    const review:string[]=[];
    if(first.input>=8192 && first.cached*4<first.input)review.push('check_first_context');
    if(tools && tools.toolRounds>1 && tools.betweenToolsMs!==null && tools.betweenToolsMs>tools.toolWindowMs!)review.push('batch_independent_steps');
    if(tools?.repeatedExactCalls)review.push('inspect_repeats');
    if(tools?.repeatedLongLineBytes)review.push('reuse_output');
    rows.set(id,{requests,durationMs,input,cached,uncached,firstUncached:first.uncached,
      firstCachePercent:first.input?Math.round(10000*first.cached/first.input)/100:null,
      toolRounds:tools?.toolRounds??null,toolWindowMs:tools?.toolWindowMs??null,
      betweenToolsMs:tools?.betweenToolsMs??null,repeatedCalls:tools?.repeatedExactCalls??null,review});
  });
  if('reason' in result && result.reason==='unavailable')return {turns:0,summary:null,reason:'unavailable',recent:[]};
  for(const id of duplicates)rows.delete(id);
  const recent=[...rows.values()].slice(-12);
  const total=(k:'requests'|'input'|'cached'|'uncached'|'firstUncached')=>recent.reduce((a,r)=>a+r[k],0);
  const input=total('input'),cached=total('cached');
  const summary=recent.length && [input,cached,total('requests')].every(count)?{
    requests:total('requests'),input,cached,uncached:total('uncached'),firstUncached:total('firstUncached'),
    cachePercent:input?Math.round(10000*cached/input)/100:null,
    durationMs:quantiles(recent.map(r=>r.durationMs)),requestsPerTurn:quantiles(recent.map(r=>r.requests)),
    betweenToolsMs:quantiles(recent.map(r=>r.betweenToolsMs))}:null;
  return {turns:recent.length,rejected,duplicateTurns:duplicates.size,omitted:rows.size-recent.length,summary,recent};
}
// Observe the last completed turn only. Usage comes from the reconciled stream,
// not from a count of actions, HTTP headers or the first 20 detail rows.
export function roundSummary(lines:string[],thread:string,fromStart=false,home?:string){
  class Meter extends FlowMeter {
    cache={zero:0,partial:0,full:0,noInput:0};
    override finish(start:number,end:number,rows:Usage[]){
      super.finish(start,end,rows);
      this.cache={zero:0,partial:0,full:0,noInput:0};
      for(const r of rows)this.cache[!r.input?'noInput':!r.cached?'zero':r.cached===r.input?'full':'partial']++;
    }
  }
  const meter=new Meter(),seen=new Set<string>();
  let duplicate=false,signals:typeof meter.trace.roundSignals|undefined;
  let span:{from:number;to:number;firstTokenMs:number|null}|undefined;
  const verified=turnUsage(lines,thread,fromStart,undefined,meter,(id,r,t)=>{
    duplicate=!!id && seen.has(id);if(id)seen.add(id);
    span=t;signals=r.turn && meter.last?.tools ? meter.trace.roundSignals:undefined;
  });
  if(!verified.turn || !meter.last || !span)return verified;
  if(duplicate)return missingTurn('conflict');
  const {requests,source,input,cached,cachePercent,uncached,output,durationMs,details}=verified.turn;
  const {tools,requestTokens,compactions}=meter.last;
  let clientHeadersMs=null;
  if(home)try{
    const rows=stepToHeaders(httpSteps(home,thread,span.from,span.to),requests);
    if(rows)clientHeadersMs=quantiles(rows);
  }catch{ /* no partial matching or provider attribution */ }
  const review:string[]=[];
  if(signals?.adjacentReads)review.push('combine_board_inbox_if_independent');
  if(signals?.adjacentWaits)review.push('prefer_events_or_longer_wait');
  if(tools?.repeatedExactCalls)review.push('check_repeated_calls');
  if(signals && signals.single>1)review.push('check_dependencies_before_batching');
  return {turn:{source,requests,durationMs,input,cached,uncached,output,cachePercent,
    firstUncached:details[0].uncached,cacheObservations:meter.cache,uncachedPerRequest:requestTokens.uncached,
    firstTokenMs:span.firstTokenMs,clientHeadersMs,providerMs:null,billedCost:null,compactions,
    tools:tools && signals?{rounds:tools.toolRounds,windowMs:tools.toolWindowMs,betweenMs:tools.betweenToolsMs,
      calls:tools.calls,repeated:tools.repeatedExactCalls,...signals}:null,review}};
}
type Capture=(recent:Usage[])=>void;
export function localPerformance(window:'turn',capture?:Capture):{scope:string}&ReturnType<typeof turnUsage>;
export function localPerformance(window:`${number}`,capture?:Capture):{scope:string;recent:ReturnType<typeof recentUsage>};
export function localPerformance(window?:string,capture?:Capture):ReturnType<typeof readPerformance>;
export function localPerformance(window?:string,capture?:Capture){return readPerformance(window,capture);}
function readPerformance(window?: string, capture?: Capture) {
  const id = process.env.CODEX_THREAD_ID;
  const home = process.env.CODEX_HOME || join(homedir(), '.codex');
  if (window === 'turn' || window === 'flow' || window === 'focus' || window === 'trend' || window === 'rounds') {
    const scope = 'current-thread-tail';
    try {
      const tail = id ? rolloutTail(home, id) : undefined;
      if (!tail) return { scope, ...missingTurn('unavailable') };
      // The tail reader discards any cut-off first line. Only the real session
      // header proves that a first observed token_count may start from zero.
      const first = tail.lines.find(line => line.trim());
      let fromStart = false;
      if (first) {
        try {
          const header = JSON.parse(first);
          fromStart = header?.type === 'session_meta' && header.payload?.id === id;
        } catch { /* A partial prefix cannot establish a zero baseline. */ }
      }
      if (window === 'rounds') return {scope,...roundSummary(tail.lines,id!,fromStart,home)};
      if (window === 'trend') return {scope,...trendSummary(tail.lines,id!,fromStart)};
      if (window === 'focus') return { scope, ...focusSummary(tail.lines, id!, fromStart) };
      if (window === 'flow') return { scope, ...flowSummary(tail.lines, id!, fromStart) };
      return { scope, ...turnUsage(tail.lines, id!, fromStart, capture) };
    } catch { return { scope, ...missingTurn('unavailable') }; }
  }
  if (window === 'stages') {
    let lines: string[] | undefined;
    try { lines = id ? rolloutTail(home,id)?.lines : undefined; } catch { /* unavailable */ }
    return {scope:'current-thread-tail',...(!lines ? {reason:'unavailable'} : {}),
      ...stageSummary(lines ?? [],id ?? '',home)};
  }
  const tail = id && rolloutTail(home, id);
  if (window !== undefined) {
    if (!/^(?:[1-9][0-9]?|100)$/.test(window)) throw Error('请指定 1 到 100 条请求');
    return { scope: 'current-thread-tail', recent: recentUsage(tail?.lines ?? [], id ?? '', Number(window)) };
  }
  return { scope: 'current-thread-tail', completed: tail ? performanceSummary(tail.lines, id!, home) : [] };
}
