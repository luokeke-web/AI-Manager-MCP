import { readFileSync, writeFileSync } from 'node:fs';
import { randomUUID, randomInt } from 'node:crypto';
import { assert, digest, text } from './spec.ts';
import { quantiles } from './timing.ts';

const groups = {
  A: '原生直答',
  B: '主导者独立执行',
  C: '固定分工协作',
  D: '自主选择协作',
  E: '自主协作并执行完整验收',
};
type Case = {
  id: string;
  prompt: string;
  materials: string[];
  criteria: string[];
  correction?: string;
  required?: string[];
  forbidden?: string[];
};
type Run = {
  session?: string;
  priorTurns?: number;
  firstTokenMs?: number;
  actor?: string;
  capturedAt?: string;
  id: string;
  group: keyof typeof groups;
  condition: string;
  receipt: string;
  first: string;
  final: string;
  delivered: boolean;
  repairs: number;
  requests?: number;
  elapsedMs?: number;
  input?: number;
  cached?: number;
  output?: number;
};
export type Trial = {
  release?: string;
  model: string;
  settings: string;
  mode: 'simulation' | 'observed';
  cases: Case[];
  runs: Run[];
};
type Review = {
  reviewer?: string;
  blind: string;
  understood: boolean;
  usable: boolean;
  solved: boolean;
  omitted: number;
  reason: string;
  userAccepted?: boolean;
};
const count = (n: unknown) => Number.isSafeInteger(n) && Number(n) >= 0;
const ratio = (num: number, den: number) => (den ? num / den : null);
const rate = (rows: any[], k: string) => ratio(rows.filter((r) => r[k] === true).length, rows.length);
export function assignments(t: Trial) {
  if (t.mode === 'observed')
    assert(
      text(t.release, 80) && !t.model?.startsWith('待填写') && !t.settings?.startsWith('填写'),
      '实测须标明工作台版本、实际模型和统一设置',
    );
  assert(
    text(t.model, 150) && text(t.settings, 1000) && ['simulation', 'observed'].includes(t.mode),
    '请声明模型、可比设置及数据性质',
  );
  assert(t.cases.length && new Set(t.cases.map((c) => c.id)).size === t.cases.length, '测试用例缺失或重复');
  return t.cases.flatMap((c) => {
    assert(
      text(c.id, 80) && text(c.prompt, 8000) && c.criteria.length > 0 && Array.isArray(c.materials),
      '用例须有原话、材料和标准',
    );
    const condition = digest([t.model, t.settings, t.mode, c, ...(t.release ? [t.release] : [])]);
    return Object.entries(groups).map(([group, method]) => ({
      id: c.id,
      group,
      method,
      condition,
      prompt: c.prompt,
      materials: c.materials,
      correction: c.correction,
    }));
  });
}
function shuffle<T>(entries:T[]) {
  for (let i = entries.length - 1; i > 0; i--) {
    const j = randomInt(i + 1);
    [entries[i], entries[j]] = [entries[j], entries[i]];
  }
}
export function blind(t: Trial) {
  const pending = assignments(t),
    receipts = new Set<string>();
  const entries = t.runs.map((run) => {
    assert(
      Object.keys(run).every((k) =>
        [
          'id',
          'group',
          'condition',
          'receipt',
          'first',
          'final',
          'delivered',
          'repairs',
          'requests',
          'elapsedMs',
          'input',
          'output',
          'cached',
          'session',
          'priorTurns',
          'firstTokenMs',
          'actor',
          'capturedAt',
        ].includes(k),
      ),
      '回执不得预填评价或携带额外字段',
    );
    const at = pending.findIndex((a) => a.group === run.group && a.id === run.id && run.condition === a.condition);
    assert(at >= 0, '重复结果或模型、材料、条件已变化');
    pending.splice(at, 1);
    if (t.mode === 'observed')
      assert(
        text(run.actor, 120) &&
          text(run.capturedAt, 40) &&
          Number.isFinite(Date.parse(run.capturedAt!)) &&
          /(?:Z|[+-]\d\d:\d\d)$/.test(run.capturedAt!),
        '实测回执须有执行者代号和含时区采集时间',
      );
    assert(text(run.receipt, 500) && !receipts.has(run.receipt.trim()), '需要逐次独立的回执编号');
    receipts.add(run.receipt.trim());
    if (run.session !== undefined || run.priorTurns !== undefined) {
      assert(text(run.session, 100) && count(run.priorTurns), '对照回执须同时提供脱敏会话编号与已完成轮数');
    }
    if (run.firstTokenMs !== undefined) assert(count(run.firstTokenMs) && run.elapsedMs !== undefined &&
      run.firstTokenMs <= run.elapsedMs, '首 Token 计时超出整轮');
    assert(
      text(run.first, 64000) && text(run.final, 64000) && typeof run.delivered === 'boolean' && count(run.repairs),
      '缺少初稿、终稿、交付或返工信息',
    );
    assert(
      (run.requests === undefined || (count(run.requests) && run.requests > 0)) &&
      [run.input, run.output, run.cached, run.elapsedMs].every((v) => v === undefined || count(v)) &&
        (run.cached === undefined || (run.input !== undefined && run.cached <= run.input)),
      '资源计量无效',
    );
    const { id, prompt, materials, criteria, correction } = t.cases.find((c) => c.id === run.id)!;
    return {
      blind: randomUUID(),
      id,
      run: digest(run),
      sample: { prompt, materials, criteria, correction, first: run.first, final: run.final },
    };
  });
  shuffle(entries);
  return {
    privateKey: { trial: digest(t), entries: entries.map(({ blind, run }) => ({ blind, run })) },
    samples: entries.map(({ blind, sample }) => ({ blind, ...sample })),
    pending: pending.length,
  };
}
function grade(t: Trial, key: ReturnType<typeof blind>['privateKey'], reviews: Review[]) {
  const checked = blind(t);
  const runs = new Map(t.runs.map(run => [digest(run),run]));
  const entries = new Map<string,string>(key.entries.map(e=>[e.blind,e.run]));
  assert(
    digest(t) === key.trial &&
      key.entries.length === t.runs.length &&
      new Set(key.entries.map((e) => e.blind)).size === t.runs.length &&
      new Set(key.entries.map((e) => e.run)).size === t.runs.length,
    '盲评数据版本不匹配',
  );
  const paired = new Set<string>();
  const rows = reviews.map((r) => {
    const run = runs.get(entries.get(r.blind) ?? '');
    assert(run && !paired.has(r.blind), '未知或重复盲评');
    paired.add(r.blind);
    if (t.mode === 'observed')
      assert(
        text(r.reviewer, 120) && !t.runs.some((o) => o.actor!.trim() === r.reviewer!.trim()),
        '实测评分须由非执行者独立完成',
      );
    assert(
      Object.keys(r).every((k) =>
        ['reviewer', 'blind', 'understood', 'usable', 'solved', 'omitted', 'reason', 'userAccepted'].includes(k),
      ),
      '评分不得携带分组或覆盖运行数据',
    );
    const c = t.cases.find((c) => c.id === run.id)!;
    assert(
      [r.understood, r.usable, r.solved].every((v) => typeof v === 'boolean') &&
        count(r.omitted) &&
        r.omitted <= c.criteria.length &&
        text(r.reason, 2000) &&
        (r.userAccepted === undefined || typeof r.userAccepted === 'boolean'),
      '盲评需逐项判断，说明原因',
    );
    const valid = (content: string) =>
      (c.required ?? []).every((s) => content.includes(s)) && !(c.forbidden ?? []).some((s) => content.includes(s));
    const solved = r.solved && r.understood && valid(run.final) && !r.omitted && r.userAccepted !== false;
    return {
      ...run,
      ...r,
      solved,
      usable: r.usable && (!!c.correction || valid(run.first)),
      incorrect: run.delivered && !solved,
      corrected: !!c.correction,
      total: c.criteria.length,
    };
  });
  const complete = t.cases.filter((c) => rows.filter((r) => r.id === c.id).length === 5).map((c) => c.id);
  return { rows, checked, complete };
}
export function score(t: Trial, key: ReturnType<typeof blind>['privateKey'], reviews: Review[]) {
  const { rows, checked, complete } = grade(t, key, reviews);
  const report = Object.keys(groups).map((group) => {
    const all = rows.filter((r) => r.group === group),
      matched = all.filter((r) => complete.includes(r.id));
    const measured = matched.filter((r) => r.input !== undefined && r.output !== undefined);
    const cache = measured.filter((r) => r.cached !== undefined),
      timed = matched.filter((r) => r.elapsedMs !== undefined);
    const sum = (a: typeof rows, fn: (r: (typeof rows)[number]) => number) => a.reduce((n, r) => n + fn(r), 0);
    return {
      group,
      reviewed: all.length,
      matched: matched.length,
      understanding: rate(matched, 'understood'),
      solved: rate(matched, 'solved'),
      firstUsable: rate(matched, 'usable'),
      omission: ratio(
        sum(matched, (r) => r.omitted),
        sum(matched, (r) => r.total),
      ),
      incorrectDelivery: rate(
        matched.filter((r) => r.delivered),
        'incorrect',
      ),
      correctionRecovery: rate(
        matched.filter((r) => r.corrected),
        'solved',
      ),
      repairSuccess: rate(
        matched.filter((r) => r.repairs && !r.usable),
        'solved',
      ),
      userAccepted: rate(
        matched.filter((r) => r.userAccepted !== undefined),
        'userAccepted',
      ),
      measured: measured.length,
      elapsedMs: quantiles(timed.map(r=>r.elapsedMs)),
      firstTokenMs: quantiles(matched.map(r=>r.firstTokenMs)),
      meanTokens: ratio(
        sum(measured, (r) => r.input! + r.output!),
        measured.length,
      ),
      cacheHit: ratio(
        sum(cache, (r) => r.cached!),
        sum(cache, (r) => r.input!),
      ),
      meanMs: ratio(
        sum(timed, (r) => r.elapsedMs!),
        timed.length,
      ),
    };
  });
  const baseline = report[0];
  const pairs = report.slice(1).map((row) => {
    const wins = complete.filter((id) => {
      const solved = (g: string) => rows.find((r) => r.id === id && r.group === g)!.solved;
      return solved(row.group) && !solved('A');
    }).length;
    const losses = complete.filter(
      (id) =>
        rows.some((r) => r.id === id && r.group === 'A' && r.solved) &&
        rows.some((r) => r.id === id && r.group === row.group && !r.solved),
    ).length;
    return {
      group: row.group,
      vs: baseline.group,
      n: complete.length,
      wins,
      losses,
      ties: complete.length - wins - losses,
      solvedDelta: ratio(wins - losses, complete.length),
      incorrectDeliveryDelta:
        row.incorrectDelivery === null || baseline.incorrectDelivery === null
          ? null
          : row.incorrectDelivery - baseline.incorrectDelivery,
    };
  });
  return {
    mode: t.mode,
    release: t.release,
    model: t.model,
    complete: !checked.pending && t.runs.length === rows.length,
    evidence: t.mode === 'simulation' ? 'simulation' : !complete.length ? 'unpaired' : 'observed_receipts',
    pairs,
    pendingRuns: checked.pending,
    pendingReviews: t.runs.length - rows.length,
    matchedCases: complete,
    report,
  };
}
// Import does not run a model, promote simulation data or overwrite a baseline.
export function capture(t: Trial, packet: Pick<Trial, 'mode' | 'model' | 'settings' | 'release' | 'runs'>) {
  assert(
    t.mode === 'observed' &&
      packet.mode === t.mode &&
      t.model === packet.model &&
      t.settings === packet.settings &&
      t.release === packet.release &&
      Array.isArray(packet.runs) &&
      packet.runs.length,
    '只能追加相同条件、同版本的真实回执',
  );
  const merged = { ...t, runs: [...t.runs, ...packet.runs] };
  blind(merged);
  return merged;
}
// Same five methods on both arms. Group names, session age, metadata and IDs never
// enter reviewer samples. An incomplete collection stays visible but cannot yield a win.
export function blindPair(long: Trial, fresh: Trial) {
  assert(long.mode === fresh.mode && long.release === fresh.release && long.model === fresh.model &&
    long.settings === fresh.settings && digest(long.cases) === digest(fresh.cases), '新旧聊天的模型、设置、版本和用例必须一致');
  const a = blind(long), b = blind(fresh);
  const sessions = new Set<string>(), receipts = new Set<string>();
  for (const trial of [long,fresh]) for (const run of trial.runs) {
    assert(run.session && run.priorTurns !== undefined && (trial === long ? run.priorTurns > 0 : run.priorTurns === 0),
      '会话分组错位，旧聊天须有历史，新聊天必须为首轮');
    const session = run.session.trim(), receipt = run.receipt.trim();
    assert(!sessions.has(session) && !receipts.has(receipt), '每个对照位置需要独立会话和唯一回执');
    sessions.add(session); receipts.add(receipt);
  }
  const samples = [...a.samples, ...b.samples];
  shuffle(samples);
  return { privateKey:{ long:a.privateKey, fresh:b.privateKey }, samples, pending:a.pending+b.pending };
}
export function scorePair(long: Trial, fresh: Trial, key: ReturnType<typeof blindPair>['privateKey'], ratings: Review[]) {
  blindPair(long,fresh);
  const keys=[...key.long.entries,...key.fresh.entries];
  const ids = new Set<string>(keys.map(k=>k.blind));
  assert(ids.size===keys.length && ratings.every(r=>ids.has(r.blind)), '盲评编号重复或不属本次对照');
  const all=[...long.runs,...fresh.runs];
  if(long.mode==='observed') assert(ratings.every(r=>text(r.reviewer,120) &&
    !all.some(o=>o.actor!.trim()===r.reviewer!.trim())), '两组执行者都不能参与评分');
  const arm = (trial: Trial, k: typeof key.long) => {
    const runs=new Set(trial.runs.map(r=>digest(r)));
    assert(k.entries.every(e=>runs.has(e.run)), '盲评键不属于该组');
    return score(trial,k,ratings.filter(r=>k.entries.some(e=>e.blind===r.blind)));
  };
  const a=arm(long,key.long), b=arm(fresh,key.fresh);
  const complete=a.complete && b.complete;
  const comparable=a.matchedCases.filter(id=>b.matchedCases.includes(id));
  const timing = Object.keys(groups).map(group=>{
    const pairs=comparable.map(id=>[long,fresh].map(t=>t.runs.find(r=>r.id===id && r.group===group)!));
    const metric = (name: 'firstTokenMs'|'elapsedMs')=>{
      const timed=pairs.filter(([x,y])=>x[name]!==undefined && y[name]!==undefined);
      const deltas=timed.map(([x,y])=>y[name]!-x[name]!).sort((a,b)=>a-b);
      return {long:quantiles(timed.map(([x])=>x[name])), fresh:quantiles(timed.map(([,y])=>y[name])),
        freshMinusLong:{n:deltas.length,p50:deltas[Math.ceil(deltas.length*.5)-1]??null,p95:deltas[Math.ceil(deltas.length*.95)-1]??null}};
    };
    return {group,firstTokenMs:metric('firstTokenMs'),elapsedMs:metric('elapsedMs')};
  });
  return {mode:long.mode,complete,matchedCases:comparable,timing,long:a,fresh:b};
}
// Across releases, not across session ages. Each arm keeps its own condition
// digest. Only the release may differ; samples never include usage or identity.
export function blindVersions(base: Trial, candidate: Trial) {
  assert(text(base.release,80) && text(candidate.release,80) && base.release.trim() !== candidate.release.trim() &&
    base.mode === candidate.mode && base.model === candidate.model && base.settings === candidate.settings &&
    digest(base.cases) === digest(candidate.cases), '版本对照需不同版本、相同模式、模型、设置和用例');
  const a = blind(base), b = blind(candidate);
  const sessions = new Set<string>(), receipts = new Set<string>();
  for (const r of [...base.runs, ...candidate.runs]) {
    assert(r.session && r.priorTurns !== undefined && !sessions.has(r.session.trim()) && !receipts.has(r.receipt.trim()),
      '每个版本对照位置需要独立会话和唯一回执');
    sessions.add(r.session.trim());
    receipts.add(r.receipt.trim());
  }
  for (const r of candidate.runs) {
    const prior = base.runs.find(p => p.id === r.id && p.group === r.group);
    assert(!prior || prior.priorTurns === r.priorTurns, '同一对照位置的历史轮数必须一致');
  }
  const samples = [...a.samples, ...b.samples];
  shuffle(samples);
  return { privateKey:{base:a.privateKey, candidate:b.privateKey}, samples, pending:a.pending+b.pending };
}

type Grade = ReturnType<typeof grade>['rows'][number];
function measuredRun(row: Pick<Run,'input'|'output'|'cached'|'requests'>) {
  return row.requests !== undefined && row.input !== undefined && row.cached !== undefined && row.output !== undefined;
}
const effective = (r: Grade) => r.delivered && r.solved;
function effort(rows: Grade[]) {
  if (!rows.length) return null;
  const total = (k:'input'|'cached'|'output'|'requests') => rows.reduce((n,r)=>n+r[k]!,0);
  const input=total('input'), cached=total('cached'), output=total('output'), requests=total('requests');
  assert(count(input+output) && count(requests),'资源计量合计超限');
  const delivered=rows.filter(effective).length;
  // Include failures in the numerator. Otherwise rejecting more work could look cheaper.
  return { requests, input, cached, uncached:input-cached, output, effective:delivered,
    cacheShare:ratio(cached,input), uncachedPerEffective:ratio(input-cached,delivered),
    outputPerEffective:ratio(output,delivered),
    requestsPerEffective:ratio(requests,delivered), tokensPerEffective:ratio(input+output,delivered) };
}
export function scoreVersions(base: Trial, candidate: Trial, key: ReturnType<typeof blindVersions>['privateKey'], ratings: Review[]) {
  blindVersions(base, candidate);
  const ids = new Set<string>([...key.base.entries,...key.candidate.entries].map(e=>e.blind));
  assert(ids.size === base.runs.length+candidate.runs.length && ratings.every(r=>ids.has(r.blind)), '盲评编号重复或不属本次对照');
  if (base.mode==='observed') {
    const actors = new Set([...base.runs,...candidate.runs].map(r=>r.actor!.trim()));
    assert(ratings.every(r=>text(r.reviewer,120) && !actors.has(r.reviewer.trim())), '两版执行者都不能参与评分');
  }
  const arm = (trial: Trial, k: typeof key.base) => {
    const own = new Set<string>(k.entries.map(e=>e.blind));
    const runs = new Set(trial.runs.map(r=>digest(r)));
    assert(k.entries.every(e=>runs.has(e.run)), '版本盲评键与回执不匹配');
    return grade(trial,k,ratings.filter(r=>own.has(r.blind)));
  };
  const a=arm(base,key.base), b=arm(candidate,key.candidate);
  const matched=a.complete.filter(id=>b.complete.includes(id));
  const complete=matched.length===base.cases.length;
  // Incomplete A-E blocks stay out of the resource comparison, but cannot hide
  // an already observed regression in a rated position of the same case.
  const losses = (x:Grade,y:Grade) => (effective(x) && !effective(y)) || (x.solved && !y.solved) ||
    (x.understood && !y.understood) || (x.usable && !y.usable) || x.omitted<y.omitted || (!x.incorrect && y.incorrect) ||
    (x.userAccepted === true && y.userAccepted === false);
  const gaps = (t:Trial, arm:typeof a) => ({ missingRuns:t.cases.length*Object.keys(groups).length-t.runs.length,
    missingRatings:t.runs.length-arm.rows.length, missingUsage:t.runs.filter(r=>
      r.input===undefined || r.cached===undefined || r.output===undefined || r.requests===undefined).length,
    missingElapsed:t.runs.filter(r=>r.elapsedMs===undefined).length });
  // Joint timing and usage must refer to the same matched positions. No
  // imputation from a different case, arm or simulated coordination clock.
  const joint:(readonly [Grade,Grade])[]=[];
  const report=Object.keys(groups).map(group=>{
    const rated=a.rows.filter(r=>r.group===group).flatMap(x=>{
      const y=b.rows.find(r=>r.group===group && r.id===x.id);
      return y ? [[x,y] as const] : [];
    });
    const pairs=rated.filter(([x])=>matched.includes(x.id));
    const metered=pairs.filter(([x,y])=>measuredRun(x) && measuredRun(y));
    joint.push(...metered.filter(([x,y])=>x.elapsedMs!==undefined && y.elapsedMs!==undefined));
    const qualityLosses=pairs.filter(([x,y])=>losses(x,y)).length;
    const partialLosses=rated.filter(([x,y])=>!matched.includes(x.id) && losses(x,y)).length;
    const timed=pairs.filter(([x,y])=>x.elapsedMs!==undefined && y.elapsedMs!==undefined);
    const elapsedMs={ base:quantiles(timed.map(([x])=>x.elapsedMs)),candidate:quantiles(timed.map(([,y])=>y.elapsedMs)),
      slower:timed.filter(([x,y])=>x.elapsedMs!<y.elapsedMs!).length };
    return { group, matched:pairs.length, qualityLosses, partialLosses, elapsedMs,
      effectiveBase:pairs.filter(([x])=>effective(x)).length, effectiveCandidate:pairs.filter(([,y])=>effective(y)).length,
      measured:metered.length, base:effort(metered.map(([x])=>x)), candidate:effort(metered.map(([,y])=>y)) };
  });
  const status=report.some(r=>r.qualityLosses || r.partialLosses) ? 'quality_regression' : !complete ? 'incomplete' :
    report.some(r=>r.measured!==r.matched) ? 'missing_usage' : base.mode==='simulation' ? 'simulation_only' : 'review_required';
  const expected=base.cases.length*Object.keys(groups).length;
  const summarize=(rows:Grade[])=>rows.length?{...effort(rows),elapsedMs:quantiles(rows.map(r=>r.elapsedMs))}:null;
  const paired={expected,measured:joint.length,missing:expected-joint.length,
    readyForReview:status==='review_required' && joint.length===expected,
    base:summarize(joint.map(([x])=>x)),candidate:summarize(joint.map(([,y])=>y)),
    moreRequests:joint.filter(([x,y])=>y.requests!>x.requests!).length,
    moreUncached:joint.filter(([x,y])=>y.input!-y.cached!>x.input!-x.cached!).length,
    slower:joint.filter(([x,y])=>y.elapsedMs!>x.elapsedMs!).length};
  // Averages across groups can hide a slower strategy. Use exactly the same
  // complete positions for time, requests and uncached work. Never auto-promote.
  const strategies=report.map(r=>{
    const pairs=joint.filter(([x])=>x.group===r.group);
    const before=summarize(pairs.map(([x])=>x)),after=summarize(pairs.map(([,y])=>y));
    const action=r.qualityLosses || r.partialLosses?'reject_quality':!paired.readyForReview?'hold':
      !before?.effective || !after?.effective?'insufficient_outcomes':
      after.requestsPerEffective!>before.requestsPerEffective! || after.uncachedPerEffective!>before.uncachedPerEffective! ||
      after.elapsedMs.p95!>before.elapsedMs.p95!?'review_tradeoff':'review';
    return {group:r.group,positions:pairs.length,base:before,candidate:after,action};
  });
  // Do not guess missing measurements, or spend another request on a run
  // that needs only a reviewer. Never include raw prompts, drafts or identities.
  const outstanding=(trial:Trial,arm:typeof a)=>trial.cases.flatMap(({id})=>Object.keys(groups).flatMap(group=>{
    const run=trial.runs.find(x=>x.id===id && x.group===group);
    const need:string[]=[];
    if(!run)need.push('run');
    else {
      if(!arm.rows.some(x=>x.id===id && x.group===group))need.push('rating');
      if(!measuredRun(run))need.push('usage');
      if(run.elapsedMs===undefined)need.push('elapsed');
    }
    return need.length?[{id,group,need}]:[];
  }));
  const attention=a.rows.flatMap(x=>{
    const y=b.rows.find(y=>x.group===y.group && x.id===y.id);
    if(!y)return [];
    const issues:string[]=[];
    if(losses(x,y))issues.push('quality');
    if(y.repairs>x.repairs)issues.push('repairs');
    if(measuredRun(x)&&measuredRun(y)){
      if(y.requests!>x.requests!)issues.push('requests');
      if(y.input!-y.cached!>x.input!-x.cached!)issues.push('uncached');
    }
    if(x.elapsedMs!==undefined && y.elapsedMs!==undefined && y.elapsedMs>x.elapsedMs)issues.push('elapsed');
    return issues.length?[{id:x.id,group:x.group,issues}]:[];
  });
  // Blinding shuffles the reviews. The audit must still have a stable order.
  attention.sort((x,y)=>x.id<y.id?-1:x.id>y.id?1:x.group<y.group?-1:x.group>y.group?1:0);
  const followUp={base:outstanding(base,a),candidate:outstanding(candidate,b),attention,
    decision:status==='quality_regression'?'reject_quality':!paired.readyForReview?'hold':
      strategies.some(g=>g.action!=='review') || attention.length?'review_tradeoff':'review',autoRelease:false};
  return {mode:base.mode, base:base.release, candidate:candidate.release, complete, status,paired,strategies,followUp,
    gaps:{base:gaps(base,a),candidate:gaps(candidate,b)}, report};
}
if (import.meta.main) {
  const [cmd, file, key, ratings, pairedRatings] = process.argv.slice(2);
  const load = (f: string) => JSON.parse(readFileSync(f, 'utf8').replace(/^\uFEFF/, ''));
  try {
    const trial = load(file);
    if (cmd === 'plan') console.log(JSON.stringify(assignments(trial), null, 2));
    else if (cmd === 'blind-versions') {
      const packet = blindVersions(trial,load(key));
      writeFileSync(ratings, JSON.stringify(packet.privateKey), {flag:'wx',mode:0o600});
      console.log(JSON.stringify(packet.samples,null,2));
    } else if (cmd === 'score-versions') {
      console.log(JSON.stringify(scoreVersions(trial,load(key),load(ratings),load(pairedRatings)),null,2));
    } else if (cmd === 'blind-pair') {
      const packet = blindPair(trial,load(key));
      writeFileSync(ratings, JSON.stringify(packet.privateKey), {flag:'wx',mode:0o600});
      console.log(JSON.stringify(packet.samples,null,2));
    } else if (cmd === 'score-pair') {
      console.log(JSON.stringify(scorePair(trial,load(key),load(ratings),load(pairedRatings)),null,2));
    } else if (cmd === 'capture') {
      const merged = capture(trial, load(key));
      writeFileSync(ratings, JSON.stringify(merged, null, 2), { flag: 'wx', mode: 0o600 });
      console.log(
        JSON.stringify({ recorded: merged.runs.length, pending: assignments(merged).length - merged.runs.length }),
      );
    } else if (cmd === 'blind') {
      const packet = blind(trial);
      writeFileSync(key, JSON.stringify(packet.privateKey), { flag: 'wx', mode: 0o600 });
      console.log(JSON.stringify(packet.samples, null, 2));
    } else if (cmd === 'score') console.log(JSON.stringify(score(trial, load(key), load(ratings)), null, 2));
    else throw Error('请使用 plan、capture、blind、score、blind-pair、score-pair、blind-versions 或 score-versions');
  } catch (e) {
    console.error(e instanceof Error ? e.message : '评测输入无效');
    process.exitCode = 1;
  }
}
