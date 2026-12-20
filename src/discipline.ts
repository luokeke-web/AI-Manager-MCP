import {intent} from './intent.ts';
import {assertResumeReady} from './knowledge.ts';
import {assert,digest,field} from './spec.ts';
import {validateRules} from './evidence.ts';
import {plan as qualityPlan,requirements,validateSources,qualityView} from './quality.ts';
import {blocked,progress,design,type Decision,type Request} from './work.ts';
import {makeSwarm,stopReservations} from './swarm.ts';
import {workScope} from './outcomes.ts';
import type {Room} from './team-board.ts';

export function hold(room:Room,op:'pause'|'amend',note:string){
  const c=room.control??={events:[]};
  if(op==='pause')c.pause=note;
  else c.rethink=true;
  c.events.push({op,note,at:Date.now()});
  stopReservations(room);
  if(op==='amend'){
    for(const t of room.swarm?.tasks??[])if(t.state==='ready')t.state='review';
    for(const e of room.entries)if(e.state==='passed'&& !e.topic.startsWith('work.'))e.state='stale';
  }
}
export function control(room:Room,a:any){
  const {op,note}=a;
  assert(!room.swarm?.aborted,'已中止的工作不可继续');
  if(op==='pause')hold(room,op,note);
  else {
    const now=progress(room);
    assert(now.revision===a.revision,'决策或更正已变化，请先核对最新状态');
    const c=room.control??={events:[]};
    const idle=!now.waiting.length && !room.swarm?.tasks.some(t=>t.state==='running') &&
      !room.entries.some(e=>e.topic!=='work.lead' && e.state==='running');
    if(op==='resume'){
      assert(c.pause&&!c.rethink,'未暂停或尚未根据更正重新判断');
      assert(idle,'先核实在途工作与回收回执');
      assertResumeReady(room);
      delete c.pause;
    } else {
      const w=room.work, d:Decision=structuredClone(a.decision);
      assert(w,'重判需要通用工作单');
      const change=a.change;
      const q=room.quality!;
      const request:Request={...w.request,decision:d};
      if(change){
        assert(c.rethink&&change.basis===now.basis,'范围调整必须关联本次最新用户更正');
        assert(idle&&d.action==='execute','清理在途任务并确认新执行范围后再换版');
        const {basis,reason,supersedes=[],checks=[],...updates}=change;
        const prior=q.contract.corrections;
        const ids=w.correctionIds??prior.map((_,i)=>'U'+(i+1));
        assert(supersedes.every((id:string)=>ids.slice(0,-1).includes(id)),'只能撤销已被用户替代的旧更正');
        request.corrections=prior.filter((_,i)=>!supersedes.includes(ids[i]));
        w.correctionIds=ids.filter(id=>!supersedes.includes(id));
        assert(updates.criteria.length&&updates.outputs.length,'新版须保留可验证目标和成果');
        (w.archives??=[]).push({basis,reason,at:Date.now(),request:w.request,results:w.results,authors:w.authors});
        if(w.intent?.targets.length)assert(updates.targets?.length,'换版须明确重建原话目标映射');
        Object.assign(request,updates,{wish:d.goal,calculations:updates.calculations??[]});
        w.intent=intent(request,w.intent??intent(w.request),basis);
        if(w.disputes){
          w.archives.at(-1)!.disputes=w.disputes;
          w.disputes=w.disputes.filter(d=>[d.left,d.right].some(s=>request.references?.includes(s)));
        }
        w.results={};w.authors={};
      }else if(a.calculations){
        for(const rule of w.request.calculations??[]){
          const next=a.calculations.find((r:any)=>r.id===rule.id);
          if(next&&digest(next)===digest(rule))continue;
          const failure=w.repairs?.at(-1);
          if(failure&&!failure.failures&&failure.kind==='calculation'){
            const original=qualityView(room,room.members[0]);
            if(original.revision===failure.revision)failure.failures=original.verification?.failures;
          }
          const matches=failure?.failures?.find(f=>f.id===rule.id);
          // A disambiguation must match a real mixed result, never change the arithmetic or the artifact.
          assert(next&&failure&&!failure.retested&&failure.reflection?.category==='evidence'&&
            matches&&matches.actual.includes(matches.expected)&&matches.actual.some(v=>v!==matches.expected)&&
            !failure.refinements?.some(r=>r.id===rule.id)&&d.review==='independent'&&d.action==='execute'&&
            next.pattern.includes(rule.pattern)&&next.pattern!==rule.pattern&&next.artifact===rule.artifact&&
            digest([next.inputs,next.formula])===digest([rule.inputs,rule.formula]),'不可静默移除复算要求，仅可复盘冲突后收窄定位并独立复验');
          (failure.refinements??=[]).push({id:rule.id,from:rule.pattern,to:next.pattern,at:Date.now()});
        }
        request.calculations=a.calculations;
      }
      if(room.swarm?.replanRequired&&!change&&d.action==='execute'){
        const before=w.plan.decision!;
        const strategy=(v:Decision)=>digest([v.coordination,v.parallel,v.stages,v.tools,v.specialists,v.mode,v.review]);
        assert(d.reason&&d.reason.trim()!==before.reason?.trim()&&strategy(d)!==strategy(before),'连续失败后须说明新的重判依据，并实质调整阶段、工具或协作策略');
        room.swarm.failureStreak=0;delete room.swarm.replanRequired;
      }
      const plan=design(request);
      if(!change)for(const id of w.plan.sources)assert(plan.readOnly||plan.sources.includes(id),'不能静默删除已约定的来源检查');
      if(w.plan.needsReview&&!plan.needsReview)assert(plan.readOnly,'不能静默取消已要求的独立复核');
      if(plan.readOnly){
        d.sources=[...new Set([...w.plan.sources,...plan.sources])];
        if(w.plan.needsReview)d.review='independent';
      }else{
        assert(idle,'先核实在途工作与回收回执');
        const switching=!!room.swarm!==!!d.parallel || (room.members.length>1&&!d.delegation);
        if(switching||change)endPhase(room,!!d.delegation,!!d.parallel);
      }
      if(w.plan.decision)(w.previous??=[]).push(w.plan.decision);
      w.request=request;
      w.plan=design(request);
      if(change){
        const retiredFiles=q.contract.files.filter(f=>!workScope(w).includes(f));
        const obsolete=room.topics.filter(t=>t.kind==='check'&&t.files.some(f=>retiredFiles.includes(f))&&!w.plan.outputs.some(o=>o.check===t.id||t.files.includes(o.path!)));
        room.topics=room.topics.filter(t=>!obsolete.includes(t));
        room.entries=room.entries.filter(e=>!obsolete.some(t=>t.id===e.topic));
        for(const check of change.checks??[]){
          assert(/^[\p{L}\p{N}][\p{L}\p{N}_.:-]*$/u.test(check.id)&&!check.id.startsWith('work.')&&!['constructor','prototype'].includes(check.id)&&!room.topics.some(t=>t.id===check.id)&&room.topics.length<100,'检查编号无效、重复或超限');
          const files=check.files.map(field);
          assert(files.length&&files.every((f:string)=>w.plan.outputs.some(o=>o.path===f)),'新版检查须绑定已授权的新成果文件');
          room.topics.push({id:check.id,kind:'check',definition:check.definition,files,notify:['lead']});
        }
        validateOutputs(room);
        const updated=qualityPlan(room,request);
        const sameFiles=digest(updated.contract.files)===digest(q.contract.files);
        if(!sameFiles){
          for(const file of updated.contract.files.filter(f=>q.contract.files.includes(f))){
            assert(q.originals&&Object.hasOwn(q.originals,file),'旧版任务缺少单文件基线，请保留原范围');
            updated.originals![file]=q.originals[file];
            if(q.diagrams?.[file])updated.diagrams![file]=q.diagrams[file];
          }
          q.originals=updated.originals;q.diagrams=updated.diagrams;
          q.original=digest([room.project,updated.contract.files.map(f=>[f,q.originals![f]])]);
        }
        const lines=(c:typeof q.contract)=>requirements(c).map(i=>i.target);
        const before=lines(q.contract),after=lines(updated.contract);
        (w.changes??=[]).push({basis:change.basis,reason:change.reason,at:Date.now(),removed:before.filter(x=>!after.includes(x)),
          added:after.filter(x=>!before.includes(x)),retired:w.archives!.at(-1)!.request.outputs!.map(o=>o.path??o.id).filter(x=>!w.plan.outputs.some(o=>(o.path??o.id)===x))});
        q.contract=updated.contract;q.revisions.push(...updated.revisions);
        for(const e of room.entries)if(!e.topic.startsWith('work.'))e.state='stale';
      }
      validateSources(w.plan.sources,q.contract);
      validateRules(w,requirements(q.contract).map(i=>i.id));
      if(!plan.readOnly&&d.parallel){
        room.swarm??=pool(room,d.parallel);
        room.swarm.maxAgents=d.parallel;
      }
      if(room.swarm){
        delete room.swarm.accepted;
        for(const t of room.swarm.tasks)if(t.kind==='verify'&&t.state==='passed')t.state='stale';
      }
      if(plan.readOnly)stopReservations(room);
      delete c.rethink;
    }
    c.events.push({op,note:note??a.decision.goal,at:Date.now()});
  }
  return {...progress(room),...(a.change?{diff:room.work?.changes?.at(-1)}:{}),delivered:false};
}
export function pool(room:Room,maxAgents:number){
  const w=room.work!;
  return {...makeSwarm({goal:'按原话完成已登记成果',criteria:['逐项复核'],files:workScope(w),maxAgents}),goal:w.plan.wish,criteria:w.plan.checks};
}
export function guard(room:Room,a:any){
  if(!blocked(room))return;
  if(['checkpoint','lookup','recall','bind','send','ack','abort','amend'].includes(a.op))return;
  if(a.op==='dispatch'&&!a.tasks)return; // only close_agent is permitted in dispatch
  if(a.op==='finish'&&!a.ok&&!a.takeNext&&!a.closeAfter)return;
  if(a.op==='close'&&room.swarm?.aborted)return;
  assert(false,'已暂停、只读或待重新判断，禁止执行、续领与交付');
}

export function validateOutputs(room:Room){
  const w=room.work!;
  assert(room.project||!w.plan.outputs.some(o=>o.path),'文件成果需要本单项目目录');
      for(const o of w.plan.outputs){
        if(o.check||['image','slides','video','audio','code'].includes(o.kind)||/\.(pdf|xlsx|pptx|docx|png|jpe?g|mp4|gif|webp)$/i.test(o.path??''))
          assert(o.check && room.topics.some(t=>t.kind==='check'&&t.id===o.check&&t.files.includes(o.path!)),'媒体、代码及二进制成果须登记真实的检查');
      }
}
// Changing organisation never transfers a lease or reuses a previous participant's identity.
function endPhase(room:Room,keepMembers:boolean,parallel:boolean){
  const w=room.work!,s=room.swarm;
  const participants=room.members.slice(1);
  const worked=room.entries.some(e=>e.owner!=='lead')||s?.tasks.some(t=>t.attempts>0);
  if(worked)w.needsIndependent=true;
  const authors=room.entries.filter(e=>e.topic.startsWith('work.')&&e.owner!=='lead').map(e=>e.owner);
  const editors=s?.tasks.flatMap(t=>[...t.editors??[],...(t.kind==='change'&&t.worker?[t.worker]:[])])??[];
  w.implementers=[...new Set([...w.implementers??[],...authors,...editors,...Object.values(w.authors).flat()])];
  if(s||participants.length){
    (w.phases??=[]).push({at:Date.now(),members:participants,routes:s?.routes,feedback:s?.feedback,tasks:s?.tasks.map(({id,goal,kind,state,attempts,editors,worker,note})=>({id,goal,kind,state,attempts,editors,worker,note})),entries:room.entries.filter(e=>e.owner!=='lead').map(({topic,state,owner})=>({topic,state,owner}))});
  }
  delete room.swarm;
  if(!keepMembers){
    (w.retired??=[]).push(...participants);
    room.members=['lead'];
    for(const t of room.topics){if(t.owner&&t.owner!=='lead')delete t.owner;t.notify=t.notify.filter(m=>m==='lead');}
  }
  room.entries=room.entries.filter(e=>e.owner==='lead');
  room.topics=room.topics.filter(t=>t.kind!=='work'||t.id==='work.lead');
  if(!parallel&&keepMembers)for(const member of participants)room.topics.push({id:'work.'+member,owner:member,kind:'work',files:[],definition:'本阶段获准的成员工作',notify:['lead']});
}
