import type { Room } from './team-board.ts';
import type { Swarm } from './swarm.ts';
import type { Profile } from './assignment.ts';

type Task=Swarm['tasks'][number];
// A label is an explicit claim of comparable work, not a license to pool
// other rooms, model settings or unrelated branches. No content is indexed.
export type ForecastGuard = { unstable:number; rotation:number; tight:(p:Profile)=>boolean };
export function pathForecast(s:Swarm, profile:(t:Task)=>Profile|undefined, guard?:ForecastGuard) {
  const tasks=new Map(s.tasks.map(t=>[t.id,t]));
  const samples=new Map<string,number[]>();
  const eligible=(t:Task)=>t.kind==='analyze' && t.timingGroup && !t.risk && !t.owner && !t.obsolete;
  const key=(t:Task,p:Profile)=>JSON.stringify([t.timingGroup,t.complexity,t.files.length,t.needs,t.uses,p.model,p.reasoning_effort]);
  const seen=new Set<string>();
  for(const row of s.feedback??[]) {
    const t=tasks.get(row.task), ms=row.elapsedMs;
    if(!t || !eligible(t) || t.attempts!==1 || row.state!=='passed' || t.state!=='passed' ||
      !t.selection?.choice || seen.has(t.id) || !ms || !Number.isSafeInteger(ms) || ms<1 || ms>600000) continue;
    seen.add(t.id);
    const group=key(t,t.selection.choice), values=samples.get(group)??[];
    values.push(ms);if(values.length>7)values.shift();samples.set(group,values);
  }
  const paths=new Map<string,number>();
  if(!samples.size)return paths;
  // Reverse longest-path DP. Unknown or unsafe descendants invalidate the
  // entire upstream estimate. A diamond join contributes once per path.
  const tail=new Map<string,number>();
  for(let i=s.tasks.length-1;i>=0;i--){
    const t=s.tasks[i];
    if(t.state==='passed'||t.state==='rejected')continue;
    const next=tail.get(t.id)??0;
    const p=t.state==='ready' && !t.attempts && eligible(t) && next>=0 ? profile(t) : undefined;
    const values=p?samples.get(key(t,p)):undefined;
    let ms=-1;
    if(values && values.length>=3){
      const a=values.slice().sort((x,y)=>x-y),mid=Math.floor(a.length/2);
      const median=Math.round((a[mid]+a[Math.floor((a.length-1)/2)])/2);
      // Never remove an inconvenient sample. Require three recent points in
      // the rolling band before using time to break a tie again.
      if(guard && values.slice(-3).some(v=>Math.abs(v-median)>Math.max(5,median/2)))guard.unstable++;
      else if(guard && guard.tight(p!))guard.rotation++;
      else {
        ms=next+median;
        paths.set(t.id,ms);
      }
    }
    for(const parent of t.after){
      const prior=tail.get(parent)??0;
      tail.set(parent,ms<0 || prior<0 ? -1 : Math.max(prior,ms));
    }
  }
  return paths;
}

export function timingKey(t:Task){
  return JSON.stringify([t.timingGroup,t.complexity,t.needs,t.uses,t.files,t.after,t.priority,t.estimate]);
}

// A one-batch choice between starting a second reader and waiting for an
// in-place continuation. Use observed assignment-to-claim time, not a price
// or a prediction of model quality. Missing/unstable measurements fail open
// to normal parallel dispatch. No history outside this room is consulted.
export function tailEstimate(s:Swarm,first:Task,last:Task,p:Profile,cold:'spawn_agent'|'resume_agent',measured=false) {
  const ordinary=(t:Task)=>t.kind==='analyze' && !t.risk && !t.owner && !t.obsolete && !!t.timingGroup;
  const key=timingKey(first);
  if (!ordinary(first) || !ordinary(last) || first.attempts || last.attempts || timingKey(last)!==key ||
      s.tasks.some(t=>t!==first && t!==last && t.state!=='passed' && t.state!=='rejected')) return;
  const equal=(v?:Profile)=>v?.model===p.model && v.reasoning_effort===p.reasoning_effort;
  const tasks=new Map(s.tasks.map(t=>[t.id,t]));
  const routes=new Map(s.routes?.map(r=>[r.task,r]));
  const send:number[]=[], launch:number[]=[], work:number[]=[], gaps:number[]=[];
  const seen=new Set<string>();
  for (const row of s.feedback??[]) {
    const t=tasks.get(row.task);
    if (!t || !ordinary(t) || timingKey(t)!==key || !equal(t.selection?.choice)) continue;
    const r=routes.get(t.id);
    if (t.state!=='passed' || row.state!=='passed' || t.attempts!==1 || seen.has(t.id) ||
        r?.status!=='matched' || !equal(r.actual) || r.member!==t.worker || r.member!==row.member ||
        t.selection?.lifecycle==='single_use') return;
    seen.add(t.id);
    const wait=row.claimWaitMs, ms=row.elapsedMs;
    if (wait==null || ms==null || !Number.isSafeInteger(wait) || !Number.isSafeInteger(ms) ||
        wait<0 || ms<1 || wait>600000 || ms>600000) return;
    if (r.tool==='send_input') {
      send.push(wait);
      if (measured) {
        const gap=row.handoffMs;
        if (gap==null || !Number.isSafeInteger(gap) || gap<0 || gap>600000) return;
        gaps.push(gap);
      }
    }
    if (r.tool===cold) launch.push(wait);
    work.push(ms);
  }
  const stable=(values:number[])=>{
    const recent=values.slice(-7);
    return recent.length>=3 && Math.max(...recent)<=Math.max(5,Math.min(...recent)*1.5);
  };
  if (!stable(send) || !stable(launch) || !stable(work)) return;
  if (measured && !stable(gaps)) return;
  // A serial pair has one extra completion -> lead -> dispatch interval.
  // Assignment -> claim already includes the host receipt. Don't count it twice.
  const handoffMs=measured?Math.max(...gaps.slice(-7)):0;
  const serialMs=2*(Math.max(...send.slice(-7))+Math.max(...work.slice(-7)))+handoffMs;
  const launchMs=Math.min(...launch.slice(-7));
  // Even both measured warm runs together must fit comfortably inside the
  // fastest observed cold claim. A future claim can of course still differ.
  if (serialMs+Math.max(10,Math.ceil(serialMs/4))>=launchMs) return;
  return {serialMs,launchMs,...(measured?{handoffMs}:{}),startup:cold==='spawn_agent'?'spawn':'resume'};
}

// Tasks are topological. Never trade a priority level or a longer path for
// fan-out. At an equal rank, unblock more work first. Count a join only once.
export function orderReady(s: Swarm, adaptive: boolean, passed=new Set(s.tasks.filter(t=>t.state==='passed').map(t=>t.id)),
  paths?:Map<string,number>, costs?:Map<string,number>) {
  const ready = s.tasks.filter(t => t.state === 'ready');
  if (!adaptive || ready.length < 2) return ready.sort((a,b) => b.priority-a.priority);
  const depth = new Map<string, number>(), descendants = new Map<string, Set<string>>();
  const unlocks = new Map<string, number>();
  for (let i=ready.length-1;i>=0;i--) {
    const task = ready[i];
    const waiting = task.after.filter(id => !passed.has(id));
    if (waiting.length===1) unlocks.set(waiting[0], (unlocks.get(waiting[0])??0)+1);
    for (const parent of waiting) {
      depth.set(parent, Math.max(depth.get(parent) ?? 0, (depth.get(task.id) ?? 0)+1));
      const next = descendants.get(parent) ?? new Set<string>();
      next.add(task.id);
      for (const child of descendants.get(task.id) ?? []) next.add(child);
      descendants.set(parent,next);
    }
  }
  const rank = (a:typeof ready[number], b:typeof a) => b.priority-a.priority || (depth.get(b.id)??0)-(depth.get(a.id)??0);
  ready.sort(rank);
  // Keep risk barriers in their previous positions, including equal ranks.
  for (let i=0;i<ready.length;) {
    if (ready[i].risk) { i++; continue; }
    let j=i+1;
    while (j<ready.length && !ready[j].risk && !rank(ready[i],ready[j])) j++;
    if (j-i>1 && depth.has(ready[i].id)) {
      const group = ready.slice(i,j).sort((a,b) => (unlocks.get(b.id)??0)-(unlocks.get(a.id)??0) ||
        (descendants.get(b.id)?.size??0)-(descendants.get(a.id)?.size??0));
      ready.splice(i,j-i,...group);
    }
    // Only refine complete ties. Unknown estimates, pinned work, risk,
    // different reservations and different structural ranks are barriers.
    if(paths?.size || costs?.size){
      // A still-blocked leaf is not competing for a slot. Leave it in place
      // without splitting a tie between the eligible tasks on either side.
      const positions:number[]=[];
      for(let k=i;k<j;k++)if(ready[k].after.every(id=>passed.has(id)))positions.push(k);
      const candidates=positions.map(k=>ready[k]);
      // An ungrouped task may compete on startup cost alone, never
      // against a timed task. An unknown route or forecast splits the tie.
      const ranked=(t:Task)=>costs ? costs.has(t.id) && (!t.timingGroup || paths?.has(t.id)) : paths?.has(t.id);
      for(let a=0;a<candidates.length;){
        const first=candidates[a];
        if(!ranked(first)){a++;continue;}
        let b=a+1;
        while(b<candidates.length && ranked(candidates[b]) && !!candidates[b].timingGroup===!!first.timingGroup &&
          candidates[b].estimate===first.estimate &&
          unlocks.get(candidates[b].id)===unlocks.get(first.id) &&
          descendants.get(candidates[b].id)?.size===descendants.get(first.id)?.size)b++;
        if(b>a+1)candidates.slice(a,b).sort((x,y)=>(costs?.get(x.id)??0)-(costs?.get(y.id)??0) ||
          (paths?.get(y.id)??0)-(paths?.get(x.id)??0))
          .forEach((t,n)=>{ready[positions[a+n]]=t;});
        a=b;
      }
    }
    i=j;
  }
  return ready;
}

// Policy never creates a team, approves risk, changes the user's scope or cancels a live lease.
function coordination(room:Room) {
  return room.work?.plan.decision?.coordination ?? (room.work ? 'adaptive' : 'shared');
}
export function scheduling(room: Room) {
  return dispatchQueue(room).policy;
}
// Return the ordered queue to the local dispatcher only, never in public views.
export function dispatchQueue(room:Room, paths?:Map<string,number>, costs?:Map<string,number>) {
  const s = room.swarm!;
  const mode = coordination(room);
  const recent = s.feedback?.slice(-4) ?? [];
  const failed = recent.filter((e) => e.state !== 'passed').length;
  const recovered = recent.length >= 2 && recent.slice(-2).every((e) => e.state === 'passed');
  const passed = new Set(s.tasks.filter(t=>t.state==='passed').map(t=>t.id));
  const blockedBy = s.tasks.filter(t=>t.state==='ready' && t.after.some(id=>!passed.has(id))).map(t=>t.id);
  const blocked = new Set(blockedBy);
  const refine = !s.replanRequired && (!failed || recovered) && s.maxAgents>=2;
  const available = orderReady(s, mode === 'adaptive', passed,
    refine ? paths : undefined, refine ? costs : undefined).filter(t=>!blocked.has(t.id));
  const active = s.tasks.filter(t => t.state === 'running');
  const running = active.length;
  const guarded = mode === 'adaptive' && (active.some(t=>t.risk) || (!running && !!available[0]?.risk));
  const wave = active.slice();
  const conflicts = (t: typeof wave[number]) => wave.some(w => (t.owner && t.owner === (w.worker ?? w.owner)) ||
    ((t.kind === 'change' || w.kind === 'change') && t.files.some(f => w.files.includes(f))));
  for (const t of available) {
    if (mode === 'adaptive' && t.risk && wave.length) continue;
    if (!conflicts(t)) wave.push(t);
    if (guarded || wave.length >= s.maxAgents) break;
  }
  const exclusive = mode === 'adaptive' && s.maxAgents > 1 && available.filter(t=>!t.risk).length > 1 &&
    wave.length === 1 && !guarded && !running;
  const retry = mode === 'adaptive' && !!failed && !recovered;
  const serial = mode === 'adaptive' && !!blockedBy.length && available.length + running <= 1;
  const verify = available.length > 0 && available.every((t) => t.kind === 'verify');
  const strategy = s.replanRequired
    ? 'replan'
    : guarded ? 'guarded'
    : retry
      ? 'recovery'
      : exclusive ? 'exclusive'
      : serial
        ? 'chain'
        : verify
          ? 'independent_review'
          : mode === 'central'
            ? 'central'
            : 'parallel';
  const cap = s.replanRequired ? 0 : guarded || serial || exclusive ? 1 : retry ? Math.max(1, s.maxAgents - failed) : s.maxAgents;
  const reason = s.replanRequired
    ? '连续失败，回收空闲成员后由主导者说明策略调整并重新规划'
    : guarded ? '已获批准的风险项单独执行，不与其他任务并发'
    : retry
      ? '失败后集中调度，连续通过两次恢复'
      : exclusive ? '同一写入范围或指定成员，本批串行'
      : serial
        ? '依赖链仅有一个就绪环节'
        : verify
          ? '只派发非作者独立复验'
          : undefined;
  const policy = {
    mode,
    strategy,
    ceiling: s.maxAgents,
    cap,
    suggestedLimit: Math.max(0,Math.min(cap, wave.length)-running),
    failed,
    recovered,
    blockedBy,
    running,
    reason,
    central: mode === 'central' || guarded || retry || serial || !!s.replanRequired,
  };
  return {policy,available};
}
export function feedback(room: Room, t: Swarm['tasks'][number],
  metrics?:{claimWaitMs:number|null;elapsedMs:number|null;tokens:number|null;handoffMs?:number|null}) {
  const s = room.swarm!,
    log = (s.feedback ??= []);
  const row = { task: t.id, state: t.state, at: Date.now(), member: t.worker, kind: t.kind, ...metrics };
  log.push(row);
  if (log.length > 300) log.shift();
  if (coordination(room) === 'adaptive') {
    s.failureStreak = t.state === 'passed' ? 0 : (s.failureStreak ?? 0) + 1;
    if (s.failureStreak >= 2) s.replanRequired = true;
  }
}
export function guidance(room: Room, assessment?: string) {
  const w = room.work;
  if (!w) return;
  if (room.closed || room.control?.pause || room.control?.rethink || w.plan.readOnly) return { strategy: 'hold' };
  if (room.swarm?.replanRequired) return { strategy: 'replan', next: 'replan', reason: scheduling(room).reason };
  const latest = w.repairs?.at(-1);
  if (latest && !latest.retested) {
    const kind = latest.reflection?.category;
    const next = !latest.reflection
      ? 'reflect'
      : kind === 'intent' || kind === 'missing_input'
        ? 'clarify'
        : kind === 'coordination' || kind === 'approach'
          ? 'replan'
          : 'retest';
    return { strategy: 'repair', next, items: latest.items };
  }
  if (room.swarm) return scheduling(room);
  const independent = assessment === 'review_required' || w.plan.needsReview || w.needsIndependent || w.plan.checks.some((_, i) => {
    const id = 'C'+(i+1), t = w.intent?.targets.find(t => t.id===id);
    return t?.review || (!t?.contains && !w.plan.outputs.find(o => o.id===t?.output)?.check &&
      !w.request.calculations?.some(r => r.id===id && (!t || r.artifact===t.output)));
  });
  return {
    strategy: independent ? 'independent_review' : room.members.length > 1 ? 'team' : 'solo',
    ...(independent && room.members.length === 1
      ? { next: w.plan.permissions.delegate ? 'invite' : 'request_permission' }
      : {}),
  };
}
