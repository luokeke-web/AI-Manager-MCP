// A local, explicitly invoked validation chain. No command language, MCP test
// execution, model calls, service control or persistence of evidence.
import { createHash } from 'node:crypto';
import { assert, digest, field, readSource } from './spec.ts';
import { localDirectory } from './source-core.mjs';
import { inspectSections } from './sections.ts';
import { batch } from './batch.ts';

type Stage={id:string;tests:string[];inputs?:string[];after?:string[]};
type Plan={project:string;stages:Stage[];inputs?:string[];sections?:any[];expected?:Record<string,string>};
type Options={mode:'preview'|'run';pin?:string;resume?:boolean};
type Passed={key:string;tests:number};
const keyPattern=/^[a-f0-9]{64}$/;
function record(o:any,names:string[]){
  assert(o && typeof o==='object' && !Array.isArray(o) && Object.keys(o).every(k=>names.includes(k)),
    '计划包含未知字段或非对象，禁止传入命令、回执或环境参数');
}
function paths(items:unknown):string[]{
  assert(Array.isArray(items) && items.length<=96,'文件列表格式或长度错误');
  return items.map(x=>field(x));
}
const fileHash=(s:string)=>createHash('sha256').update(s).digest('hex');
function validate(plan:Plan){
  record(plan,['project','stages','inputs','sections','expected']);
  const project=localDirectory(plan.project);
  assert(Array.isArray(plan.stages) && plan.stages.length>0 && plan.stages.length<=8,'需要 1 至 8 个测试阶段');
  const common=paths(plan.inputs===undefined?[]:plan.inputs),names=new Set<string>();
  const expected=plan.expected===undefined?{}:plan.expected;
  assert(expected && typeof expected==='object' && !Array.isArray(expected),'expected 需为文件摘要映射');
  for(const [p,k] of Object.entries(expected)){
    assert(typeof k==='string' && keyPattern.test(k),'需要完整小写 SHA-256');common.push(field(p));
  }
  const files=new Set(common);let count=0;
  const stages=plan.stages.map(s=>{
    record(s,['id','tests','inputs','after']);
    const {id,after=[],inputs=[]}=s;
    assert(typeof id==='string' && /^[a-zA-Z][a-zA-Z0-9_-]{0,39}$/.test(id) && !names.has(id),'阶段编号无效或重复');
    assert(Array.isArray(after) && new Set(after).size===after.length && after.every(x=>names.has(x)),'阶段只能依赖已声明的前序阶段');
    const tests=paths(s.tests),local=paths(inputs);
    assert(tests.length && (count+=tests.length)<=64 && tests.every(p=>/\.(test|spec)\.[cm]?[jt]s$/.test(p)),'需要明确指定 1 至 64 个受信任的 Node 测试文件');
    for(const path of [...tests,...local])files.add(path);
    names.add(id);return {id,after,tests:[...new Set(tests)],inputs:local};
  });
  assert(files.size<=96,'最多 96 个计划输入');
  return {project,expected,stages,common,files};
}

// Only this object can retain successful prefixes from an interrupted attempt.
// Exported keys select a view, never a permission to skip work. A normal run is fresh.
export function runner(raw:Plan){
  const plan=structuredClone(raw),{project,expected,stages,common,files}=validate(plan);
  const passed=new Map<string,Passed>();
  let interrupted=false;
  const reset=()=>{passed.clear();interrupted=false;};
  function snapshot(){
    assert(localDirectory(plan.project)===project,'项目路径已变');
    const source=new Map<string,string>();
    const read=(root:string,p:string)=>{
      if(!source.has(p)){
        const value=readSource(root,p);assert(value!==undefined,'缺少计划输入 '+p);source.set(p,value);
      }
      return source.get(p);
    };
    for(const file of files)read(project,file);
    const sections=plan.sections===undefined?[]:inspectSections(project,plan.sections,read);
    const keys=sections.map((s,i)=>'unchanged' in s?plan.sections![i].ifKey:s.key);
    assert(source.size<=120,'工作集文件过多');
    const hashes=new Map([...source].map(([p,s])=>[p,fileHash(s)]));
    const mismatch=Object.entries(expected).filter(([p,k])=>hashes.get(p)!==k).map(([p])=>p);
    const fingerprint=(ps:string[])=>ps.map(p=>[p,hashes.get(p)]);
    const global=digest(['cycle-v1',project,process.version,process.platform,process.arch,keys,fingerprint(common)]);
    const versions=new Map<string,string>();
    for(const s of stages)versions.set(s.id,digest([global,s,fingerprint([...s.inputs,...s.tests]),s.after.map(id=>versions.get(id))]));
    const pin=digest([global,[...versions],expected]);
    return {sections,complete:keys.every(Boolean),pin,versions,mismatch,filesRead:source.size};
  }
  function execute(options:Options){
    record(options,['mode','pin','resume']);
    const {mode,pin,resume}=options;
    assert(mode==='preview'||mode==='run','需明确 preview 或 run');
    assert(pin===undefined || (mode==='run' && typeof pin==='string' && keyPattern.test(pin)),'版本锁无效');
    assert(resume===undefined || (resume===true && mode==='run' && pin!==undefined && interrupted),'仅本实例中断后，重新预检并带当前 pin 才能续跑');
    const then=performance.now(),cpu=process.cpuUsage(),initial=snapshot();
    const results:any[]=[];
    let executed=0,reused=0,skipped=0;
    function result(state:string){
      const delta=process.cpuUsage(cpu);
      const ok=state==='passed'||state==='preview';
      return {state,ok,delivered:false,executed,reused,skipped,filesRead:initial.filesRead,
        ...(ok?{pin:initial.pin}:{}),...(initial.mismatch.length?{mismatch:initial.mismatch}:{}),
        ...(initial.sections.length && (mode==='preview' || !['stale','changed'].includes(state))?{sections:initial.sections}:{}),
        stages:results,remaining:stages.slice(results.length).map(s=>s.id),
        usage:{elapsedMs:Math.round(performance.now()-then),coordinatorCpuUs:delta.user+delta.system,
          coordinatorRssBytes:process.memoryUsage().rss,modelRequests:null}};
    }
    if(!initial.complete || initial.mismatch.length || (pin!==undefined && pin!==initial.pin)){
      reset();return result(!initial.complete?'truncated':initial.mismatch.length?'mismatch':'stale');
    }
    if(mode==='preview')return result('preview');
    if(!resume)reset();
    const current=()=>{try{const s=snapshot();return s.complete && !s.mismatch.length && s.pin===initial.pin;}catch{return false;}};
    const reran=new Set<string>();
    for(const s of stages){
      const key=initial.versions.get(s.id)!,prior=passed.get(s.id);
      if(resume && prior?.key===key && !s.after.some(id=>reran.has(id))){
        results.push({id:s.id,state:'reused',tests:prior.tests});reused++;continue;
      }
      passed.delete(s.id);reran.add(s.id);
      // Invalidate descendants now, even if this attempt stops before they
      // are reached and a later edit restores the previous input bytes.
      const invalid=new Set([s.id]);
      for(const child of stages)if(child.after.some(id=>invalid.has(id))){
        invalid.add(child.id);passed.delete(child.id);
      }
      // A previous stage must not replace a later executable or its inputs.
      if(!current()){reset();return result('changed');}
      const r=batch('verify',{project,tests:s.tests}) as any;executed++;
      const valid=current();
      const n=(r.skipped??0)+(r.todo??0);skipped+=n;
      const state=!valid?'changed':r.failed || r.cancelled || r.reason?'failed':n?'incomplete':
        r.ok && r.tests===r.passed && r.passed>0?'passed':'failed';
      results.push({id:s.id,state,tests:r.tests,passed:r.passed,failed:r.failed,cancelled:r.cancelled,skipped:r.skipped,todo:r.todo,
        elapsedMs:r.durationMs,...(r.failures?.length?{failures:r.failures}:{}),...(r.reason?{reason:r.reason}:{})});
      if(state!=='passed'){
        if(!valid)reset();else interrupted=true;
        return result(state);
      }
      passed.set(s.id,{key,tests:r.tests});
    }
    reset();return result(current()?'passed':'changed');
  }
  return {reset,run(options:Options){try{return execute(options);}catch(e){reset();throw e;}}};
}
export function cycle(input:Plan & Omit<Options,'resume'>){
  const {mode,pin,...plan}=input;
  return runner(plan).run({mode,pin});
}
