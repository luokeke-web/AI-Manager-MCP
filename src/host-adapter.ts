// SDK for the host process. No model endpoint, shell, implicit retries or ticket forwarding.
import { checkProfile } from './assignment.ts';
import { checkHost } from './host.ts';
import type { ModelInfo } from './catalog.ts';
import { assert, text } from './spec.ts';

type Tool = 'spawn_agent' | 'resume_agent' | 'send_input' | 'close_agent';
type Command = {actionId:string; member:string; tool:Tool; agentId?:string; taskId?:string; model?:string; reasoning_effort?:string};
type Receipt = {ok:true; agentId:string; model?:string; reasoning_effort?:string} | {ok:false;modelRejected?:true};
export type HostAdapter = {
  models: () => Promise<ModelInfo[]>;
  create: (command: Command) => Promise<Receipt>;
  resume: (command: Command) => Promise<Receipt>;
  notify: (command: Command) => Promise<Receipt>;
  close: (command: Command) => Promise<Receipt>;
};
const methods = {spawn_agent:'create',resume_agent:'resume',send_input:'notify',close_agent:'close'} as const;
const uuid = (id:unknown) => typeof id === 'string' && /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(id);

// call() is a trusted manager_team client bound to the lead identity. Members use
// their own channel to claim work after ack. One explicit call handles one batch.
export async function dispatchOnce(call:(args:object)=>Promise<any>, host: HostAdapter,
    options:{tasks?:object[];limit:number}) {
  assert(Number.isInteger(options.limit) && options.limit>=1 && options.limit<=6,'并发上限无效');
  const hostModels = await host.models();
  checkHost(hostModels);
  const batch = await call({op:'dispatch',compact:true,limit:options.limit,hostModels,...(options.tasks ? {tasks:options.tasks} : {})});
  if (batch.state !== 'batch' || !batch.actions?.length) return {batch};
  const actions:Command[] = batch.actions;
  assert(Array.isArray(actions) && actions.length<=options.limit && new Set(actions.map(a=>a.actionId)).size===actions.length &&
    actions.every(a=>uuid(a.actionId) && text(a.member) && Object.hasOwn(methods,a.tool) &&
      (a.tool==='spawn_agent' ? !a.agentId && hostModels.some(m=>m.id===a.model && m.efforts.includes(a.reasoning_effort!)) : uuid(a.agentId))),
    '宿主动作无效，未调用成员接口');
  const outcomes = await Promise.all(actions.map(async a => {
    const {actionId,member,tool,agentId,taskId,model,reasoning_effort}=a;
    try {
      const r = await host[methods[tool]]({actionId,member,tool,agentId,taskId,model,reasoning_effort});
      if (r.ok === false) return {actionId,ok:false,note:'宿主确认此动作未执行',
        ...(tool==='spawn_agent' && r.modelRejected === true ? {modelRejected:true} : {})};
      if (r.ok !== true || !uuid(r.agentId) || (tool!=='spawn_agent' && r.agentId!==agentId)) return;
      if (tool==='close_agent') return {actionId,ok:true,agentId:r.agentId};
      // Never fill in requested parameters as observations. The coordinator handles mismatches.
      checkProfile(r);
      if (!r.model || !r.reasoning_effort) return {actionId,ok:true,agentId:r.agentId};
      return {actionId,ok:true,agentId:r.agentId,model:r.model,reasoning_effort:r.reasoning_effort};
    } catch { return; } // Ambiguous outcome: keep the original action pending for reconciliation.
  }));
  const pending=actions.filter((_,i)=>!outcomes[i]).map(a=>a.actionId);
  const acks=outcomes.filter(Boolean);
  if (!acks.length) return {batch,pending};
  try { return {batch,pending,receipt:await call({op:'ack',compact:true,acks})}; }
  catch { return {batch,pending:actions.map(a=>a.actionId),unconfirmed:acks}; }
}
