import {assert,field,text,digest} from './spec.ts';
import type {Calculation,Repair} from './evidence.ts';
import type {Room} from './team-board.ts';
// Optional prompts for reflection. None is a classifier, assignment or pass condition.
export const dimensions=['意图一致性','完整性','正确性','专业性','实用性','一致性','风险控制','用户体验'];
export type Pack={id:string;role:string;duty:string;method?:string;tools?:string[]};


const str=(maxLength=500)=>({type:'string',minLength:1,maxLength});
const list=(items:object,maxItems=20)=>({type:'array',maxItems,items});
const shape=(required:string[],properties:object)=>({type:'object',additionalProperties:false,required,properties});
const choice=(...values:string[])=>({type:'string',enum:values});
const pack=shape(['id','role','duty'],{id:str(40),role:str(80),duty:str(),method:str(),tools:list(str(80),16)});
const output=shape(['id','kind'],{id:str(40),kind:str(80),path:str(200),original:str(12000),keep:list(str(),12),check:str(64)});
// The lead describes its understanding in context. Nothing here interprets words in the request.
const decision=shape(['goal','action'],{
  goal:str(2000),action:choice('reply','clarify','read','execute'),confirmed:list(str()),assumptions:list(str()),unknowns:list(str()),
  reason:str(1000),mode:str(80),stages:list(str()),specialists:list(pack),tools:list(str(80)),
  effort:choice('medium','high','xhigh','max'),review:choice('independent','self'),sources:list(str(8),121),
  coordination:choice('central','shared','adaptive'),delegation:str(1000),parallel:{type:'integer',minimum:1,maximum:6},
});
const targets=list(shape(['id','output','quote'],{id:str(8),output:str(40),quote:str(),contains:str(),review:choice('independent')}),30);
const revisions=list(str(1000),30);
const operands=list(str(36),32),formula=list(str(8),96);
const calculations=list(shape(['id','artifact','pattern','inputs','formula'],{id:str(8),artifact:str(40),pattern:str(120),inputs:operands,formula}),30);
const strategy=choice('原样保留','保留核心','允许精简','重新设计','仅参考','全新','只读');
export const workSchema={
  decision,calculations,
  entry:shape(['id','kind','value','source','reason'],{id:str(64),kind:choice('fact','decision'),value:str(1000),source:str(),reason:str(),previous:str(64),dependsOn:list(str(64),16),status:choice('current','disputed')}),
  dispute:shape(['left','right','reason'],{left:str(500),right:str(500),reason:str(500),chosen:str(500)}),
  reflection:shape(['cause','strategy','test'],{category:choice('intent','approach','missing_input','evidence','tool','coordination','calculation','other'),cause:str(),strategy:str(),test:str()}),
  change:shape(['basis','reason','criteria','outputs'],{basis:str(8),reason:str(),targets,checks:list(shape(['id','definition','files'],{id:str(64),definition:str(),files:list(str(200),12)}),12),criteria:list(str(),30),outputs:list(output,12),constraints:list(str()),baseline:list(str()),strategy,calculations,audience:str(),supersedes:list(str(8),30),references:list(str(),30)}),
  work:shape(['wish'],{wish:str(8000),decision,targets,criteria:list(str(),30),baseline:list(str()),corrections:revisions,
    constraints:list(str()),references:list(str(),30),audience:str(),strategy,calculations,
    domains:list(str(40)),outputs:list(output,12)}),
  result:shape(['id','content'],{id:str(40),content:str(32000)}),
  knowledge:shape(['scope','domain','key'],{scope:str(80),domain:str(40),key:str(80),version:str(64),origin:str(500),lesson:str(64),release:str(500),value:str(1000),confirmation:str(500),ttlDays:{type:'integer',minimum:1,maximum:3650}}),
};
// One schema for stdin and MCP; nested extension objects cannot carry executable options.
export function validateShape(v:any,s:any){
  if(s.type==='object'){
    assert(v && typeof v==='object' && !Array.isArray(v) && s.required.every((k:string)=>Object.hasOwn(v,k)) && Object.keys(v).every(k=>Object.hasOwn(s.properties,k)),'通用任务缺少必要字段或包含未知字段');
    for(const k of Object.keys(v))validateShape(v[k],s.properties[k]);
  }else if(s.type==='array'){
    assert(Array.isArray(v) && v.length<=s.maxItems && (s===revisions || s===operands || s===formula || new Set(v.map(x=>typeof x==='string'?x.trim():JSON.stringify(x))).size===v.length),'清单重复或超限');
    for(const item of v)validateShape(item,s.items);
  }else if(s.type==='integer')assert(Number.isInteger(v) && v>=s.minimum && v<=s.maximum,'整数超出范围');
  else assert(text(v,s.maxLength) && (!s.enum || s.enum.includes(v)),'无效文本或不支持的选项');
}
export type Output={id:string;kind:string;path?:string;original?:string;keep?:string[];check?:string};
export type Decision={goal:string;action:'reply'|'clarify'|'read'|'execute';confirmed?:string[];assumptions?:string[];unknowns?:string[];
  reason?:string;mode?:string;stages?:string[];specialists?:Pack[];tools?:string[];effort?:string;review?:string;sources?:string[];
  coordination?:'central'|'shared'|'adaptive';delegation?:string;parallel?:number};
export type Request={targets?:import('./intent.ts').Target[];calculations?:Calculation[];wish:string;decision?:Decision;criteria?:string[];constraints?:string[];baseline?:string[];corrections?:string[];audience?:string;
  references?:string[];strategy?:string;domains?:string[];outputs?:Output[]};
const identifier=(s:string)=>/^[\p{L}\p{N}][\p{L}\p{N}_-]{0,39}$/u.test(s) && !['constructor','prototype'].includes(s);
const unique=(list:string[])=>[...new Set(list)];
export function design(req:Request){
  validateShape(req,workSchema.work);
  const d=req.decision, action=d?.action, execute=action==='execute';
  const roles=d?.specialists??[],outputs=req.outputs??[];
  assert(roles.every(p=>identifier(p.id)) && unique(roles.map(p=>p.id)).length===roles.length,'能力编号重复或无效');
  assert(!execute || req.strategy!=='只读','只读范围不允许执行');
  assert(!d?.delegation || execute,'对话和只读阶段不派单');
  assert(!d?.coordination||d.parallel,'协作调度模式需指定已授权的并发上限');
  assert(!d?.parallel || d.delegation,'并行分工须说明委派授权');
  assert(outputs.every(o=>identifier(o.id)&&!(o.path&&o.original)&&(!o.check||o.path)&&(o.path||!['image','video','slides','audio','code'].includes(o.kind))) &&
    unique(outputs.map(o=>o.id.toLowerCase())).length===outputs.length,'成果编号无效或重复，媒体、代码须绑定实际成果路径，原稿和路径不能同时提交');
  const scope=outputs.map(o=>(o.path?field(o.path):'out.'+o.id).toLowerCase());
  assert(unique(scope).length===scope.length,'成果路径或内联编号重复');
  const checks=unique([...(req.criteria??[]),...(req.constraints??[]),...(req.audience?['适合使用对象：'+req.audience]:[])]);
  return {wish:req.wish,corrections:req.corrections??[],audience:req.audience,constraints:req.constraints??[],references:req.references??[],
    routing:action??'awaiting_understanding',decision:d,mode:d?.mode,strategy:req.strategy,readOnly:!execute,needsReview:d?.review==='independent',
    roles,outputs,effort:d?.effort,stages:d?.stages??[],checks,dimensions,sources:d?.sources??[],domains:req.domains??[],
    tools:unique([...(d?.tools??[]),...roles.flatMap(p=>p.tools??[])]),
    permissions:{external:false,delegate:execute&&!!d?.delegation,scheduled:false}};
}
export type Work={shared?:import('./shared.ts').Shared;intent?:import('./intent.ts').Intent;request:Request;plan:ReturnType<typeof design>;results:Record<string,string>;authors:Record<string,string[]>;
  correctionIds?:string[]; changes?:{basis:string;reason:string;at:number;removed:string[];added:string[];retired:string[]}[];
  repairs?:Repair[];archives?:{disputes?:Work['disputes'];request:Request;results:Record<string,string>;authors:Record<string,string[]>;reason:string;basis:string;at:number}[];
  disputes?:{left:string;right:string;reason:string;at:number;chosen?:string;resolution?:string}[];
  bindings?:import('./knowledge.ts').Binding[];bindingHistory?:{domain:string;scope:string;key:string;at:number;version?:string;action:string;reason?:string}[];
  versions?:{at:number;id:string;author:string;hash:string;content?:string}[]; implementers?:string[];
  previous?:Decision[];phases?:any[];retired?:string[];needsIndependent?:boolean};

export type Control={pause?:string;rethink?:boolean;events:{op:string;at:number;note:string}[]};
export function blocked(room:Room){
  return !!(room.control?.pause || room.control?.rethink || room.work?.plan.readOnly);
}
export function progress(room:Room){
  const c=room.control, p=room.work?.plan, s=room.swarm;
  const state=room.closed?'closed':s?.aborted?'aborted':c?.pause?'paused':c?.rethink?'reconsider':p?.readOnly?p.routing:'active';
  const revision=digest([room.quality?.revisions.at(-1),p?.decision,c?.events.length??0,c?.events.at(-1)]);
  const waiting=s?.slots.filter(w=>w.pending||w.state!=='closed').map(w=>w.member)??[];
  return {state,revision,...(room.work&&p?.corrections.length?{basis:room.work.correctionIds?.at(-1)??'U'+p.corrections.length}:{}),reason:c?.pause??(c?.rethink?p?.corrections.at(-1):p?.decision?.reason),
    next:room.closed?undefined:c?.rethink?'replan':c?.pause?'resume':p?.readOnly?p.routing:undefined,
    reconsider:!!c?.rethink,waiting,
    running:[...room.entries.filter(e=>e.state==='running').map(e=>e.topic),...s?.tasks.filter(t=>t.state==='running').map(t=>t.id)??[]],
    outstanding:s?.tasks.filter(t=>!['passed','rejected'].includes(t.state)).map(t=>t.id)??[],
    pendingResults:p?.outputs.filter(o=>!o.path&&!room.work!.results[o.id]).map(o=>o.id)};
}
