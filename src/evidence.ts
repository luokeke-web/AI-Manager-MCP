import {assert,digest,text} from './spec.ts';
import type {Room} from './team-board.ts';
import type {Work} from './work.ts';

export type Calculation={id:string;artifact:string;pattern:string;inputs:string[];formula:string[]};
type Fraction=[bigint,bigint];
const number=/^-?(?:0|[1-9]\d{0,17})(?:\.\d{1,12})?$/;
const numerals=(s:string)=>s.normalize('NFKC').match(/-?\d+(?:\.\d+)?/g)??[];
function decimal(s:string):Fraction{
  assert(number.test(s),'复算只接受十进制输入');
  return [BigInt(s.replace('.','')),10n**BigInt(s.split('.')[1]?.length??0)];
}
// Bounded postfix arithmetic on exact fractions. No scripts, floats or dynamic evaluation.
export function compute(rule:Calculation,trace?:Set<string>){
  const stack:Fraction[]=[],seen=new Set<number>();
  const pop=()=>{const n=stack.pop();assert(n,'算式缺少操作数');return n};
  for(const token of rule.formula){
    if(/^(0|[1-9]\d?)$/.test(token)){
      assert(+token<rule.inputs.length,'输入编号不存在');seen.add(+token);stack.push(decimal(rule.inputs[+token]));continue;
    }
    const [b,d]=pop();
    if(token==='ceil'||token==='floor'){
      const rem=b%d;stack.push([b/d+(token==='ceil'&&rem>0n?1n:token==='floor'&&rem<0n?-1n:0n),1n]);continue;
    }
    const [a,c]=pop();
    if(token==='+')stack.push([a*d+b*c,c*d]);
    else if(token==='-')stack.push([a*d-b*c,c*d]);
    else if(token==='*')stack.push([a*b,c*d]);
    else if(token==='/'){assert(b!==0n,'复算不能除以零');stack.push([a*d*(b<0n?-1n:1n),c*(b<0n?-b:b)]);}
    else throw Error('未支持的算术操作');
    const [n,den]=stack.at(-1)!;
    if(trace&&n%den===0n)trace.add(String(n/den));
  }
  assert(stack.length===1&&seen.size===rule.inputs.length&&rule.inputs.length>=2,'算式须覆盖每个输入且只有一个结果');
  const [n,d]=pop();let digits='',rem=(n<0n?-n:n)%d;
  while(rem&&digits.length<12){rem*=10n;digits+=String(rem/d);rem%=d;}
  assert(!rem,'结果超出精度，请明确取整方式或独立核对');
  return (n<0n?'-':'')+String((n<0n?-n:n)/d)+(digits?'.'+digits:'');
}
function inputs(w:Work){return new Set(numerals([w.request.wish,...w.request.corrections??[],...(w.request.references??[]).filter(s=>!w.disputes?.some(d=>d.chosen&&d.chosen!==s&&[d.left,d.right].includes(s)))].join('\n')))}
export function validateRules(w:Work,ids:string[]){
  const known=inputs(w),used=new Set<string>();
  for(const r of w.request.calculations??[]){
    assert(ids.includes(r.id)&&!used.has(r.id),'算式应唯一绑定当前验收项');used.add(r.id);
    assert(w.plan.outputs.some(o=>o.id===r.artifact&&(!o.path||/\.(txt|md|csv|tsv)$/i.test(o.path))),'算式需要对应的内联或纯文本成果');
    assert(r.inputs.every(n=>known.has(n)),'算式输入未出现在原话、更正或已登记材料中');
    const parts=r.pattern.normalize('NFKC').split('{value}');
    assert(parts.length===2&&parts.some(p=>p.trim())&&!/[\d.\-]$/.test(parts[0])&&!/^[\d.]/.test(parts[1]),'复算需唯一的 {value} 和可定位的上下文');
    compute(r);
  }
}
const escape=(s:string)=>s.replace(/[.*+?^${}()|[\]\\]/g,'\\$&');
export function verifyNumbers(w:Work,files:Record<string,string>={}){
  const failures:{id:string;artifact:string;expected:string;actual:string[]}[]=[],required:string[]=[],checked:string[]=[];
  const known=inputs(w);
  for(const [artifact,content] of Object.entries({...w.results,...files})){
    const rules=(w.request.calculations??[]).filter(r=>r.artifact===artifact);
    const values=numerals(content);
    // A new quantitative conclusion cannot be certified by repeating it in an excerpt.
    const covered=new Set(known);
    for(const r of rules){
      const [left,right]=r.pattern.normalize('NFKC').split('{value}');
      const expr=new RegExp(escape(left)+'(?<![0-9.\\-])-?[0-9]+(?:\\.[0-9]+)?(?![0-9.])'+escape(right),'gu');
      const value=compute(r,covered);covered.add(value);
      const actual=content.normalize('NFKC').match(expr)??[],expected=left+value+right;
      if(!r.inputs.every(v=>known.has(v))||!actual.length||actual.some(v=>v!==expected))failures.push({id:r.id,artifact,expected,actual:actual.slice(0,4)});
      else checked.push(r.id);
    }
    if((known.size>=2||values.length>=2||rules.length)&&values.some(v=>!covered.has(v)))required.push(artifact);
  }
  return {failures,required,checked};
}
export type Reflection={category?:string;cause:string;strategy:string;test:string};
export type Repair={revision:string;kind:string;items:string[];at:number;reflection?:Reflection;retested?:string;candidate?:string;baseline:string;
  failures?:{id:string;artifact:string;expected:string;actual:string[]}[];
  refinements?:{id:string;from:string;to:string;at:number}[];
  snapshots?:Record<string,string>};
export function recordFailure(room:Room,revision:string,kind:string,items:string[],failures:NonNullable<Repair['failures']>=[]){
  const w=room.work!;
  const repairs=w.repairs??=[];
  const last=repairs.at(-1);
  if(last?.revision===revision&&!last.retested&&!last.reflection){last.items=[...new Set([...last.items,...items])];return;}
  if(last&&!last.retested)assert(last.reflection,'请先复盘上次失败再提交新一轮验收');
  const snapshots=Object.fromEntries(failures.map(f=>[f.artifact,digest(w.results[f.artifact]??null)]));
  repairs.push({revision,kind,items,at:Date.now(),baseline:digest(w.results),snapshots,failures});
}
export function reflect(room:Room,revision:string,f:Reflection){
  const repairs=room.work?.repairs??[],last=repairs.at(-1);
  assert(last&&last.revision===revision&&!last.retested,'需针对最近一次尚未解决的失败复盘');
  assert(!last.reflection,'已有复盘，请执行回归检查');
  assert(new Set([f.cause,f.strategy,f.test].map(v=>v.trim())).size===3&&[f.cause,f.strategy,f.test].every(v=>text(v,500)),'需分别说明原因、新方法和回归检查');
  const signature=(s:string)=>s.normalize('NFKC').toLowerCase().replace(/[\s\p{P}]+/gu,'');
  assert(!repairs.some(r=>r.kind===last.kind&&r.items.some(id=>last.items.includes(id))&&r.reflection&&signature(r.reflection.strategy)===signature(f.strategy)),'相同失败须改变策略，不能重复上次方法');
  last.reflection=f;
  return {state:'retest_required',items:last.items,delivered:false};
}
