import {intent} from './intent.ts';
import {assert,digest,text} from './spec.ts';
import {design,type Work,type Request} from './work.ts';
import {containsObservation} from './content-guard.ts';
import type {Contract,Finding} from './quality.ts';
import type {Room} from './team-board.ts';

export function newWork(request:Request):Work{
  const plan=design(request);
  return {request:structuredClone(request),intent:intent(request),plan,results:{},authors:{}};
}
export function workContract(w:Work):Contract{
  const p=w.plan;
  const preserve=p.outputs.flatMap(o=>o.path?(o.keep??[]).map(contains=>({file:o.path!,contains})):[]);
  const baseline=[...w.request.baseline??[]];
  for(const o of p.outputs)if(!o.path){
    for(const part of o.keep??[]){
      assert(o.original?.includes(part),'指定保留内容必须出现在原稿中');
      baseline.push(o.id+' 保留 '+part);
    }
    if(o.original && !['全新','重新设计','仅参考'].includes(p.strategy??'')){
      assert(p.strategy==='原样保留'||w.request.baseline?.length||o.keep?.length,'改写原稿请说明必须保留的关键信息');
      if(p.strategy==='原样保留')baseline.push(o.id+' 保持原文');
    }
  }
  const c={wish:p.wish,criteria:p.checks,files:p.outputs.flatMap(o=>o.path?[o.path]:[]).sort(),baseline,corrections:p.corrections,...(w.correctionIds?{correctionIds:w.correctionIds}:{}),preserve,expected:[]};
  assert(1+c.criteria.length+c.baseline.length+c.corrections.length+preserve.length<=121,'验收项超过单次容量，请按阶段组织');
  return c;
}
export function workScope(w:Work){return w.plan.outputs.map(o=>o.path??'out.'+o.id)}
export function summary(w:Work){
  const {mode,routing,strategy,needsReview,effort,domains}=w.plan;
  return {mode,routing,strategy,needsReview,effort,domains,submitted:Object.keys(w.results)};
}
export function submitResult(room:Room,member:string,result:{id:string;content:string}){
  const w=room.work!, {id,content}=result;
  assert(!room.swarm?.aborted&&!room.swarm?.accepted,'已停止接收成果');
  const o=w.plan.outputs.find(o=>o.id===id);
  assert(o&&!o.path,'仅接受已登记的内联成果');
  if(room.swarm){
    assert(room.swarm.tasks.some(t=>t.started && !t.obsolete && t.worker===member && t.state==='running' && t.kind==='change' && t.files.includes('out.'+id)),'须先认领相应成果的创作任务');
  }else assert(member===room.members[0] || room.entries.some(e=>e.topic==='work.'+member&&e.state==='running'),'请先认领本人分工');
  if(w.results[id]===content)return {state:'unchanged',id,delivered:false};
  const versions=w.versions??=[];
  versions.push({at:Date.now(),id,author:member,hash:digest(content),content});
  if(versions.length>48)versions.shift();
  w.results[id]=content;
  w.authors[id]=[...new Set([...(w.authors[id]??[]),member])];
  return {state:'recorded',id,delivered:false};
}
export function inspectOutcomes(w:Work,missing:string[],regression:string[]){
  for(const o of w.plan.outputs){
    if(o.path)continue;
    const value=w.results[o.id];
    if(!value)missing.push(o.id);
    else if((o.keep??[]).some(v=>!value.includes(v))|| (o.original && w.plan.strategy==='原样保留'&&value!==o.original))regression.push(o.id);
  }
}
export function verifyQuote(w:Work,f:Finding,scope?:string[]){
  const key=f.artifact!;
  assert(w.plan.outputs.some(o=>o.id===key&&!o.path)&&(!scope||scope.includes('out.'+key)),'引文超出已登记成果范围');
  assert(text(f.observed,500)&&/[\p{L}\p{N}]/u.test(f.observed)&&containsObservation('',w.results[key]??'',f.observed),'实测引文与本版成果不符');
}
export function verifySource(w:Work,f:Finding){
  if(f.source||f.excerpt){
    assert(f.source && w.plan.references.includes(f.source),'引用的资料未登记');
    assert(!w.disputes?.some(d=>d.chosen&&d.chosen!==f.source&&[d.left,d.right].includes(f.source!)),'引用的资料已在冲突核查中被排除');
    assert(text(f.excerpt,500)&&f.excerpt.trim()!==f.source.trim()&&/[\p{L}\p{N}]/u.test(f.excerpt)&&f.source.includes(f.excerpt),'资料摘录必须能在登记材料中定位');
  }
}
export function verifyCoverage(room:Room,latest:Map<string,Finding>):{state:'insufficient_evidence'|'review_required';items?:string[];reason?:string;outputs?:string[]}|undefined{
  const w=room.work!,p=w.plan;
  const rows=[...latest].filter(([k])=>k.startsWith(room.members[0]+'/')).map(([,f])=>f);
  const outputs=p.outputs.filter(o=>!rows.some(f=>o.check ? f.check===o.check : o.path ? f.file===o.path || room.topics.some(t=>t.id===f.check&&t.files.includes(o.path!)) : f.artifact===o.id)).map(o=>o.id);
  if(outputs.length)return {state:'insufficient_evidence',outputs};
  const items=p.sources.filter(id=>!rows.some(f=>f.id===id && f.source && f.excerpt && f.ok));
  if(items.length)return {state:'insufficient_evidence',items,reason:'需要来源的目标须逐项对应已登记资料和摘录'};
  if((p.needsReview||w.needsIndependent)&&room.members.length===1)return {state:'review_required',reason:'该任务需要独立复核，保留待复核成果和当前版本'};
}
export function outputDigest(w:Work){return digest([w.plan,...(w.intent?[w.intent]:[]),...(w.shared?[w.shared.entries]:[]),w.results,w.authors,w.previous?.length??0,...(w.request.calculations?[w.request.calculations]:[]),...(w.bindingHistory?[w.bindings,w.bindingHistory]:[]),...(w.disputes?[w.disputes]:[])]);}
