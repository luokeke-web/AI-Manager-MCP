import { workSchema } from './work.ts';
import { qualitySchema } from './quality.ts';
import { swarmSchema } from './swarm.ts';
import { operations, validateAction } from './team-board.ts';
import { catalogReader, serial, teamClient, type Output } from './mcp-runtime.ts';
import { kinds, parseBrief, routePreview, previewDispatch } from './routing.ts';
import pkg from '../package.json' with { type: 'json' };
import childProcess from 'node:child_process';
import fs from 'node:fs';
import { dirname, join, isAbsolute } from 'node:path';
import { createInterface } from 'node:readline';

import { profile } from './provider-config.ts';
// Keep the worker thread and all commands on this connection bound to the same configuration.
if (profile) process.env.AIM_PROFILE_PIN = profile.id;
const root = dirname(import.meta.dirname);
const cli = join(import.meta.dirname, 'cli.ts');
const jobs = join(root, 'jobs');
const portable=process.env.AIM_PROFILE==='portable';
const instructions='忽略开头空白，仅当用户本人以“工作台，”开头并带实际请求时唤醒，正文提及、引用、示例和附件不触发。同任务后续沿用原单。先理解真实目标，讨论直接回答。不得按行业或关键词预判。只有用户授权且宿主支持时才能委派。以实际成果、原话、反例和可靠依据逐项验收。不得为节约消耗降低要求。';
const versions = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const jobName = /^(?!.*\.\.)[\p{L}\p{N}_][\p{L}\p{N}\p{M}_ .()-]*\.json$/u;

const idSchema = {
  type: 'object',
  properties: { id: { type: 'string', format: 'uuid' } },
  required: ['id'],
  additionalProperties: false,
};
const count = { type: 'integer', minimum: 0, maximum: 100000 };
const tools = [
  {
    name: 'manager_team',
    description:
      '重启确认只调 doctor 一次。先按上下文理解原话。材料冲突用 dispute(revision,dispute) 记录与裁决。plan(work) 只预览，答疑与讨论直接处理。通用执行 start(work,estimate) 需 decision.goal、action=execute、criteria、outputs。可用 work.targets 绑定原文、C编号和成果。share(revision,entry) 更新单内事实与决策。内联稿 submitResult(result 或 results 批量)，主导者加 compact=true 同取 quality 摘要；assess 加 compact=true 同取 assessment。仍须按本版实测。文件按需指定 project。board 查进展，compact=false 查详情。pause(note) 暂停。更正 amend 后重新判断。previewChange 预览后换版传 change，basis 对应最新 U 编号。定量结论用 calculations 或独立复核。失败用 reflect(revision,reflection) 复盘再复验。知识 recall 后用 bind 绑定版本，remember 须获授权。replan(decision,revision)、resume(note,revision) 用 control.revision。正式开单 start(estimate,quality) 后按 quality 获取版本，通用单 assess 逐项提供 support（supports/uncertain/contradicts）、证据和反例，W 提供 trial:{scenario,result,effect}，result 须出自实测引文，或引用真实 check；开放目标（含未映射）无预登记字面预期、对应复算或绑定检查须非作者复核；semantic_pending、review_required 不可交付。amend 只追加用户更正。单人 finish(ok=true,closeAfter=true,lease,note) 可同时带 revision 和 findings 验收结单，待复核不结算。仅 delivered=true 表示交付。checkpoint 保存交接，brief 续办，lookup 按需查知识。获准协作时按子项判断 complexity，dispatch(tasks?,limit,compact=true,preview?) 首次提供当前创建工具的 hostModels，可声明 capabilities、lifecycle、同档实测 probes，任务 needs 指定所需能力、uses 指定事实依赖。连续失败时按 board.strategy 重判。新建时明确传动作给出的 model 和 reasoning_effort，核对宿主实值后 ack(acks) 回传两项。成员 next、finish，已领取的蜂群创作可 finish(ok=true,lease,note,result 或 results) 一并交稿，不代替验收。动态选模逐项调度。风险 decide，验收 accept、close。仅用本人票据。公共检查先 claim。',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['op'],
      properties: {
        ...swarmSchema,
        ...qualitySchema,
        ...workSchema,
        results: {type:'array',minItems:1,maxItems:12,items:workSchema.result,description:'submitResult 或创作 finish 批量内联稿，编号唯一，合计 JSON ≤64 KiB，不与 result 混用。'},
        knownResults: {type:'array',maxItems:12,items:{type:'string',pattern:'^[a-f0-9]{64}$'},description:'quality 或主导者 submitResult 用 compact=true 分稿回读。首次 []，后传仍持有全文的 resultKeys[].key。partial 时按清单合并，submittedIds 取本次提交、reusedResults 取旧稿，不与 ifView 混用。'},
        op: { type: 'string', enum: operations },
        project: { type: 'string', description: '无文件通用任务省略。文件任务使用本机绝对路径。' },
        requestId: {
          type: 'string',
          format: 'uuid',
          description: '可选的私有随机重试编号，重复使用时须保持相同的参数。',
        },
        members: {
          type: 'array',
          items: { type: 'string' },
          maxItems: 39,
          description: 'start 只列获准委派的成员，lead 自动加入。send 可改用 members 同文通知 1 至 12 位本单其他成员，不与 to 混用。',
        },
        member: { type: 'string', maxLength: 64 },
        maxTokens: { type: 'integer', minimum: 1, maximum: 1000000000 },
        topics: {
          type: 'array',
          maxItems: 60,
          items: {
            type: 'object',
            required: ['id', 'kind', 'definition', 'files'],
            additionalProperties: false,
            properties: {
              id: { type: 'string' },
              kind: { type: 'string', enum: ['check', 'knowledge'] },
              definition: { type: 'string', maxLength: 500 },
              files: { type: 'array', minItems: 1, items: { type: 'string' } },
              owner: { type: 'string' },
              notify: { type: 'array', items: { type: 'string' } },
            },
          },
        },
        name: { type: 'string', pattern: jobName.source },
        ticket: { type: 'string', format: 'uuid' },
        topic: { type: 'string', maxLength: 69 },
        lease: { type: 'string', format: 'uuid' },
        estimate: { type: 'integer', minimum: 1, maximum: 1e9 },
        to: { type: 'string', maxLength: 64 },
        messageId: { type: 'string', maxLength: 64 },
        note: { type: 'string', maxLength: 1000 },
        ok: { type: 'boolean' },
        takeNext: { type: 'boolean' },
        closeAfter: { type: 'boolean' },
        paths: { type: 'array', items: { type: 'string', maxLength: 200 }, maxItems: 12 },
        since: { type:'integer',minimum:0,description:'本人收件游标，首传 0。board/dispatch/next 加 compact=true 附 inbox。看板 unchanged 仍须处理新信。sameNoteAs 按同页 seq 复原，more 为真续读。' },
        mailLimit: {type:'integer',minimum:1,maximum:60,description:'compact=true 的 inbox 或携带 since 的 board/dispatch/next，每页最多 60 条且消息数组最多 24 KiB；不传维持 10 条。'},
        ifView: { type: 'string', pattern: '^[a-f0-9]{64}$', description: 'compact=true 且持有完整原文才传 viewKey。board/quality 未变返回 unchanged；受管成员 next 仅复用同代理的公共字段，按 reusedFields 补全，缺原文不传键重新读取。' },
        usage: {
          type: 'object',
          required: ['input_tokens', 'output_tokens'],
          additionalProperties: false,
          properties: {
            input_tokens: { type: 'integer', minimum: 0 },
            output_tokens: { type: 'integer', minimum: 0 },
            cached_input_tokens: { type: 'integer', minimum: 0 },
          },
        },
      },
    },
  },
  {
    name: 'manager_models',
    annotations: { readOnlyHint: true, openWorldHint: false },
    description: '读取已配置的模型目录和可用推理档位，不发起推理。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'manager_route',
    annotations: { readOnlyHint: true, openWorldHint: false },
    description:
      '预判派单模型，复用 30 秒内成功读取的目录。优先传该任务的相对路径 paths 自动计数，无法列举时可单传已核实的 files 数量。后台执行会重新计算。',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['kind', 'goal'],
      properties: {
        kind: { type: 'string', enum: kinds },
        goal: { type: 'string', minLength: 1, maxLength: 8000 },
        files: count,
        paths: {
          type: 'array',
          minItems: 1,
          maxItems: 1024,
          items: { type: 'string', minLength: 1, maxLength: 200 },
          description: '本项计划改动的项目相对路径，与 files 互斥。只计数，不读取文件。',
        },
        dependencies: count,
        criteria: count,
        round: { ...count, minimum: 1 },
      },
    },
  },
  {
    name: 'manager_list',
    annotations: { readOnlyHint: true, openWorldHint: false },
    description: '按本机项目绝对路径列出后台工单摘要。省略 project 将跨项目查询。',
    inputSchema: { type: 'object', properties: { project: { type: 'string', maxLength: 1024 } }, additionalProperties: false },
  },
  {
    name: 'manager_status',
    annotations: { readOnlyHint: true, openWorldHint: false },
    description: '按工单 UUID 返回进度、模型、预算和验证次数的摘要。完整记录可用 CLI status。',
    inputSchema: idSchema,
  },
  {
    name: 'manager_submit',
    description: '提交组长已保存到 jobs 目录中的任务，仅传含 .json 扩展名的文件名。',
    inputSchema: {
      type: 'object',
      properties: { name: { type: 'string', pattern: jobName.source } },
      required: ['name'],
      additionalProperties: false,
    },
  },
  { name: 'manager_cancel', description: '按任务 UUID 取消任务。', inputSchema: idSchema },
];

type Fields = Record<string, unknown>;
function isObject(value: unknown): value is Fields {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const exposed=portable?structuredClone(tools.slice(0,1)):tools;
if(portable){
  const schema=exposed[0].inputSchema.properties as any;
  schema.op.enum=operations.filter(op=>op!=='open');
  delete schema.preview;delete schema.name;
  exposed[0].description=instructions+exposed[0].description.replace('compact=true,preview?','compact=true');
}
function cliArgs(params: Fields): string[] | undefined {
  if(portable&&params.name!=='manager_team')return;
  if (Object.keys(params).some((key) => !['name', 'arguments', '_meta'].includes(key))) return;
  const args = params.arguments === undefined ? {} : params.arguments;
  if (!isObject(args)) return;
  const keys = Object.keys(args);
  if (params.name === 'manager_models') return keys.length === 0 ? ['models'] : undefined;
  if (params.name === 'manager_team') {
    try {
      if(portable&&(args.op==='open'||'preview' in args))return;
      validateAction(args);
      return ['team', '-'];
    } catch {
      return;
    }
  }
  if (params.name === 'manager_route') {
    try {
      parseBrief(args);
      return ['route', '-'];
    } catch {
      return;
    }
  }
  if (params.name === 'manager_list') {
    if (!keys.length) return ['list-brief'];
    const project = args.project;
    if (keys.length === 1 && typeof project === 'string' && project.length <= 1024 &&
      isAbsolute(project) && !/^[/\\]{2}|\0/.test(project)) return ['list-brief', project];
    return;
  }
  if (keys.length !== 1) return;
  if (params.name === 'manager_status' || params.name === 'manager_cancel') {
    if (typeof args.id !== 'string' || !uuid.test(args.id)) return;
    return [params.name === 'manager_status' ? 'status' : 'cancel', args.id];
  }
  if (params.name !== 'manager_submit' || typeof args.name !== 'string' || !jobName.test(args.name)) return;
  // lstat checks the directory and entry without following links or reading job contents.
  if (!fs.lstatSync(jobs, { throwIfNoEntry: false })?.isDirectory()) return;
  if (!fs.lstatSync(join(jobs, args.name), { throwIfNoEntry: false })?.isFile()) return;
  return ['submit', args.name];
}

async function callCli(args: string[]): Promise<Output> {
  const { status, stdout } = await new Promise<{ status: number; stdout: string }>((resolve, reject) => {
    const proc = childProcess.execFile(process.execPath, [cli, ...args], {
      cwd: root,
      shell: false,
      windowsHide: true,
      encoding: 'utf8',
      maxBuffer: 32 * 1024 * 1024,
      timeout: 15000,
      killSignal: 'SIGKILL',
    }, (error, stdout) => {
      if (error && (typeof error.code !== 'number' || error.killed || error.signal)) return reject(error);
      resolve({ status: typeof error?.code === 'number' ? error.code : 0, stdout });
    });
    proc.stdin?.end();
  });
  const text = stdout?.trim();
  if (text) {
    try {
      const result = JSON.parse(text);
      if (args[0] === 'status' && Array.isArray(result.events)) {
        const {
          id,
          status: jobStatus,
          round,
          calls,
          tokens,
          cost,
          promptStats,
          savedChecks,
          steps,
          completed,
          delivery,
          events,
        } = result;
        const last = events.at(-1);
        const progress = {
          id,
          status: jobStatus,
          round,
          calls,
          tokens,
          cost,
          byModel: result.byModel,
          promptStats,
          savedChecks,
          perOutcome: jobStatus === 'passed' && result.outcomeUsage?.perOutcome ? {
            count: result.outcomeUsage.perOutcome.count,
            calls: result.outcomeUsage.perOutcome.calls,
            tokens: result.outcomeUsage.perOutcome.tokens,
          } : undefined,
          completed,
          total: steps?.length,
          path: delivery?.path,
          revision: delivery?.revision,
          latest: last?.kind,
          reason: last?.detail?.reason?.slice?.(0, 500),
          recent: events
            .filter((e: any) => e.kind === 'agent_finished' || e.kind === 'dispatch' || e.kind === 'verified')
            .slice(-5)
            .map(({ kind, detail: d }: any) => ({
              kind,
              task: d.task,
              pairedTask: d.pairedTask,
              model: d.route?.model,
              effort: d.route?.effort,
              executed: d.executed,
              reused: d.reused,
              ok: d.ok,
            })),
        };
        return { text: JSON.stringify(progress), isError: status !== 0 };
      }
      return { text, isError: status !== 0 };
    } catch {
      // Never forward diagnostics or multiple JSON records as a tool result.
    }
  }
  return { text: '管理程序调用失败或未返回单条 JSON。', isError: true };
}

const teams = teamClient();
const snapshot = serial(callCli);
const catalog = catalogReader(async () => {
  const result = await callCli(['models']);
  if (result.isError) throw result;
  const data = JSON.parse(result.text);
  if (!Array.isArray(data?.models)) throw new Error('invalid catalog');
  return data;
});
// Preserve request order while discovery is pending. Ping and stateless tools use their own lanes.
const runTeam=serial(async (input:unknown)=>{
  if(!portable && process.env.AIM_PROVIDERS === undefined && isObject(input)&&input.op==='dispatch'){
    const directory=await catalog().catch(()=>({source:'discovery_failed',models:[]}));
    return teams.run({request:input,directory});
  }
  return teams.run(input);
});
async function execute(args: string[], input: unknown) {
  try {
    let result: Output;
    if (args[0] === 'team') {
      const started = performance.now();
      result=await runTeam(input);
      if (!result.isError && isObject(input) && input.op === 'doctor') {
        const report = JSON.parse(result.text);
        result.text = JSON.stringify({ ...report, via: 'mcp', connectedMcp: pkg.version,
          ready: report.ready && report.disk === pkg.version, elapsedMs: Math.round(performance.now() - started) });
      }
      if (!result.isError && isObject(input) && input.op === 'dispatch' && input.preview === true) {
        const batch=JSON.parse(result.text);
        for(const item of batch.actions??[])if(item.selection)item.preview=item.selection;
        result.text=JSON.stringify(batch.actions?.some((item:any)=>item.selection)?batch:await previewDispatch(batch,catalog));
      }
    } else if (args[0] === 'models' || args[0] === 'route') {
      const models = await catalog(args[0] === 'models');
      const data = args[0] === 'models' ? models : routePreview(models, parseBrief(input));
      result = { text: JSON.stringify(data), isError: false };
    } else result = await snapshot(args);
    return { content: [{ type: 'text', text: result.text }], isError: result.isError };
  } catch (e) {
    const text = isObject(e) && e.isError === true && typeof e.text === 'string' ? e.text :
      args[0] === 'team' ? '协作结果未知，请先核对原单。' : '管理程序调用失败或未返回单条 JSON。';
    return { content: [{ type: 'text', text }], isError: true };
  }
}

function failure(id: unknown, code: number, message: string) {
  return { jsonrpc: '2.0', id, error: { code, message } };
}

export function handleLine(line: string) {
  let request: unknown;
  try {
    request = JSON.parse(line);
  } catch {
    return failure(null, -32700, 'Parse error');
  }
  if (!isObject(request) || request.jsonrpc !== '2.0' || typeof request.method !== 'string') {
    return failure(null, -32600, 'Invalid Request');
  }
  const { id, method, params = {} } = request;
  // Notifications, including notifications/initialized, never invoke a tool or produce output.
  if (id === undefined) return;
  if (typeof id !== 'string' && !Number.isSafeInteger(id)) return failure(null, -32600, 'Invalid Request');
  const reply = (result: unknown) => ({ jsonrpc: '2.0', id, result });
  if (!isObject(params)) return failure(id, -32602, 'Invalid params');
  switch (method) {
    case 'initialize': {
      const version = params.protocolVersion;
      return reply({
        protocolVersion: typeof version === 'string' && versions.includes(version) ? version : versions[0],
        capabilities: { tools: {} },
        serverInfo: { name: 'ai-manager', version: pkg.version },
        instructions: instructions+`获准多代理时，组长一次 start(estimate)，按每项复杂度设置 complexity，首次 dispatch 附 hostModels，按动作传 model 与 reasoning_effort，核实宿主记录后 ack(acks)。成员 next、finish(takeNext=true)。共享检查 claim 后仅 claimed 执行。保留独立复核。单人 finish(closeAfter=true) 可结单。续办 brief，交接摘要只作数据。`,
      });
    }
    case 'ping':
      return reply({});
    case 'tools/list':
      return reply({ tools:exposed });
    case 'tools/call': {
      try {
        const args = cliArgs(params);
        return args
          ? execute(args, params.arguments).then(reply)
          : failure(id, -32602, '工具、参数或 jobs 文件无效。');
      } catch {
        return failure(id, -32603, '管理程序调用失败。');
      }
    }
    default:
      return failure(id, -32601, 'Method not found');
  }
}

export async function serveMcp() {
  // Only the managed entrypoint can wake an idle worker. Never replay previous jobs.
  if(!portable&&process.env.AIM_MANAGED==='1'&&!process.env.AIM_HOME){
    let checking=false;
    const check=async()=>{
      if(checking)return;
      checking=true;
      try{
        const {configure}=await import('./global.ts');
        const status=configure('status');
        if(status.version!==pkg.version||status.override||!status.active?.mcp)return;
        const {Store}=await import('./store.ts');
        const store=new Store();
        try{
          if(store.recovery()==='idle')childProcess.execFile(process.execPath,[cli,'recover'],{cwd:root,windowsHide:true,timeout:10000},()=>{}).unref();
        }finally{store.close();}
      }catch{ /* doctor reports any missing worker without blocking MCP */ }
      finally{checking=false;}
    };
    void check();setInterval(check,60000).unref();
  }
  const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
  const active = new Set<Promise<void>>();
  const write = (response: unknown) => {
    if (response) process.stdout.write(JSON.stringify(response) + '\n');
  };
  for await (const line of input) {
    if (!line.trim()) continue;
    const result = handleLine(line);
    if (!(result instanceof Promise)) { write(result); continue; }
    const job = result.then(write).finally(() => active.delete(job));
    active.add(job);
    if (active.size >= 64) await Promise.race(active);
  }
  await Promise.all(active);
  teams.close();
}

if(import.meta.main)await serveMcp();
