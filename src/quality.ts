import {activeEvidence,coverage,checkSupport,checkTarget,type Support} from './intent.ts';
import {compute,recordFailure,validateRules,verifyNumbers} from './evidence.ts';
import {blocked,progress,design} from './work.ts';
import {workContract,inspectOutcomes,verifyCoverage,verifyQuote,verifySource,outputDigest,summary} from './outcomes.ts';
import { containsObservation, containsRequired, diagramInventory, diagramReduced, protectDiagram, requiredSettings, lineData } from './content-guard.ts';
// A delivery is a versioned decision. Neither budget nor number of calls is an input.
import { createHash } from 'node:crypto';
import { fileDigest } from './file-digest.ts';
import { join } from 'node:path';
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { assert, digest, field, inside, text } from './spec.ts';
import type { Room } from './team-board.ts';

export type Contract = {
  wish: string; criteria: string[]; files: string[]; baseline: string[]; corrections: string[];correctionIds?:string[];
  preserve: { file: string; contains: string }[];
  expected: { id:string; file:string; contains:string }[];
};
export type Finding = Support & { artifact?:string; dimensions?:string[]; source?:string; excerpt?:string; file?:string; observed?:string; check?:string; id: string; ok: boolean; evidence: string; counterexample: string };
type Review = { member: string; revision: string; findings: Finding[]; at: number; task?: string; attempt?: number };
export type Quality = { contract: Contract; original: string; originals?:Record<string,string|null>; signed?:string; diagrams?:Record<string,{labels:string[];connectors:number}>; history: Review[]; revisions: string[] };
const list = (limit: number, maxItems = 30) => ({type:'array', maxItems, items:{type:'string',maxLength:limit}});
export const qualitySchema = {
  quality:{type:'object',additionalProperties:false,required:['wish','criteria','files'],properties:{
    wish:{type:'string',maxLength:8000},criteria:{...list(500),minItems:1},files:{...list(200,100),minItems:1},
    baseline:list(500),corrections:list(1000),
    expected:{type:'array',maxItems:100,items:{type:'object',additionalProperties:false,
      required:['id','file','contains'],properties:{id:{type:'string',maxLength:8},file:{type:'string',maxLength:200},contains:{type:'string',maxLength:500}}}},
    preserve:{type:'array',maxItems:30,items:{type:'object',additionalProperties:false,
      required:['file','contains'],properties:{file:{type:'string',maxLength:200},contains:{type:'string',maxLength:500}}}},
  }},
  correction:{type:'string',maxLength:1000}, revision:{type:'string',pattern:'^[a-f0-9]{64}$'},
  findings:{type:'array',minItems:1,maxItems:121,items:{type:'object',additionalProperties:false,
    required:['id','ok','evidence','counterexample'],properties:{
      support:{type:'string',enum:['supports','uncertain','contradicts']},
      trial:{type:'object',additionalProperties:false,required:['scenario','effect','result'],properties:{result:{type:'string',maxLength:500},scenario:{type:'string',maxLength:500},effect:{type:'string',maxLength:500}}},
      artifact:{type:'string',maxLength:40},dimensions:{type:'array',items:{type:'string'},maxItems:8},source:{type:'string',maxLength:500},excerpt:{type:'string',maxLength:500},file:{type:'string',maxLength:200},observed:{type:'string',maxLength:500},check:{type:'string',maxLength:64},id:{type:'string',maxLength:8},ok:{type:'boolean'},
      evidence:{type:'string',maxLength:500},counterexample:{type:'string',maxLength:500}}}},
};
function record(value:any, keys:string[]) {
  assert(value && typeof value==='object' && !Array.isArray(value) && Object.keys(value).every(k=>keys.includes(k)), '质量记录存在未知字段');
}
function strings(values:unknown, limit:number, max=30):string[] {
  assert(Array.isArray(values) && values.length<=max && values.every(v=>text(v,limit)) &&
    new Set(values.map(v=>v.trim())).size===values.length,'质量清单为空项、重复或超限');
  return values.slice();
}
export function contract(raw:any):Contract {
  record(raw,Object.keys(qualitySchema.quality.properties));
  const files=strings(raw.files,200,100).map(field).sort();
  const criteria=strings(raw.criteria,500);
  assert(text(raw.wish) && criteria.length && files.length && new Set(files.map(f=>process.platform==='win32'?f.toUpperCase():f)).size===files.length,
    '必须登记原话、逐项目标和明确的成果文件');
  const preserve=raw.preserve===undefined?[]:raw.preserve;
  assert(Array.isArray(preserve) && preserve.length<=30,'保留项格式错误');
  for(const p of preserve) {
    record(p,['file','contains']);
    assert(files.includes(p.file) && text(p.contains,500),'保留项必须指向已声明文件并提供非空文本');
  }
  const expected=raw.expected===undefined?[]:raw.expected;
  assert(Array.isArray(expected) && expected.length<=100,'预期结果格式错误');
  const result={wish:raw.wish,criteria,files,baseline:strings(raw.baseline??[],500),corrections:strings(raw.corrections??[],1000),preserve,expected};
  const items=requirements(result);
  for(const e of expected){
    record(e,['id','file','contains']);
    assert(items.some(i=>i.id===e.id) && files.includes(e.file) && text(e.contains,500),'预期结果必须指向已登记的目标与文件');
  }
  return result;
}
export function requirements(c:Contract) {
  const rows=(prefix:string, values:string[])=>values.map((target,i)=>({id:prefix+(i+1),target}));
  return [{id:'W',target:c.wish},...rows('C',c.criteria),...rows('B',c.baseline),...c.corrections.map((target,i)=>({id:c.correctionIds?.[i]??'U'+(i+1),target})),
    ...rows('P',c.preserve.map(p=>`${p.file} 保留 ${p.contains}`))];
}
// Only declared local files. Keep content out of the board. Missing files are allowed at planning time.
function inspect(project:string,c:Contract,rows:Finding[]=[],outputs=c.files, texts?:Record<string,string>) {
  const settings=outputs.length===1 && lineData(outputs[0]) ? requirements(c)
    .filter(i=>/^[CBU]/.test(i.id) && !c.expected.some(e=>e.id===i.id))
    .flatMap(i=>requiredSettings(i.target).map(contains=>({id:i.id,file:outputs[0],contains}))) : [];
  const expectations=[...c.expected,...settings];
  const diagrams:NonNullable<Quality['diagrams']>={};
  assert((!project && !c.files.length)||realpathSync(project)===project,'项目根目录已改变');
  const missing:string[]=[], regression:string[]=[], unmet:string[]=[];
  const versions=c.files.map(name=>{
    let file=project;
    for (const part of name.split('/')) {
      file=join(file,part);
      const st=lstatSync(file,{throwIfNoEntry:false});
      if(!st){missing.push(name);return [name,null];}
      assert(!st.isSymbolicLink() && inside(project,realpathSync(file)),'拒绝链接输入');
    }
    const stat=lstatSync(file,{bigint:true});
    assert(stat.isFile() && stat.size<=32*1024*1024,'质量核对仅支持不超过 32 MiB 的普通文件');
    const quotes=rows.filter(r=>r.file===name && r.ok);
    const markup=/\.(svg|html?|xhtml)$/i.test(name);
    const collect=texts&&outputs.includes(name)&&/\.(txt|md|csv|tsv)$/i.test(name)&&stat.size<=1024*1024;
    const examine=markup || quotes.length || c.preserve.some(p=>p.file===name) || expectations.some(e=>e.file===name);
    if(!examine && !collect)return [name,fileDigest(file,stat)];
    const bytes=readFileSync(file);
    assert(bytes.length===Number(stat.size),'读取期间文件大小已变化');
    const source=bytes.toString('utf8');
    if(collect && texts)texts[name]=source;
    if(examine){
      if(markup){
        const inventory=diagramInventory(source);
        diagrams[name]={labels:inventory.labels.map(digest),connectors:inventory.connectors};
      }
      c.preserve.forEach((p,i)=>{if(p.file===name && !containsRequired(name,source,p.contains)) regression.push(`P${i+1}`);});
      for(const e of expectations)if(e.file===name && !unmet.includes(e.id) && !containsObservation(name,source,e.contains))unmet.push(e.id);
      for(const row of quotes){
        const observed=row.observed!;
        assert(containsObservation(name,source,observed),`实测引文与成果不符 ${row.id}`);
      }
    }
    return [name,createHash('sha256').update(bytes).digest('hex')];
  });
  return {snapshot:digest([project,versions]),originals:Object.fromEntries(versions),missing,regression,diagrams,unmet};
}
export function validateSources(ids:string[],c:Contract){
  assert(ids.every(id=>requirements(c).some(item=>item.id===id)),'来源要求必须对应已登记的验收项目');
}
export function plan(room:Room,raw:unknown):Quality {
  const c=room.work?workContract(room.work):contract(raw);
  if(room.swarm && !room.work) assert(room.swarm.criteria.every(v=>c.criteria.includes(v)) && room.swarm.files.every(v=>c.files.includes(v)) &&
    c.files.every(v=>room.swarm!.files.includes(v)) && (c.wish===room.swarm.goal || c.criteria.includes(room.swarm.goal)),
    '质量档案须保留蜂群目标、全部标准及相同文件范围');
  if(room.work){
    validateSources(room.work.plan.sources,c);
    validateRules(room.work,requirements(c).map(i=>i.id));
  }
  const {snapshot,originals,missing,diagrams,regression}=inspect(room.project,c);
  assert(!regression.length && !c.preserve.some(p=>missing.includes(p.file)),'保留项必须能在原始文件中核实');
  if(missing.length<c.files.length && (!room.work || !['重新设计','全新','仅参考'].includes(room.work.plan.strategy??'')))
    assert(c.baseline.length || c.preserve.length,'改造已有成果前须登记原有能力或保留项');
  return {contract:c,original:snapshot,originals,diagrams,revisions:[digest(c)],history:[]};
}
export function appendCorrection(room:Room,value:string) {
  const q=room.quality!;
  assert(!room.swarm?.aborted,'已中止的任务不可更正');
  const corrections=[...q.contract.corrections,value];
  if(room.work){
    const ids=room.work.correctionIds??q.contract.corrections.map((_,i)=>'U'+(i+1));
    room.work.correctionIds=[...ids,'U'+(Number(ids.at(-1)?.slice(1)??0)+1)];
    room.work.request.corrections=corrections;
    room.work.plan=design(room.work.request);
    if(room.swarm)room.swarm.criteria=room.work.plan.checks;
  }
  const c=room.work?workContract(room.work):contract({...q.contract,corrections});
  q.contract=c;
  q.revisions.push(digest(c));
  if(room.swarm){
    delete room.swarm.accepted;
    for(const task of room.swarm.tasks) if(task.kind==='verify' && task.state==='passed') task.state='stale';
  }
}
export function delivered(room:Room){
  const q=room.quality;
  if(!q?.signed || room.delivery!=='accepted')return false;
  try {return q.signed===current(room).revision;} catch {return false;}
}
export function qualityBrief(room:Room) {
  return briefWithDelivery(room,delivered(room));
}
function briefWithDelivery(room:Room,valid:boolean) {
  const q=room.quality;
  if(!q) return {status:'unverified',delivered:false};
  return {...(room.work?{work:summary(room.work)}:{}),contract:q.revisions.at(-1),version:q.revisions.length,required:requirements(q.contract).length,
    reviews:q.history.length,independent:!!room.swarm || room.members.length>1,delivered:valid};
}
function current(room:Room,rows:Finding[]=[]) {
  const q=room.quality!;
  assert(q.revisions.at(-1)===digest(q.contract),'质量档案版本不符');
  // A passing check may also depend on inputs outside the delivery files.
  const allFiles=[...new Set([...q.contract.files,...room.topics.filter(t=>t.kind==='check').flatMap(t=>t.files)])].sort();
  const texts:Record<string,string>=Object.create(null);
  const {snapshot,originals,missing,regression,diagrams,unmet}=inspect(room.project,{...q.contract,files:allFiles},rows,q.contract.files,room.work?texts:undefined);
  for(const r of room.work?.request.calculations??[]){
    const file=room.work!.plan.outputs.find(o=>o.id===r.artifact)?.path;
    if(file&&!missing.includes(file)&&!Object.hasOwn(texts,file))regression.push('复算文本超过 1 MiB，请拆分核验');
  }
  const files=Object.fromEntries((room.work?.plan.outputs??[]).filter(o=>o.path&&Object.hasOwn(texts,o.path)).map(o=>[o.id,texts[o.path!]]));
  // Always capture the original before work. A later correction can enable the
  // check but cannot replace the original with the already modified file.
  if(room.work){
    inspectOutcomes(room.work,missing,regression);
    if(room.work.plan.strategy==='原样保留'&&q.contract.files.length &&
      digest([room.project,q.contract.files.map(name=>[name,originals[name]])])!==q.original)regression.push('原始文件已变化');
  }
  if(room.work ? ['原样保留','保留核心'].includes(room.work.plan.strategy??'') : protectDiagram(q.contract))for(const [name,base] of Object.entries(q.diagrams??{})){
    if(diagramReduced(base,diagrams[name]) && !regression.some(id=>q.contract.preserve[Number(id.slice(1))-1]?.file===name))regression.push(name);
  }
  const revision=digest(room.work?[q.revisions.at(-1),snapshot,outputDigest(room.work)]:[q.revisions.at(-1),snapshot]);
  return {revision,missing,regression,unmet,items:requirements(q.contract),...(room.work?{verification:verifyNumbers(room.work,files)}:{})};
}
export function qualityView(room:Room,member:string) {
  const q=room.quality!;
  const at=current(room);
  return {...briefWithDelivery(room,room.delivery==='accepted' && q.signed===at.revision),...at,...(room.control||room.work?{control:progress(room)}:{}),...(room.work?{shared:room.work.shared?.entries,intent:room.work.intent,goals:member===room.members[0]?coverage(room,at.items,activeEvidence(room,at.revision),at.verification?.checked):undefined,plan:room.work.plan,results:room.work.results,calculations:room.work.request.calculations,disputes:room.work.disputes}:{}),files:q.contract.files,original:q.original,expected:q.contract.expected,
    ...(member===room.members[0]?{history:q.history,versions:q.revisions,decisions:room.work?.previous,changes:room.work?.changes,repairs:room.work?.repairs,archives:room.work?.archives,bindings:room.work?.bindings,bindingHistory:room.work?.bindingHistory,phases:room.work?.phases,events:room.control?.events}:{} )};
}
export function validateFindings(rows:any) {
  assert(Array.isArray(rows) && rows.length && rows.length<=121,'缺少验收证据');
  const ids=new Set(), repeated=new Set();
  for(const row of rows){
    record(row,['id','ok','evidence','counterexample','file','artifact','dimensions','source','excerpt','observed','check','support','trial']);
    if(row.dimensions!==undefined)strings(row.dimensions,30,8);
    if(row.excerpt!==undefined)assert(text(row.excerpt,500),'来源摘录无效');
    if(row.source!==undefined)assert(text(row.source,500),'来源无效');
    if(row.artifact!==undefined)assert(text(row.artifact,40)&&!row.file&&!row.check,'成果引文不可混用');
    if(row.ok)assert((text(row.file??row.artifact,200) && text(row.observed,500) && !row.check) ||
      (text(row.check,64) && !row.file && !row.observed),'证据须有成果文件和实测引文，或有效检查编号');
    assert(text(row.id,8) && !ids.has(row.id) && typeof row.ok==='boolean','重复或无效的验收项');
    ids.add(row.id);
    for(const s of [row.evidence,row.counterexample]) assert(text(s,500) && (s.match(/[\p{L}\p{N}]/gu)?.length??0)>=6 && new Set(s.trim()).size>=4 && !/(全部检查通过|没有发现任何问题|每一项均已核验完毕|复核过程未见异常情况|全都符合要求|一切正常|所有检查通过|all checks passed|no issues found)/i.test(s) &&
      !/^(通过|已完成|符合要求|检查通过|没有问题|ok|pass|done|success|n\/a)[\s。.!！]*$/i.test(s.trim()),'须提供具体观察与反例');
    checkSupport(row);
    const key=row.evidence.trim();
    assert(!/^(?:[a-z]?[0-9]*|第[一二三四五六七八九十]+项)?(?:检查|复核|核实|通过|已|全部|没有|正常|完成|异常|问题|记录|完毕|验证|符合|结果|预期|测试|成功|无|均|要求|任务|合格|验收|确认|未见|发现|核验|每一项|过程|情况)+$/iu.test(key.replace(/[^\p{L}\p{N}]/gu,'')), '观察过于笼统');
    assert(key!==row.counterexample.trim() && !repeated.has(key),'不能照抄相同的验收结论');
    repeated.add(key);
  }
}
export function assess(room:Room,member:string,revision:string,findings:Finding[]) {
  const q=room.quality!,at=current(room);
  const signature=(items:Finding[])=>digest(items.map(f=>[f.id,f.ok,f.file??f.artifact,f.observed,f.check,f.evidence.trim(),f.counterexample.trim()]).sort((a,b)=>String(a[0]).localeCompare(String(b[0]))));
  assert(!q.history.some(r=>r.member===member && r.revision!==revision && signature(r.findings)===signature(findings)),'禁止原样复用旧版本证据');
  assert(revision===at.revision,'成果或目标已改变，请按当前版本复验');
  // Evidence is unique across batches as well as within one request. A second
  // topic ID for the same input/definition is still only one measurement.
  const merged=new Map<string,Finding>();
  for(const r of q.history)if(r.revision===revision && r.member===member &&
      (!r.task || room.swarm?.tasks.some(t=>t.id===r.task && t.attempts===r.attempt && t.worker===member && ['running','passed'].includes(t.state))))
    for(const f of r.findings)merged.set(f.id,f);
  for(const f of findings)merged.set(f.id,f);
  const observations=new Set<string>();
  for(const f of merged.values()){
    if(f.ok && !f.id.startsWith('P') && f.id!=='W'){
      const check=room.topics.find(t=>t.id===f.check && t.kind==='check');
      const key=check?digest([check.definition,check.files]):digest([f.file??f.artifact,f.observed?.trim()]);
      assert(!observations.has(key),'不同目标不能反复引用同一条观测或同一个检查');
      observations.add(key);
    }
  }
  const lead=member===room.members[0];
  const task=room.swarm?.tasks.find(t=>t.worker===member && !t.obsolete && t.kind==='verify' && t.state==='running' && t.started);
  if(!lead){
    assert(!room.work?.implementers?.includes(member),'前一阶段实施者不可换岗签署独立验收');
    assert(!room.work || !Object.values(room.work.authors).some(group=>group.includes(member)),'创作成员不能签署独立验收');
    assert(!room.swarm || (task && !task.editors?.includes(member) && task.after.every(id=>
      !room.swarm!.tasks.find(t=>t.id===id)?.editors?.includes(member))), '必须在独立验证任务中提交本人证据');
    assert(!room.entries.some(e=>e.topic==='work.'+member),'实施成员不能签署独立意图验收');
  }
  assert(findings.every(f=>at.items.some(i=>i.id===f.id)),'验收项不属于当前档案');
  assert(!lead || findings.length===at.items.length,'组长验收缺少原话、基线、目标或更正项');
  if(findings.every(f=>f.ok))assert(!at.missing.length && !at.regression.length && !at.unmet.length,'文件缺失、目标未实现或原有能力退化');
  for(const f of findings.filter(f=>f.ok)){
    if(room.work){
      checkTarget(room.work,f);
      verifySource(room.work,f);
      const rule=room.work.request.calculations?.find(r=>r.id===f.id);
      if(rule&&at.verification?.checked.includes(f.id)){
        const output=room.work.plan.outputs.find(o=>o.id===rule.artifact)!;
        assert((output.path?f.file===output.path:f.artifact===rule.artifact)&&f.observed?.normalize('NFKC').includes(rule.pattern.replace('{value}',compute(rule)).normalize('NFKC')),'引文需直接包含已复算的结论');
      }
    }
    if(f.artifact){
      assert(room.work,'本单未登记内联成果');
      verifyQuote(room.work,f,task?.files);
    } else if(f.file){
      assert(/[\p{L}\p{N}]/u.test(f.observed!) && !/[=:：]\s*$/.test(f.observed!) &&
        !/^(true|false|ok|success|pass|done|通过|打开成功|正常)$/i.test(f.observed!.trim()),'引文应包含具体实测值');
      const expected=q.contract.expected.filter(e=>e.id===f.id);
      if(!expected.length && /^[CBU]/.test(f.id) && lineData(f.file)){
        const required=requiredSettings(at.items.find(i=>i.id===f.id)!.target);
        assert(!required.length || required.includes(f.observed!.trim()),'必须引用本项要求的完整字段和值');
      }
      if(expected.length)assert(expected.some(e=>e.file===f.file && f.observed!.includes(e.contains)),'目标必须引用对应预期值');
      assert(q.contract.files.includes(f.file) && (!task || task.files.includes(f.file)),'实测文件不在授权范围');
      if(f.id.startsWith('P')){
        const p=q.contract.preserve[Number(f.id.slice(1))-1];
        assert(f.file===p.file && f.observed!.includes(p.contains),'保留项引文不匹配');
      }
    } else {
      const topic=room.topics.find(t=>t.kind==='check' && t.id===f.check);
      assert(topic && topic.files.some(v=>q.contract.files.includes(v)&&(!task||task.files.includes(v))) &&
        room.entries.some(e=>e.topic===f.check && e.state==='passed'),'未找到与成果有关的有效检查');
    }
  }
  assert(current(room,findings).revision===revision,'验收期间成果变化');
  const failed=findings.filter(f=>!f.ok&&f.support!=='uncertain').map(f=>f.id);
  const errors=at.verification?.failures??[];
  if(room.work){
    const repair=room.work.repairs?.at(-1);
    if(errors.length||failed.length){
      recordFailure(room,revision,errors.length?'calculation':'finding',[...new Set([...failed,...errors.map(e=>e.id)])],errors);
    }else if(repair&&!repair.retested&&lead){
      assert(repair.reflection,'请先记录失败原因、调整方式和回归检查');
      assert(revision!==repair.revision || (repair.kind==='finding'&&repair.reflection.category==='evidence'),'请先修正成果或依据并按新版复验');
      if(repair.kind==='calculation')for(const rule of room.work.request.calculations??[]){
        if(!repair.items.includes(rule.id)||!room.work.plan.outputs.some(o=>o.id===rule.artifact&&!o.path))continue;
        const original=repair.snapshots?.[rule.artifact];
        assert(repair.refinements?.some(r=>r.id===rule.id&&r.to===rule.pattern)||
          (original?digest(room.work.results[rule.artifact]??null)!==original:digest(room.work.results)!==repair.baseline),'计算失败后需要更正结果');
      }
      repair.candidate=revision;
    }
  }
  q.history.push({member,revision,findings,at:Date.now(),...(task?{task:task.id,attempt:task.attempts}:{})});
  return {state:errors.length||failed.length?'needs_rework':'recorded',revision,delivered:false,...(errors.length?{errors}:{})};
}
type GateResult =
  | {state:'verified';revision:string;independent:boolean;assurance?:'self_review'|'independent_review'}
  | {state:'blocked'|'context_incomplete'|'source_conflict'|'shared_pending'|'knowledge_changed'|'needs_rework'|
      'missing_coverage'|'quality_regression'|'insufficient_evidence'|'stale'|'review_required'|'verification_required'|'semantic_pending';
      revision?:never;reason?:string;items?:string[]|{key:string;state:string}[];independent?:boolean;errors?:ReturnType<typeof verifyNumbers>['failures'];
      checks?:string[];files?:string[];outputs?:string[];next?:'reflect'|'retest'};
export function gate(room:Room,checks:{topic:string;state:string}[]):GateResult {
  if(blocked(room))return {state:'blocked',reason:'已暂停或尚未重新确认执行范围'};
  const q=room.quality;
  if(!q)return {state:'context_incomplete',reason:'缺少质量档案，不能确认交付'};
  if(room.work?.disputes?.some(d=>!d.chosen))return {state:'source_conflict',reason:'登记材料存在未核实的冲突'};
  const pending=room.work?.shared?.entries.filter(e=>e.status!=='current');
  if(pending?.length)return {state:'shared_pending',items:pending.map(e=>e.id),reason:'请核对争议或过期的本单事实和决策'};
  const invalid=room.work?.bindings?.filter(b=>b.state!=='found');
  if(invalid?.length)return {state:'knowledge_changed',items:invalid.map(b=>({key:b.key,state:b.state}))};
  const at=current(room);
  const errors=at.verification?.failures??[],repair=room.work?.repairs?.at(-1);
  if(errors.length||repair&&!repair.retested&&repair.candidate!==at.revision)return {state:'needs_rework',errors,items:repair?.items,next:repair&&!repair.reflection?'reflect':'retest'};
  if(at.missing.length)return {state:'missing_coverage',files:at.missing};
  if(at.unmet.length)return {state:'missing_coverage',items:at.unmet};
  if(at.regression.length)return {state:'quality_regression',items:at.regression};
  if(checks.some(e=>e.topic.startsWith('work.') && ['failed','expired','stale'].includes(e.state)))return {state:'needs_rework',reason:'成员工作存在失败、超时或失效记录'};
  const outstanding=room.topics.filter(t=>t.kind==='check' && !checks.some(e=>e.topic===t.id && e.state==='passed'));
  if(outstanding.length)return {state:'insufficient_evidence',checks:outstanding.map(t=>t.id)};
  const lead=room.members[0];
  const currentReviews=q.history.filter(r=>r.revision===at.revision);
  if(!currentReviews.length && q.history.length)return {state:'stale',reason:'目标或成果版本变化，须重新验收'};
  const latest=activeEvidence(room,at.revision);
  const failed=[...latest.values()].filter(f=>!f.ok&&f.support!=='uncertain');
  if(failed.length)return {state:'needs_rework',items:failed.map(f=>f.id)};
  const uncertain=[...latest.values()].filter(f=>f.support==='uncertain');
  if(uncertain.length)return {state:'semantic_pending',items:[...new Set(uncertain.map(f=>f.id))],reason:'验收者仍存疑，请补足证据或复核'};
  if(room.work){const issue=verifyCoverage(room,latest);if(issue)return issue;}
  const independent=!!room.swarm || room.members.length>1;
  if(at.verification?.required.length&&!independent)return {state:'verification_required',outputs:at.verification.required,reason:'定量结论需要登记算式或独立复核'};
  if(independent&&room.work){
    const w=room.work;
    const needed=at.verification?.required??[];
    const outputs=needed.filter(id=>{
      const o=w.plan.outputs.find(o=>o.id===id)!;
      return ![...latest].some(([key,f])=>!key.startsWith(lead+'/')&&f.ok&&(o.path?f.file===o.path:f.artifact===id));
    });
    if(outputs.length)return {state:'verification_required',outputs,reason:'独立验收需覆盖未经复算的成果'};
  }
  const gaps=at.items.filter(i=>!latest.has(`${lead}/${i.id}`) || (independent && !room.members.slice(1).some(m=>{
    const row=latest.get(`${m}/${i.id}`),owner=latest.get(`${lead}/${i.id}`);
    return row && (!room.work?.plan.sources.includes(i.id)||!!(row.source&&row.excerpt)) && row.evidence.trim()!==owner?.evidence.trim() && !room.entries.some(e=>e.topic===`work.${m}`);
  })));
  if(gaps.length)return {state:'insufficient_evidence',items:gaps.map(i=>i.id),independent};
  if(room.work?.intent){
    const goals=coverage(room,at.items,latest,at.verification?.checked);
    const missing=goals.filter(g=>g.state!=='supported');
    if(missing.length){
      const reviewOnly=missing.every(g=>g.state==='review_required');
      return {state:reviewOnly?'review_required':'semantic_pending',items:missing.map(g=>g.id),reason:reviewOnly
        ? '要求独立判断的目标不能凭作者自评签收。请由非作者按原话复核，未获授权时保留待验。'
        : '逐项说明引文如何支持目标并声明 support；W 提供 trial（result 必须来自本次实测引文）或实际检查。存疑不得签收，独立复核须使用非作者证据'};
    }
  }
  if(repair&&!repair.retested&&repair.candidate===at.revision)repair.retested=at.revision;
  return {state:'verified',revision:at.revision,independent,...(room.work?.intent?{assurance:independent?'independent_review':'self_review'}:{})};
}
