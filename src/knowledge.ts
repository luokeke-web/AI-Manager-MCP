import {randomUUID} from 'node:crypto';
import {release} from 'node:os';
import type {DatabaseSync} from 'node:sqlite';
import pkg from '../package.json' with {type:'json'};
import {assert,digest,text} from './spec.ts';
import {checkpointState,fingerprint,type Room} from './team-board.ts';
import {gate} from './quality.ts';
import {checkSwarm} from './swarm.ts';
import type {Work} from './work.ts';

type Key={scope:string;domain:string;key:string};
export type Binding=Key & {version:string;state:string;expires?:number;origin?:string;trust?:string;at?:number};
const index=(k:Key)=>digest(['approved-knowledge-v8',k.scope,k.domain,k.key]);
const day=86_400_000;
function lookup(db:DatabaseSync,k:Key){
  const row=db.prepare('SELECT note,at FROM knowledge WHERE revision=?').get(index(k));
  if(!row)return {state:'missing' as const};
  const at=Number(row.at),version=digest([index(k),at,row.note]);
  let data;
  try{data=JSON.parse(String(row.note));}catch{return {state:'invalid' as const,version};}
  if(!text(data?.value,1000)||!Number.isSafeInteger(at)||at<0||at>Date.now()||
    (data.ttlDays!==undefined&&(!Number.isInteger(data.ttlDays)||data.ttlDays<1||data.ttlDays>3650)))return {state:'invalid' as const,version};
  const expires=data.ttlDays===undefined?data.validUntil:at+data.ttlDays*day;
  if(expires!==undefined&&!Number.isSafeInteger(expires))return {state:'invalid' as const,version};
  if(expires!==undefined&&expires<=Date.now())return {state:'expired' as const,expires,version};
  // Old retested notes were allowed to contain an arbitrary, unrelated assertion.
  // Keep them readable, but never infer proof from an old label alone.
  const retested=data.trust==='retested'&&data.proof?.valueHash===digest(data.value)&&data.proof?.retested&&data.lesson;
  const trust=retested?'retested':data.origin&&data.trust==='attributed'?'attributed':'reported';
  const origin=data.trust==='retested'&&!retested?'旧版经验，需重新核实':data.origin??'未提供出处';
  return {state:'found' as const,value:data.value,origin,trust,at,expires,ttlDays:data.ttlDays,version,
    ...(retested?{lesson:data.lesson,proof:data.proof,reportedOrigin:data.reportedOrigin}:{})};
}
export function refresh(db:DatabaseSync,w:Work){
  for(const b of w.bindings??[]){
    const current=lookup(db,b);
    if(current.state!=='found')b.state=current.state;
    else if(current.version!==b.version || (b.trust && b.trust!==current.trust))b.state='changed';
    // Do not silently reinstate a previously invalidated basis (e.g. clock rollback).
    else if(!b.state)b.state='found';
  }
}

// A repair marker is not a certificate. Check the current delivery gate, including
// independent review, then find the actual failure and subsequent lead observation.
function retest(room:Room|undefined,w:Work,lesson:string,value:string){
  const repair=w.repairs?.findLast(r=>r.revision===lesson);
  assert(room?.work===w && room.quality && repair?.reflection && (repair.retested||repair.candidate) && repair.items.length,'经验提取需要当前工单已复验的失败记录');
  assert(!w.archives?.some(a=>a.at>=repair.at),'目标已换版，不能沿用原失败项的复验记录');
  if(room.swarm)checkSwarm(room);
  const checks=room.entries.map(e=>{
    if(e.state!=='passed')return e;
    const topic=room.topics.find(t=>t.id===e.topic);
    return topic&&fingerprint(room.project,topic)===e.revision?e:{...e,state:'stale'};
  });
  const verdict=gate(room,checks);
  assert(verdict.state==='verified' && repair.retested && verdict.revision===repair.retested,'复验未通过、依据已失效或成果已变化');
  const history=room.quality.history;
  const passed=history.findLastIndex(r=>r.member===room.members[0]&&r.revision===repair.retested);
  const review=history[passed];
  const failedCalculations=repair.failures??(repair.kind==='calculation'?w.request.calculations:undefined);
  const failures=history.slice(0,passed).filter(r=>r.revision===lesson&&r.at>=repair.at)
    .flatMap(r=>r.findings).filter(f=>!f.ok || failedCalculations?.some(c=>c.id===f.id));
  assert(review&&repair.items.every(id=>failures.some(f=>f.id===id)&&review.findings.some(f=>f.id===id&&f.ok)),
    '没有覆盖原失败项的后续复验证据');
  // Only the exact, validated observation on a failed item inherits its provenance.
  // A user-authored paraphrase remains a regular note.
  const hit=review.findings.find(f=>repair.items.includes(f.id)&&f.ok&&f.observed===value&&
    failures.some(original=>original.id===f.id&&(!original.artifact||original.artifact===f.artifact)&&
      (!original.file||original.file===f.file)));
  if(!hit)return;
  return {lesson:repair.reflection,proof:{failure:lesson,retested:repair.retested,item:hit.id,at:review.at,
    evidenceHash:digest(hit),valueHash:digest(value)}};
}
export function knowledge(db:DatabaseSync,w:Work,op:string,k:any,room?:Room){
  const {domain,scope,key,value,confirmation,ttlDays,origin,lesson}=k;
  assert(w.plan.domains.includes(domain),'知识领域与当前任务不一致');
  const prior=lookup(db,k);
  if(op==='recall')return prior;
  if(op==='bind'){
    const others=(w.bindings??[]).filter(b=>index(b)!==index(k));
    const previous=w.bindings?.find(b=>index(b)===index(k));
    if(room?.control?.pause||room?.control?.rethink||w.plan.readOnly)
      assert(previous&&previous.state!=='found','暂停或只读时仅可核对已失效的原有关联');
    if(k.release){
      assert(previous&&text(k.release,500),'没有关联此依据或缺少解除理由');
      w.bindings=others;
    }else{
      assert(prior.state==='found'&&prior.version===k.version,'知识已失效或变更，请重新核查');
      assert(others.length<30,'本单关联的依据过多');
      w.bindings=[...others,{domain,scope,key,state:'found',version:k.version,origin:prior.origin,trust:prior.trust,expires:prior.expires,at:prior.at}];
    }
    (w.bindingHistory??=[]).push({domain,scope,key,at:Date.now(),action:k.release?'release':'bind',reason:k.release,version:k.release?previous!.version:k.version});
    return {state:k.release?'released':'bound',delivered:false};
  }
  if((op!=='forget'||k.version!==undefined)&&prior.version!==k.version)return {state:'conflict',version:prior.version,previous:prior.state};
  if(op==='forget')return {removed:!!db.prepare('DELETE FROM knowledge WHERE revision=?').run(index(k)).changes};
  assert(op==='remember'&&text(confirmation,500)&&text(value,1000),'保存需明确的用户授权和知识内容');
  assert((origin===undefined||text(origin,500))&&(ttlDays===undefined||Number.isInteger(ttlDays)&&ttlDays>=1&&ttlDays<=3650),'知识出处或有效期无效');
  const verified=lesson?retest(room,w,lesson,value):undefined;
  const trust=verified?'retested':origin?'attributed':'reported';
  // Keep the old key and digest formula for existing bindings. Every new write,
  // including delete/recreate in the same millisecond, gets its own generation.
  const at=Date.now();
  // Editing the wording without a new TTL cannot silently turn a time-limited
  // authorization into a permanent one. Renewal requires an explicit duration.
  const validUntil=ttlDays===undefined?prior.expires:undefined;
  assert(validUntil===undefined||validUntil>at,'知识授权已到期，请核实后明确新的有效期');
  const note=JSON.stringify({generation:randomUUID(),value,confirmation,ttlDays,validUntil,trust,...verified,
    origin:verified?'复验记录 '+verified.proof.retested:origin,...(verified&&origin?{reportedOrigin:origin}:{})});
  db.prepare('INSERT OR REPLACE INTO knowledge(revision,at,note) VALUES(?,?,?)').run(index(k),at,note);
  return {state:'saved',version:digest([index(k),at,note]),trust,...(lesson?{lessonApplied:!!verified}:{}),
    ...(lesson&&!verified?{reason:'内容未逐字对应失败项复验观测，仅按普通知识保存'}:{})};
}

// Snapshot only the declared project inputs and non-secret runtime characteristics.
// No environment values, file contents, credentials or absolute paths go in the receipt.
type Snapshot={environment:string;files:Record<string,string>;work:string};
type Checkpoint=NonNullable<Room['checkpoint']>&{context?:Snapshot};
function environment(){
  const {locale,timeZone}=Intl.DateTimeFormat().resolvedOptions();
  return digest([pkg.version,process.version,process.platform,process.arch,release(),locale,timeZone,process.env.NODE_ENV]);
}
function extraFiles(room:Room){
  const keys=new Set([...room.quality?.contract.files??[],...room.topics.filter(t=>t.kind==='check').flatMap(t=>t.files)]);
  return [...keys].filter(f=>!Object.hasOwn(room.checkpoint!.versions,f));
}
function fileVersion(room:Room,file:string){
  try{return fingerprint(room.project,{id:'input',kind:'check',files:[file],definition:'handoff-input-v1',notify:[]});}
  catch(e){return (e as NodeJS.ErrnoException).code==='ENOENT'?'missing':'unreadable';}
}
function workSnapshot(w:Work){
  // Rechecking invalidates old reviews without changing the checkpointed task itself.
  const {recheckId:_,...plan}=w.plan as Work['plan']&{recheckId?:string};
  return digest([plan,w.results,w.disputes,w.request.calculations,...(w.intent?[w.intent]:[]),...(w.shared?[w.shared.entries]:[])]);
}
export function stampCheckpoint(room:Room){
  if(!room.work||!room.checkpoint)return;
  const saved:Checkpoint=room.checkpoint;
  saved.context={environment:environment(),work:workSnapshot(room.work),files:Object.fromEntries(extraFiles(room).map(f=>[f,fileVersion(room,f)]))};
}
export function handoffReview(room:Room){
  const checkpoint=checkpointState(room)!;
  if(!room.work)return checkpoint;
  const saved=(room.checkpoint as Checkpoint).context;
  const changed=new Set(checkpoint.changed);
  for(const file of new Set([...Object.keys(saved?.files??{}),...extraFiles(room)])){
    const current=fileVersion(room,file);
    if(current==='unreadable'||current!==saved?.files[file])changed.add(file);
  }
  const environmentChanged=!saved||saved.environment!==environment();
  const workChanged=!!saved&&saved.work!==workSnapshot(room.work);
  const knowledgeChanged=(room.work.bindings??[]).filter(b=>b.state!=='found').map(({scope,domain,key,state,expires})=>({scope,domain,key,state,expires}));
  return {...checkpoint,changed:[...changed],environmentChanged,workChanged,knowledgeChanged,
    recheck:!!(changed.size||environmentChanged||workChanged||knowledgeChanged.length)};
}
export function assertResumeReady(room:Room){
  if(!room.work)return;
  assert(!room.work.bindings?.some(b=>b.state!=='found'),'请先核实并重新绑定或解除过时知识依据');
  if(room.checkpoint)assert(!handoffReview(room).recheck,'交接文件、任务内容或环境已变化，请核对后更新交接摘要再恢复');
}
