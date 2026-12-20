// Cheap text assertions cannot prove rendering. Exclude non-rendered markup and
// keep render/interaction evidence in the independent acceptance step.
function markupText(source:string) {
  const stack:{name:string;hidden:boolean}[]=[];
  const parts:string[]=[];
  let connectors=0;
  const tokens=source.matchAll(/<!--[\s\S]*?-->|<\/?[a-zA-Z][^>]*>|[^<]+/g);
  for(const [token] of tokens){
    if(token.startsWith('<!--'))continue;
    if(!token.startsWith('<')){if(!stack.at(-1)?.hidden)parts.push(token);continue;}
    const name=token.match(/^<\/?([\w:-]+)/)![1].toLowerCase();
    if(token.startsWith('</')){
      if(stack.at(-1)?.name===name)stack.pop();
      continue;
    }
    const hidden=!!stack.at(-1)?.hidden || ['script','style','template','defs','desc','title','metadata','head','noscript','symbol'].includes(name) ||
      /\shidden(?:[\s=>/])|(?:display|visibility)\s*[:=]\s*["']?\s*(?:none|hidden)\b|\bopacity\s*[:=]\s*["']?\s*0(?:\.0+)?(?=[;"'\s/>])/i.test(token);
    if(!hidden && /^(line|path|polyline)$/.test(name))connectors++;
    if(!token.endsWith('/>') && !/^(meta|input|hr|br|link|img|source|area|base|col|embed|param|track|wbr)$/.test(name))stack.push({name,hidden});
  }
  return {parts:parts.map(s=>s.trim()).filter(Boolean),connectors};
}
// Treat simple, line-oriented assignments as data. A mention in a comment,
// an example or an overridden key must not satisfy a required setting.
export const lineData = (file:string) => /\.(?:txt|properties|conf|cfg|ini)$/i.test(file);
const assignment=/^([A-Za-z_][\w.-]*)\s*=\s*([^=\r\n]+)$/;
function textParts(file:string,source:string,value:string) {
  if(/\.(svg|html?|xhtml)$/i.test(file))return markupText(source).parts;
  if(!lineData(file))return [source];
  const lines=source.split(/\r?\n/).map(v=>v.trim()).filter(v=>v && !/^(?:#|;|!|\/\/)/.test(v));
  const expected=assignment.exec(value.trim());
  if(!expected)return lines;
  const matching=lines.map(v=>assignment.exec(v)).filter(v=>v?.[1]===expected[1]);
  return matching.length===1 && matching[0]![2].trim()===expected[2].trim() ? [value.trim()] : [];
}
// A simple positive literal in a requirement binds its own observation. More
// complex expressions and changes of value need explicit expected or checks.
export function requiredSettings(target:string) {
  if(/(?:!=|不得|不应|不要|不再|禁止|排除|删除|替换|改为|改成|例如|示例|\b(?:not|remove|replace|example)\b)/i.test(target))return [];
  const keys=[...target.matchAll(/(?<![\w.=-])([a-zA-Z_][\w.-]*)=([\w.+-]+)(?=$|[\s,;`'"，。；、）)]|[\u3400-\u9fff])/g)];
  if(new Set(keys.map(v=>v[1])).size!==keys.length)return [];
  return keys.map(v=>v[0]);
}
export function containsRequired(file:string,source:string,value:string):boolean {
  return textParts(file,source,value).some(part=>part.includes(value.trim()));
}
export function diagramInventory(source:string){
  const {parts,connectors}=markupText(source);
  const labels=parts.flatMap(v=>v.split('、')).map(v=>v.trim()).filter(Boolean);
  return {labels:[...new Set(labels)],connectors};
}
export function protectDiagram(c:{wish:string;criteria:string[];baseline?:string[];corrections?:string[]}) {
  const targets=[c.wish,...c.criteria,...c.baseline??[],...c.corrections??[]];
  return targets.some(v=>/架构(?:图|视图|全景图)|节点|连线|关系|拓扑|流程图|时序图|数据流图|部署图|保留.{0,32}(?:说明|内容|信息|细节)|\b(?:diagrams?|nodes?|edges?|connections?)\b/i.test(v));
}
export function diagramReduced(base:{labels:string[];connectors:number},after?:{labels:string[];connectors:number}) {
  const labels=new Set(after?.labels);
  return !after || after.connectors<base.connectors || base.labels.some(label=>!labels.has(label));
}

// Match at identifier boundaries so a fragment such as "su" cannot prove a
// field named "result". Chinese prose has no word delimiters; allow labels
// and phrases there, but do not accept one character cut out of a sentence.
export function containsObservation(file:string,source:string,value:string){
  const words=/[a-zA-Z0-9_$]/;
  const parts=textParts(file,source,value);
  const quote=value.trim();
  if(!quote)return false;
  return parts.some(part=>{
    if(part.trim()===quote)return true;
    for(let i=part.indexOf(quote);i>=0;i=part.indexOf(quote,i+1)){
      const before=part[i-1]??'',after=part[i+quote.length]??'';
      if(words.test(quote[0]) && words.test(before))continue;
      if(words.test(quote.at(-1)!) && words.test(after))continue;
      if([...quote].length===1 && /[\p{L}\p{N}]/u.test(before+after))continue;
      if(/\d/.test(quote[0]) && before==='.' && /\d/.test(part[i-2]??''))continue;
      if(/\d$/.test(quote) && after==='.' && /\d/.test(part[i+quote.length+1]??''))continue;
      return true;
    }
    return false;
  });
}
