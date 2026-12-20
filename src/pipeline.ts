// Local trusted JSON only. No command interpolation, persistent state, host actions
// or permits to skip final verification. All tests are named by the caller.
import { tmpdir } from 'node:os';
import { join, dirname, basename } from 'node:path';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, unlinkSync, writeFileSync, readdirSync } from 'node:fs';
import { inside } from './source-core.mjs';
import { createHash } from 'node:crypto';
import { assert, digest, field, readSource } from './spec.ts';
import { localDirectory } from './source-core.mjs';
import { inspectSections } from './sections.ts';
import { verify } from './batch.ts';

const hash=(s:string)=>createHash('sha256').update(s).digest('hex');
const key=(s:unknown)=>typeof s==='string' && /^[0-9a-f]{64}$/.test(s);
const id=(s:unknown)=>typeof s==='string' && /^[A-Za-z][A-Za-z0-9_-]{0,39}$/.test(s);
const levels=['rules','project','task','progress','detail'];
function object(x:any,names?:string[]){
  assert(x && typeof x==='object' && !Array.isArray(x) && Object.getPrototypeOf(x)===Object.prototype &&
    (!names || Object.keys(x).every(k=>names.includes(k))),'模板或操作字段无效');
}
function list(items:any,max:number,valid:(item:any)=>unknown):string[]{
  assert(Array.isArray(items) && items.length<=max && new Set(items).size===items.length && items.every(valid),'列表重复、超限或依赖未声明');
  return items;
}
function checkMap(m:any){object(m);assert(Object.entries(m).every(([k,h])=>id(k)&&key(h)),'版本映射无效');}
type Step={id:string;tests:string[];inputs:string[];after:string[];layers:string[]};

// Exercise the forward and reverse file plan in a fresh private tree only.
// Never load project code, write to either input tree or follow a link.
function rehearse(project:string, prior:string, release:any, after:Map<string,string>){
  const base=localDirectory(prior);
  assert(project!==base,'演练须使用不同的基线目录');
  const added=new Set(list(release.added,192,field));
  const paths=[...after.keys()].sort();
  const before=new Map<string,string>();
  assert([...added].every(f=>after.has(f)) && key(release.previousDigest),'基线声明不完整');
  for(const path of paths){
    const s=readSource(base,path);
    if(added.has(path))assert(s===undefined,'新增文件已存在于基线 '+path);
    else {assert(s!==undefined,'缺少原始文件 '+path);before.set(path,s!);}
  }
  const fingerprint=(sources:Map<string,string>)=>digest([...sources].map(([f,s])=>[f,hash(s)]));
  assert(fingerprint(before)===release.previousDigest,'基线目录与已核实的发行版本不一致');
  const previous=JSON.parse(before.get('package.json')!);
  const next=JSON.parse(after.get('package.json')!);
  assert(previous.version===release.previousVersion && previous.name===next.name &&
    digest(previous.dependencies??{})===digest(next.dependencies??{}),'版本、名称或运行依赖变化，需单独核实');
  const changed=paths.filter(f=>before.get(f)!==after.get(f));
  const parent=realpathSync(tmpdir());
  assert(!inside(base,parent) && !inside(project,parent),'临时目录不能位于输入树内');
  const scratch=mkdtempSync(join(parent,'aim-rehearsal-'));
  const write=(f:string,body:string)=>{
    const path=join(scratch,f);mkdirSync(dirname(path),{recursive:true});
    writeFileSync(path,body,{flag:'wx',mode:0o600});
  };
  const matches=(tree:Map<string,string>)=>paths.every(f=>readSource(scratch,f)===tree.get(f));
  try{
    for(const [f,s] of before)write(f,s);
    assert(matches(before),'基线副本不一致');
    for(const f of changed){
      if(before.has(f))unlinkSync(join(scratch,f));
      write(f,after.get(f)!);
    }
    assert(matches(after),'演练升级核验失败');
    for(const f of [...changed].reverse()){
      unlinkSync(join(scratch,f));if(before.has(f))write(f,before.get(f)!);
    }
    assert(matches(before),'演练回退核验失败');
    assert(localDirectory(prior)===base && paths.every(f=>readSource(base,f)===before.get(f)),'演练期间基线已变化');
    return {previous:previous.version,candidate:next.version,original:before.size,installed:after.size,changed,
      candidateDigest:fingerprint(new Map(paths.map(f=>[f,after.get(f)!]))),restored:true};
  }finally{
    assert(dirname(scratch)===parent && realpathSync(scratch)===scratch && basename(scratch).startsWith('aim-rehearsal-'),'临时目录已变');
    rmSync(scratch,{recursive:true});
  }
}

export function pipeline(request:any){
  const begin=performance.now(),cpu=process.cpuUsage();
  object(request,['project','template','templateRef','mode','pin','since','known','measure','prior','onFailure']);
  const {mode,pin,since,known={},measure=false,templateRef}=request;
  let t=request.template;
  // A gate needs explicit approval of both the template and the entire preview.
  // A template alone may never change the caller's fail-fast policy.
  const gate=mode==='gate', collect=request.onFailure==='independent';
  assert(request.onFailure===undefined || (collect && mode==='full' && since===undefined),'仅完整验证可显式收集独立分支');
  assert((gate || mode==='rehearse')?typeof request.prior==='string':request.prior===undefined,'仅演练可指定基线目录');
  assert(['preview','impact','full','rehearse','gate'].includes(mode) && typeof measure==='boolean' &&
    (pin===undefined || (mode!=='preview' && key(pin))),'模式、采样或版本锁无效');
  const project=localDirectory(request.project);
  let refBytes=0;
  if(templateRef!==undefined){
    object(templateRef,['file','sha256']);
    assert(t===undefined && key(templateRef.sha256) && field(templateRef.file).endsWith('.json'),'仅支持明确核准摘要的本地 JSON 模板');
    const source=readSource(project,templateRef.file);
    assert(source!==undefined && hash(source)===templateRef.sha256,'模板摘要不匹配');
    refBytes=Buffer.byteLength(source);t=JSON.parse(source);
  }
  object(t,['version','name','packageVersion','inputs','layers','stages','expected','release']);
  assert(t.version===1 && id(t.name) && Array.isArray(t.stages) && t.stages.length && t.stages.length<=12,'需要 v1 模板和 1 至 12 个阶段');
  const shared=new Set(list(t.inputs===undefined?[]:t.inputs,160,field));
  if(templateRef)shared.add(templateRef.file);
  const expected=t.expected===undefined?{}:t.expected;
  object(expected);
  for(const [f,k] of Object.entries(expected)){
    assert(key(k),'预期文件摘要无效');shared.add(field(f));
  }
  if(t.packageVersion!==undefined){
    assert(typeof t.packageVersion==='string' && /^\d+\.\d+\.\d+$/.test(t.packageVersion),'发布版本无效');shared.add('package.json');
  }
  const layers=t.layers===undefined?[]:t.layers;
  assert(Array.isArray(layers) && layers.length<=12,'分层资料过多');
  const sections=layers.map((l:any)=>{
    object(l,['id','level','queries','dependsOn','maxBytes']);
    const {level,...section}=l;assert(levels.includes(level),'未知资料层');return section;
  });
  const names=new Set<string>(),paths=new Set(shared),allTests=new Set<string>();
  const steps:Step[]=t.stages.map((s:any)=>{
    object(s,['id','inputs','tests','after','layers']);
    assert(id(s.id) && !names.has(s.id),'无效或重复的阶段编号');
    const {inputs=[],after=[],layers:uses=[]}=s;
    list(inputs,160,field);list(after,12,n=>names.has(n));list(uses,12,n=>layers.some((l:any)=>l.id===n));
    const tests=list(s.tests,64,f=>field(f) && /\.(test|spec)\.[cm]?[jt]s$/.test(f));
    assert(tests.length && tests.every(f=>!allTests.has(f)),'阶段需要不重复的测试文件');
    tests.forEach(f=>allTests.add(f));names.add(s.id);
    for(const p of [...tests,...inputs])paths.add(p);
    return {id:s.id,tests,inputs,after,layers:uses};
  });
  assert(allTests.size<=64 && paths.size<=192,'计划输入或测试总数超限');
  const inventoryMatches=()=>{
    const inventory=readdirSync(join(project,'tests')).filter(f=>/\.(test|spec)\.[cm]?[jt]s$/.test(f)).map(f=>'tests/'+f);
    return inventory.length===allTests.size && inventory.every(f=>allTests.has(f));
  };
  if(t.release!==undefined){
    object(t.release,['added','previousDigest','previousVersion']);
    assert(t.packageVersion && t.name==='managerRelease','发布模板须标明版本');
    assert(inventoryMatches(),'发布清单与实际测试文件不一致');
  }
  if(gate)assert(t.release && templateRef && key(pin) && since===undefined,'联合验证须使用已核准的发行模板、预检锁及原目录');
  if(collect)assert(!t.release && t.stages.every((s:any)=>Object.hasOwn(s,'after')),
    '收集独立分支须逐项明确声明 after，发行流程仍遇错即停');
  if(mode==='rehearse')assert(t.release && !measure && !since,'演练需要发行模板，不混用差量或采样');
  checkMap(known);
  if(since!==undefined){
    object(since,['plan','versions']);assert(key(since.plan),'需要有效的对照计划');checkMap(since.versions);
  }
  const sources=new Map<string,string>(),hashes=new Map<string,string>();
  let reads=templateRef?1:0,bytes=refBytes;
  function load(f:string){
    const s=readSource(project,f);assert(s!==undefined,'缺少输入 '+f);
    reads++;bytes+=Buffer.byteLength(s);return s;
  }
  function read(_project:string,f:string){
    if(!sources.has(f)){
      const s=load(f);sources.set(f,s);hashes.set(f,hash(s));
    }
    return sources.get(f)!;
  }
  for(const f of paths)read(project,f);
  const views=sections.length?inspectSections(project,sections,read):[];
  const layerKeys=new Map(views.map(row=>[row.id,'key' in row?row.key:null]));
  if(templateRef)assert(hashes.get(templateRef.file)===templateRef.sha256,'模板已变');
  const mismatch=Object.entries(expected).filter(([p,k])=>hashes.get(p)!==k).map(([p])=>p);
  if(t.packageVersion!==undefined && JSON.parse(sources.get('package.json')!).version!==t.packageVersion)mismatch.push('package.json');
  // A source used by a global layer affects every stage. An unused layer is
  // conservative too; omitting a layer binding must never lose its change.
  const globalLayers=layers.filter((l:any)=>['rules','project','task'].includes(l.level)||!steps.some(s=>s.layers.includes(l.id)));
  const keys=(ps:string[])=>ps.map(f=>hashes.get(f));
  const plan=digest(['pipeline-v1',project,process.version,process.platform,process.arch,t]);
  const common=digest([plan,keys([...shared]),globalLayers.map((l:any)=>layerKeys.get(l.id))]);
  const versions=new Map<string,string>();
  for(const s of steps)versions.set(s.id,digest([common,s.id,keys([...s.tests,...s.inputs]),s.layers.map(n=>layerKeys.get(n)),s.after.map(n=>versions.get(n))]));
  const lock=digest([plan,[...hashes], [...versions]]);
  const full=mode==='full'||gate,diff=since?.plan===plan && steps.every(s=>Object.hasOwn(since.versions,s.id));
  const affected=steps.filter(s=>!diff || since.versions[s.id]!==versions.get(s.id)).map(s=>s.id);
  const selected=steps.filter(s=>mode!=='impact' || affected.includes(s.id));
  const results:any[]=[];
  const blocked:{id:string;by:string[]}[]=[],unavailable=new Set<string>();
  let rehearsal:ReturnType<typeof rehearse>|undefined;
  let unsuccessful:'failed'|'incomplete'|undefined;
  const valid=()=>{
    try {
      if(localDirectory(request.project)!==project || (t.release && !inventoryMatches()))return false;
      for(const [f,h] of hashes)if(hash(load(f))!==h)return false;
      return true;
    }catch{return false;}
  };
  function result(state:string){
    const ok=state==='rehearsed'||state==='preview'||state==='passed'||state==='partial'||state==='unchanged';
    const used=process.cpuUsage(cpu);
    const complete=measure && results.length>0 && results.every(s=>s.workers?.complete);
    return {state,ok,fullPassed:state==='passed'&&full,delivered:false,
      ...(ok?{pin:lock,affected,sections:views.map((row,i)=>known[row.id]===layerKeys.get(row.id)?
        {id:row.id,unchanged:true}:{level:layers[i].level,...row})}:{}),
      ...(state==='passed'&&full?{baseline:{plan,versions:Object.fromEntries(versions)}}:{}),
      ...(mismatch.length?{mismatch}:{}),...(rehearsal?{rehearsal}:{}),
      ...(collect?{blocked}:{}),stages:results,remaining:selected.slice(results.length+blocked.length).map(s=>s.id),
      omitted:steps.filter(s=>!selected.includes(s)).map(s=>s.id),
      usage:{elapsedMs:Math.round(performance.now()-begin),coordinatorCpuUs:used.user+used.system,
        coordinatorRssBytes:process.memoryUsage().rss,workerCpuUs:complete?results.reduce((n,r)=>n+r.workers.cpuUs,0):null,
        maxSingleWorkerRssBytes:complete?Math.max(...results.map(r=>r.workers.maxSingleRssBytes)):null,
        files:hashes.size,reads,bytes,modelRequests:null}};
  }
  if(mismatch.length)return result('mismatch');
  if([...layerKeys.values()].some(k=>!k))return result('truncated');
  if(pin!==undefined && pin!==lock)return result('stale');
  if(!valid())return result('changed');
  if(mode==='preview')return result('preview');
  if(mode==='rehearse' || gate){
    rehearsal=rehearse(project,request.prior,t.release,sources);
    if(!valid())return result('changed');
    if(!gate)return result('rehearsed');
  }
  // The verified post-state is also the next pre-state. No intervening async
  // operation or external action occurs between these synchronous boundaries.
  for(const s of selected){
    const by=s.after.filter(parent=>unavailable.has(parent));
    if(by.length){blocked.push({id:s.id,by});unavailable.add(s.id);continue;}
    const r=verify(project,s.tests,read,measure);
    const state=!valid()?'changed':r.failed || r.cancelled || r.reason?'failed':
      r.skipped || r.todo?'incomplete':!r.ok || !r.tests || r.tests!==r.passed?'failed':'passed';
    const {ok,...summary}=r;
    results.push({id:s.id,state,...summary});
    if(state==='passed')continue;
    // Collect only complete test-level failures or skips. No retries, no
    // continuation across cancellation, runner failure or input drift.
    const counts=[r.passed,r.failed,r.skipped,r.todo,r.cancelled];
    if(!collect || state==='changed' || r.reason || r.cancelled ||
       !counts.every(n=>Number.isSafeInteger(n) && n>=0) || !r.tests ||
       r.tests!==counts.reduce((a,b)=>a+b,0) || !(r.failed || r.skipped || r.todo))return result(state);
    unavailable.add(s.id);
    if(state==='failed' || !unsuccessful)unsuccessful=state;
  }
  if(unsuccessful)return result(unsuccessful);
  return result(full?'passed':selected.length?'partial':'unchanged');
}
