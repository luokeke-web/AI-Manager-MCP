// Opt-in only: recheck the selected local snapshots. No project discovery, writes,
// model calls, prompt content, evidence text, job ids or file names in the report.
import { assert, data, digest, type Spec } from './spec.ts';
import { currentDelivery, type State } from './store.ts';
import { outcomeUsage } from './outcome-usage.ts';
import { count, normalize } from './budget.ts';
import { readManager } from './usage-report.ts';
import { quantiles } from './timing.ts';
import { matchingPlan } from './teams.ts';

// The CLI must not echo malformed stored JSON (which may contain private text).
function parse(raw:unknown) {
  try { return JSON.parse(String(raw)); } catch { throw Error('工单记录无效，请核对本地数据'); }
}
const ratio = (n:number, d:number) => d ? n/d : null;
const trigger = (eligible:number, used:number) => ({ eligible, used, rate:ratio(used,eligible) });
const isId = (v:unknown): v is string => typeof v === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(v);
export function mixReport(req:any, dir=data) {
  const ids:unknown[] = req?.jobIds;
  assert(req && !Array.isArray(req) && Object.keys(req).length===1 && Array.isArray(ids) &&
    ids.length > 0 && ids.length <= 50 && ids.every(isId) && new Set(ids).size === ids.length,
    '只接受 jobIds，指定 1 至 50 个不重复的后台工单 UUID');
  return readManager(dir, db => {
    const job = db.prepare('SELECT spec,state,status,updated-created AS elapsed FROM jobs WHERE id=?');
    const history = db.prepare(`SELECT kind,detail FROM events WHERE id=? AND kind IN ('submitted','dispatch',
      'agent_finished','step_done','pair_done','execution_window','rework','execution_pace','pair_split',
      'delegated','planned','verified','reviewed','passed') ORDER BY seq`);
    let effective=0, outcomes=0, stale=0, incomplete=0, invalid=0, blocked=0, cancelled=0;
    let calls=0, input=0, output=0, cached=0, measured=0, badTrace=0, cacheMeasured=0;
    let prompts=0, saved=0, metered=0, promptTokens=0, unmapped=0, fallback=0;
    let goals=0, originals=0, contracts=0, aliases=0, goalHits=0, originalHits=0, contractHits=0, aliasHits=0;
    let optional=0, omitted=0, pairs=0, joint=0, split=0, retained=0, reworks=0, targeted=0;
    let copyRecorded=0, copies=0, linked=0;
    let deltaRecorded=0, extensions=0, edits=0, extended=0, edited=0, declared=0, supplied=0;
    let windows=0, candidateWindows=0, recorded=0, paced=0, deferred=0, deferrals=0, switches=0, paceMs=0, budgetMs=0;
    const elapsed:number[]=[];
    for (const id of ids) {
      const row=job.get(id);
      assert(row,'存在不可读取的工单');
      const spec:Spec=parse(row.spec), x:State=parse(row.state);
      assert(count(x.calls), '缺少派发计数');
      const events=history.all(id).map(e=>({kind:String(e.kind), detail:parse(e.detail)}));
      const sent=events.filter(e=>e.kind==='dispatch').map(e=>e.detail);
      const finished=events.filter(e=>e.kind==='agent_finished').map(e=>e.detail);
      const receipts=new Map(finished.map(c=>[c.instance,c]));
      const trace=sent.length===x.calls && sent.every(c=>!!c.instance) && new Set(sent.map(c=>c.instance)).size===x.calls &&
        receipts.size===finished.length && finished.every(c=>sent.some(d=>d.instance && c.instance===d.instance &&
          c.task===d.task && c.kind===d.kind && c.round===d.round && c.pairedTask===d.pairedTask));
      if (!trace) badTrace++;
      calls+=x.calls;
      const validPlan=matchingPlan(spec,x,events);
      if (spec.modulePlans) {
        declared+=spec.modulePlans.length;
        const applied=events.find(e=>e.kind==='planned')?.detail.supplied;
        if (validPlan && Array.isArray(applied)) supplied+=spec.modulePlans.filter(p=>applied.includes(p.module)).length;
      }
      for (const d of sent) {
        const usage=receipts.get(d.instance)?.usage;
        const u=normalize(usage);
        if (trace && u) {
          input+=u.input; output+=u.output; measured++;
          if (count(usage.cached_input_tokens ?? usage.input_tokens_details?.cached_tokens)) {
            cached+=u.cached; cacheMeasured++;
          }
        }
        if (d.fallback) fallback++;
        else if (!d.mapped) unmapped++;
        if (d.pairedTask) joint++;
        const r=d.reuse;
        if (!r || ![r.goals,r.originals,r.contracts,r.aliases,r.optional,d.omitted,d.deduplicated].every(count)) continue;
        prompts++;
        if (count(r.copies) && (d.literalCopies === undefined ||
            (r.copies > 0 && d.literalCopies === r.copies && d.mapped && !d.fallback))) {
          copyRecorded++; copies+=r.copies; linked+=d.literalCopies ?? 0;
        }
        if (count(r.extensions) && count(r.edits) && (d.deltaReferences === undefined ||
            (d.deltaReferences === r.extensions+r.edits && d.mapped && !d.fallback))) {
          deltaRecorded++; extensions+=r.extensions; edits+=r.edits;
          if (d.deltaReferences) { extended+=r.extensions; edited+=r.edits; }
        }
        if (d.mapped && !d.fallback && count(d.promptTokens) && count(r.saved)) {
          metered++; saved+=r.saved; promptTokens+=d.promptTokens;
        }
        goals+=r.goals; originals+=r.originals; contracts+=r.contracts; aliases+=r.aliases;
        if (d.exactReferences) { goalHits+=r.goals; originalHits+=r.originals; contractHits+=r.contracts; }
        aliasHits+=d.deduplicated; optional+=r.optional; omitted+=d.omitted;
      }
      for (const {kind,detail} of events) {
        if (kind==='execution_window') {
          windows++;
          if (count(detail.pairCandidates)) { pairs+=detail.pairCandidates; candidateWindows++; }
        }
        if (kind==='execution_pace' && detail.slow) switches++;
        if (kind==='pair_split') split++;
        if (kind==='rework') {
          reworks++;
          if (Array.isArray(detail.retained) && detail.retained.length) { retained+=detail.retained.length; targeted++; }
        }
      }
      const w=x.waits;
      if (w && [w.windows,w.paceWindows,w.budgetWindows,w.deferrals].every(count) &&
          [w.paceMs,w.budgetMs].every(v=>Number.isFinite(v) && v>=0)) {
        recorded+=w.windows; paced+=w.paceWindows; deferred+=w.budgetWindows;
        deferrals+=w.deferrals; paceMs+=w.paceMs; budgetMs+=w.budgetMs;
      }
      if (row.status==='passed') {
        const delivery=x.delivery;
        const latest=(kind:string)=>events.findLast(e=>e.kind===kind)?.detail;
        const verified=latest('verified'), reviewed=latest('reviewed');
        const review=finished.findLast(c=>c.kind==='review');
        const evidence=Array.isArray(verified?.results) && verified.results.every((r:any)=>r?.ok===true && r.code===0 &&
          !r.error && !r.signal && !r.reason) && verified.results.map(({id,code,observed}:any)=>({id,code,observed}));
        if (events[0]?.kind!=='submitted' || events[0].detail.hash!==digest(spec) || !trace || !validPlan || !delivery?.audit ||
            !review || review.round!==x.round || review.hash!==digest(delivery.audit) || reviewed?.decision!=='pass' ||
            reviewed.thread!==review.thread || reviewed.verdict!=='pass' || verified?.round!==x.round ||
            reviewed.revision!==delivery.revision || !verified?.ok || verified.revision!==delivery.revision ||
            !evidence || !delivery.evidence || digest(evidence)!==digest(delivery.evidence) || latest('passed')?.revision!==delivery.revision) invalid++;
        else if (!currentDelivery(spec,x)) stale++;
        else {
          const attributed=outcomeUsage(x,events,spec.base);
          if (!attributed?.perOutcome.count) invalid++;
          else { effective++; outcomes+=attributed.perOutcome.count; }
        }
      } else if (row.status==='blocked') blocked++;
      else if (row.status==='stale') stale++;
      else if (row.status==='cancelled') cancelled++;
      else { incomplete++; continue; }
      if (count(row.elapsed)) elapsed.push(row.elapsed);
    }
    const unknown=calls-measured;
    const complete=!!calls && !badTrace && !unknown && Number.isSafeInteger(input+output);
    const coverage=!!calls && !badTrace && prompts===calls && Number.isSafeInteger(saved+promptTokens);
    const waits=windows>0 && recorded===windows && paced<=recorded && deferred<=recorded;
    return { scope:'background-mix', jobs:ids.length,
      quality:{effective,changedTasks:outcomes,blocked,cancelled,stale,invalid,incomplete},
      status:invalid || stale || badTrace ? 'recheck' : incomplete ? 'incomplete' : blocked || cancelled ? 'not_all_passed'
        : !complete ? 'missing_usage' : 'review_required',
      usage:{calls, measured, unknown, inconsistentJobs:badTrace,
        tokens:complete ? {input,output,cached:cacheMeasured===calls?cached:null,total:input+output} : null,
        perEffective:{calls:ratio(calls,effective),tokens:complete ? ratio(input+output,effective) : null},
        perChangedTask:{calls:ratio(calls,outcomes),tokens:complete ? ratio(input+output,outcomes) : null}},
      context:{recorded:prompts, metered, unmapped, fallback,
        local:coverage && metered===calls ? {promptTokens,losslessSaved:saved} : null,
        triggers:coverage ? { goals:trigger(goals,goalHits), originals:trigger(originals,originalHits),
          contracts:trigger(contracts,contractHits), aliases:trigger(aliases,aliasHits), optional, omitted,
          literalCopies:copyRecorded===calls ? trigger(copies,linked) : null,
          extensions:deltaRecorded===calls ? trigger(extensions,extended) : null,
          edits:deltaRecorded===calls ? trigger(edits,edited) : null } : null},
      strategy:{modulePlans:trigger(declared,supplied), joint, split, pairing:windows && candidateWindows===windows && joint<=pairs ? trigger(pairs,joint) : null,
        rework:trigger(reworks,targeted), retained,
        pressureEntries:switches, windows, recorded,
        waits:waits ? {pace:trigger(recorded,paced),budget:trigger(recorded,deferred),deferrals,
          paceMs:Math.round(paceMs),budgetMs:Math.round(budgetMs)} : null},
      terminalElapsedMs:quantiles(elapsed) };
  });
}
