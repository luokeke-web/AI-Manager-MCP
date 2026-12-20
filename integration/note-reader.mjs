// One instance per room + member + native agent. No ticket, I/O or global state.
// This decodes only note rows, never a lease, common view, draft or assessment.
export function noteReader() {
  let held=new Map();
  const valid=key=>typeof key==='string' && /^[0-9a-f]{64}$/.test(key);
  function expand(reply) {
    const task=reply?.task;
    if (!['claimed','busy'].includes(reply?.state) || task?.kind!=='analyze' ||
        !Array.isArray(task.files) || !Array.isArray(task.upstream) || task.upstream.length>30 ||
        (reply.checks!==undefined && (!Array.isArray(reply.checks) || reply.checks.length>6)))
      throw Error('仅可还原已领取的分析任务交接和检查，缺内容请在原租约补读');
    // Commit only after the entire page is decoded. A bad or missing key must
    // never return a mixed partial result or evict a usable prior page.
    const next=new Map(held), page=new Map();
    function row(raw,check) {
      const {sameNoteKey:key,noteKey,sameNoteAs:ref,note,...meta}=raw;
      if (check && raw.state!=='reuse') {
        if (!['claim_required','unavailable'].includes(raw.state) ||
            [key,noteKey,ref,note].some(x=>x!==undefined))throw Error('禁止把未通过的检查当作复用依据');
        return meta;
      }
      const origin=JSON.stringify([task.files,check?'check':'parent',raw.id,raw.revision,raw.owner]);
      const old=held.get(key), text=key!==undefined?old?.text:ref!==undefined?page.get(ref):note;
      if (typeof text!=='string' || !text.trim() || [key,ref,note].filter(x=>x!==undefined).length!==1 ||
          (ref!==undefined && check) || (key!==undefined && (!valid(key) || old?.origin!==origin)) ||
          (noteKey!==undefined && (!valid(noteKey) || note===undefined)))
        throw Error('交接原文缺失或来源不符，请不带键在原租约补读');
      const token=key??noteKey;
      if (token!==undefined) {
        const prior=next.get(token);
        if (prior && (prior.origin!==origin || prior.text!==text))throw Error('原文键冲突，须重新核验');
        next.delete(token);next.set(token,{origin,text});
      }
      if (!check) page.set(raw.id,text);
      return {...meta,note:text};
    }
    const upstream=task.upstream.map(r=>row(r,false));
    const checks=(reply.checks??[]).map(r=>row(r,true));
    while(next.size>36)next.delete(next.keys().next().value);
    held=next;
    return {upstream,checks};
  }
  return {params:()=>({compact:true,knownNotes:[...held.keys()]}),expand,clear:()=>held.clear()};
}

// Auto mode: one room, one member, one live native agent, one stream at a time.
// The 36-row window mirrors the server's list of digests, not other task data.
export function autoNoteReader() {
  let page;
  const valid=k=>typeof k==='string' && /^[a-f0-9]{64}$/.test(k);
  const fail=()=>{throw Error('交接页缺失、过期或来源不符，请在原租约不带键补读');};
  function expand(reply) {
    const {task,state,samePage,basePage,notePage,checks}=reply??{};
    if (!['claimed','busy'].includes(state) || task?.kind!=='analyze' || !Array.isArray(task.files))fail();
    const scope=JSON.stringify(task.files);
    if(samePage!==undefined){
      if (!valid(samePage) || samePage!==page?.key || scope!==page.scope || !page.whole ||
          [basePage,notePage,task.upstream,checks].some(v=>v!==undefined))fail();
      return structuredClone(page.data);
    }
    if(!Array.isArray(task.upstream) || task.upstream.length>30 ||
        (checks!==undefined && (!Array.isArray(checks) || checks.length>6)) ||
        (notePage!==undefined && !valid(notePage)) ||
        (basePage!==undefined && (!valid(basePage) || !notePage || basePage!==page?.key || scope!==page.scope)))fail();
    const origin=(r,check)=>JSON.stringify([check,r.id,r.state,r.revision,r.owner]);
    let used=false;
    function row(raw,check){
      const {fromNote,...r}=raw;
      if(r.sameNoteKey!==undefined || r.noteKey!==undefined)fail();
      if(fromNote===undefined)return r;
      if(!basePage || !Number.isInteger(fromNote) || fromNote<0 || fromNote>=36 || r.note!==undefined ||
          r.sameNoteAs!==undefined || (check && r.state!=='reuse'))fail();
      const old=page.window[fromNote];
      if(!old || old.origin!==origin(r,check) || typeof old.text!=='string')fail();
      used=true;
      return {...r,note:old.text};
    }
    const upstream=task.upstream.map(r=>row(r,false));
    const fresh=(checks??[]).map(r=>row(r,true));
    if(used!==!!basePage)fail();
    // Reuse the ordinary decoder for same-page references and check states.
    const data=noteReader().expand({state,task:{...task,upstream},checks:fresh});
    if(notePage){
      const records=(rows,check)=>rows.map(r=>({origin:origin(r,check),text:r.note}));
      const rows=[...records(upstream,false),...records(fresh,true)];
      const window=used?rows.concat(page.window).slice(0,36):rows;
      const whole=rows.length>0 && rows.every(r=>typeof r.text==='string');
      page={key:notePage,scope,window,whole,data:whole?structuredClone(data):undefined};
    }
    return data;
  }
  return {params:()=>({compact:true,autoNotes:page?.key??'full'}),expand,clear:()=>{page=undefined;}};
}
