import { randomUUID } from 'node:crypto';
import { modelId, type Catalog } from './catalog.ts';
import { count, normalize } from './budget.ts';
import { assert, text } from './spec.ts';
import { cost } from './spend.ts';
import type { Agent } from './agent.ts';
import type { Kind } from './routing.ts';

const roles: Kind[] = ['lead','owner','developer','review'];
const efforts = ['low','medium','high','xhigh','max','ultra'];
const record = (v: any) => v !== null && typeof v === 'object' && !Array.isArray(v);
const only = (v: any, keys: string[]) => record(v) && Object.keys(v).every(k => keys.includes(k));
const invalid = '模型配置无效，请核对协议、角色、服务地址和凭据变量';
const maxBytes = 4 * 1024 * 1024;
export class ProviderError extends Error {}

type Endpoint = {
  id: string; provider: string; protocol: 'chat' | 'messages'; url: string; model: string;
  keyEnv?: string; maxOutput: number; efforts?: string[]; rates?: {currency: string; input: number; cached: number; output: number};
};

// Only the JSON Schema subset used by the four internal contracts is accepted.
function matches(s: any, v: any): boolean {
  switch (s.type) {
    case 'array': return Array.isArray(v) && v.every(item => matches(s.items, item));
    case 'object': return only(v, s.required) && s.required.every((k: string) => Object.hasOwn(v,k) && matches(s.properties[k],v[k]));
    case 'integer': return Number.isSafeInteger(v);
    case 'string': return typeof v === 'string' && (!s.enum || s.enum.includes(v));
    case 'boolean': return typeof v === 'boolean';
    default: return false;
  }
}

function endpoint(m: Endpoint) {
  assert(only(m,['id','provider','protocol','url','model','keyEnv','maxOutput','efforts','rates']) &&
    modelId(m.id) && modelId(m.provider) && ['chat','messages'].includes(m.protocol) &&
    typeof m.model === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_./:@-]{0,159}$/.test(m.model) &&
    text(m.url,2048) && Number.isInteger(m.maxOutput) && m.maxOutput > 0 && m.maxOutput <= 1_000_000, invalid);
  let url: URL;
  try { url = new URL(m.url); } catch { throw Error(invalid); }
  const local = ['localhost','127.0.0.1','[::1]'].includes(url.hostname);
  assert((url.protocol === 'https:' || local && url.protocol === 'http:') && !url.username && !url.password &&
    !url.search && !url.hash && !/[?#]/.test(m.url), invalid);
  assert((local && m.keyEnv === undefined) || (typeof m.keyEnv === 'string' && /^AIM_KEY_[A-Z0-9_]{1,64}$/.test(m.keyEnv)),invalid);
  if (m.efforts !== undefined) assert(m.protocol === 'chat' && Array.isArray(m.efforts) && m.efforts.length > 0 &&
    new Set(m.efforts).size === m.efforts.length && m.efforts.every(e => efforts.includes(e)),invalid);
  if (m.rates !== undefined) {
    assert(only(m.rates,['currency','input','cached','output']),invalid);
    cost({input:0,cached:0,output:0,measured:0,unknown:0,reserved:0},m.rates);
  }
}

export function parseProviders(raw: any) {
  assert(only(raw,['models','roles']) && Array.isArray(raw.models) && raw.models.length > 0 && raw.models.length <= 64 &&
    only(raw.roles, roles), invalid);
  const models = new Map<string,Endpoint>();
  for (const m of raw.models) {
    endpoint(m);
    assert(!models.has(m.id),invalid);
    models.set(m.id,structuredClone(m));
  }
  const routes: Record<Kind,string> = { ...raw.roles };
  assert(roles.every(k => models.has(routes[k])), invalid);
  const catalog: Catalog = {source:'providers', routes, models:Array.from(models.values(), m => ({
    id:m.id, provider:m.provider, efforts:m.efforts ?? [], protocol:m.protocol,
  }))};
  return {catalog,models};
}

async function readResponse(response: Response) {
  if (!response.ok || !response.body || Number(response.headers.get('content-length')) > maxBytes) {
    await response.body?.cancel();
    throw new ProviderError(`模型服务未返回可用结果（HTTP ${response.status}）`);
  }
  const parts: Buffer[] = [];
  let bytes = 0;
  for await (const part of response.body) {
    bytes += part.byteLength;
    if (bytes > maxBytes) throw new ProviderError('模型响应超过限制');
    parts.push(Buffer.from(part));
  }
  return JSON.parse(Buffer.concat(parts).toString('utf8'));
}

function usageOf(messages: boolean, u: any) {
  if (!record(u)) return;
  const read = messages ? u.cache_read_input_tokens : u.prompt_tokens_details?.cached_tokens ?? u.prompt_cache_hit_tokens;
  const write = messages ? u.cache_creation_input_tokens ?? 0 : 0;
  const base = messages ? u.input_tokens : u.prompt_tokens;
  if (!count(base) || !count(write) || (read !== undefined && !count(read))) return;
  const row = {input_tokens:base + (messages ? (read ?? 0) + write : 0), output_tokens:messages ? u.output_tokens : u.completion_tokens,
    ...(read === undefined ? {} : {cached_input_tokens:read}), ...(write ? {cache_write_tokens:write} : {})};
  return normalize(row) ? row : undefined;
}

// No server-side session, tools, redirects or transparent provider fallback.
export function httpAgent(config: ReturnType<typeof parseProviders>, env = process.env): Agent {
  return async req => {
    const alias = config.catalog.routes![req.kind];
    const target = config.models.get(alias)!;
    if (!target || req.route.model !== alias || (target.efforts?.length ? !target.efforts.includes(req.route.effort ?? '') : req.route.effort !== undefined))
      throw new ProviderError('执行模型与已授权角色不一致');
    const messages = target.protocol === 'messages';
    const headers: Record<string,string> = {'content-type':'application/json'};
    if (messages) headers['anthropic-version'] = '2023-06-01';
    if (target.keyEnv) {
      const key = env[target.keyEnv];
      if (!key || /[\s\x00-\x1f]/.test(key)) throw new ProviderError('请配置模型凭据环境变量');
      if (messages) headers['x-api-key'] = key;
      else headers.authorization = 'Bearer ' + key;
    }
    const body = {model:target.model, max_tokens:target.maxOutput, stream:false,
      messages:[{role:'user',content:req.prompt}],
      ...(!messages ? {response_format:{type:'json_object'},reasoning_effort:req.route.effort} : {})};
    const signal = AbortSignal.any([req.signal,AbortSignal.timeout(req.route.level === 'complex' ? 360000 : 150000)]);
    signal.throwIfAborted();
    req.notify('agent_started',{kind:req.kind,provider:target.provider,protocol:target.protocol});
    try {
      const r = await readResponse(await fetch(target.url,{method:'POST',signal,headers,redirect:'error',body:JSON.stringify(body)}));
      signal.throwIfAborted();
      // Reject partial results, tool invocations and ambiguous multi-answer responses.
      const first = r.choices?.[0];
      const valid = !r.error && (messages ? r.type === 'message' && r.role === 'assistant' && r.stop_reason === 'end_turn' &&
        Array.isArray(r.content) && r.content.length === 1 && r.content[0].type === 'text' :
        Array.isArray(r.choices) && r.choices.length === 1 && first.finish_reason === 'stop' && first.message?.role === 'assistant' &&
        !first.message.tool_calls && !first.message.function_call && !first.message.refusal);
      if (!valid) throw new ProviderError('模型结果未完整结束或包含非文本操作');
      const value = messages ? r.content[0].text : first.message.content;
      if (!text(value,700000)) throw Error();
      const answer = JSON.parse(value);
      if (!matches(req.schema,answer)) throw Error();
      return {thread:randomUUID(),answer,usage:usageOf(messages,r.usage),
        modelMatch:typeof r.model === 'string' ? r.model === target.model : null};
    } catch (e) {
      req.signal.throwIfAborted();
      if (signal.aborted) throw new ProviderError('模型请求超时，未自动重发');
      if (e instanceof ProviderError) throw e;
      throw new ProviderError('模型连接或结构化响应无效，未自动重发');
    }
  };
}

// A missing meter, cache split or price must not turn into a zero bill.
export function usageByModel(events: {kind:string;detail:any}[], config: ReturnType<typeof parseProviders>) {
  const completed = new Map(events.filter(e => e.kind === 'agent_finished').map(e => [e.detail.instance,e.detail]));
  return [...config.models.values()].flatMap(m => {
    const calls = events.filter(e => e.kind === 'dispatch' && e.detail.route.model === m.id);
    if (!calls.length) return [];
    let mismatched=0,unreported=0;
    let input=0,output=0,cached=0,measured=0,elapsedMs=0,finished=0,cacheKnown=true,write=false;
    for (const call of calls) {
      const r = completed.get(call.detail.instance);
      if (!r) continue;
      elapsedMs += r.elapsedMs; finished++;
      if (r.modelMatch === false) mismatched++;
      else if (r.modelMatch !== true) unreported++;
      const u = normalize(r.usage);
      if (!u) continue;
      input+=u.input; output+=u.output; cached+=u.cached; measured++;
      if (r.usage.cached_input_tokens === undefined) cacheKnown=false;
      if (r.usage.cache_write_tokens) write=true;
    }
    const unknown=calls.length-measured;
    return [{provider:m.provider,model:m.id,calls:calls.length,finished,elapsedMs,measured,unknown,mismatched,unreported,
      input:measured?input:null, output:measured?output:null,cached:measured && cacheKnown?cached:null,
      cost:m.rates && !mismatched && !unreported && cacheKnown && !write && measured ? cost({input,cached,output,measured,unknown,reserved:0},m.rates) : null}];
  });
}
