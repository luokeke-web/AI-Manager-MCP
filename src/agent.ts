import { profile } from './provider-config.ts';
import { parseProviders, httpAgent } from './providers.ts';
import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { discoverModels } from './catalog.ts';
import type { Decision, Kind } from './routing.ts';
import { runtimeInfo } from './runtime.ts';
import { mkdirSync, writeFileSync } from 'node:fs';
import { assert, text } from './spec.ts';

export type Request = {
  kind: Kind;
  route: Decision;
  prompt: string;
  schema?: object;
  dir: string;
  signal: AbortSignal;
  notify: (kind: string, details: object) => void;
};
export type Agent = (req: Request) => Promise<{ answer: any; thread: string; usage?: unknown; modelMatch?: boolean | null }>;
const str = { type: 'string' };
const list = (items: object) => ({ type: 'array', items });
const shape = (properties: object) => ({
  type: 'object',
  additionalProperties: false,
  properties,
  required: Object.keys(properties),
});
const finding = {
  ok: { type: 'boolean' }, finding: str, checkId: str, evidence: str, counterexample: str,
};
const indexedFindings = list(shape({ index: { type: 'integer' }, ...finding }));
export const formats = {
  lead: shape({
    modules: list(shape({ id: str, role: str, goal: str, write: list(str), after: list(str) })),
  }),
  owner: shape({ tasks: list(shape({ id: str, role: str, goal: str, write: list(str), after: list(str) })) }),
  developer: shape({ files: list(shape({ path: str, content: str })), handoff: str }),
  review: shape({
    verdict: { type: 'string', enum: ['pass', 'revise', 'question'] },
    reason: str,
    revision: str,
    intent: shape(finding),
    preservation: shape(finding),
    omissions: list(str),
    regressions: list(str),
    corrections: indexedFindings,
    baseline: indexedFindings,
    outcomes: indexedFindings,
  }),
};
export const configured = profile ? parseProviders(profile.config) : undefined;
let selected: ReturnType<typeof runtimeInfo> | undefined;
export function currentRuntime() {
  if (profile) return {engine:'providers:' + profile.id, source:'AIM_PROVIDERS', version:'1'};
  return (selected ??= runtimeInfo());
}
export function executable() {
  assert(!profile, '多模型模式禁止隐式启动 Codex');
  const result = currentRuntime();
  assert(result.source !== 'unresolved', '找不到 Codex 可执行程序');
  return result.engine;
}
export const currentCatalog = (signal?: AbortSignal) => configured ? Promise.resolve(configured.catalog) : discoverModels(executable(), signal);

export class RejectedOption extends Error {
  option: 'model' | 'effort';
  constructor(option: 'model' | 'effort') {
    super(option === 'model' ? '所选模型不可用' : '所选模型不接受该推理档位');
    this.option = option;
  }
}
// Only an explicit rejection of a request option permits a reroute. Never forward raw diagnostics.
export function rejectedOption(message: string, choice: Decision) {
  if (!choice.model || /\b(?:401|429)\b|not logged in|authentication|quota|rate.limit|billing/i.test(message))
    return;
  if (
    choice.effort &&
    /reasoning[._ ]effort/i.test(message) &&
    /invalid|unsupported|not support|not allowed|does not support/i.test(message)
  )
    return new RejectedOption('effort');
  if (
    /model_not_found|unsupported_model|unknown model|\bmodel\b.{0,120}(?:not (?:found|supported|available)|unavailable|does not exist|no access|not allowed)|do not have access to model|模型.{0,40}(?:不可用|不存在|不支持)/i.test(
      message,
    )
  )
    return new RejectedOption('model');
}
export function modelArgs({ model, effort }: Decision) {
  return model
    ? ['--model', model, ...(effort ? ['-c', `model_reasoning_effort=${JSON.stringify(effort)}`] : [])]
    : [];
}
export const codex: Agent = async (req) => {
  mkdirSync(req.dir, { recursive: true });
  const schema = join(req.dir, 'response.json');
  writeFileSync(schema, JSON.stringify(formats[req.kind]), { flag: 'wx' });
  const args = [
    'exec',
    '--skip-git-repo-check',
    '--json',
    '--ephemeral',
    '--sandbox',
    'read-only',
    '--color',
    'never',
    ...modelArgs(req.route),
    '-c',
    'features.shell_tool=false',
    '-c',
    'features.multi_agent=false',
    '-c',
    'features.plugins=false',
    '-c',
    'features.apps=false',
    '-c',
    'mcp_servers.node_repl.enabled=false',
    '-c',
    'mcp_servers.ai_manager.enabled=false',
    '--output-schema',
    schema,
    '-',
  ];
  const timeout = req.route.level === 'complex' ? 360000 : 150000;
  const signal = AbortSignal.any([req.signal, AbortSignal.timeout(timeout)]);
  signal.throwIfAborted();
  const child = spawn(executable(), args, {
    cwd: req.dir,
    windowsHide: true,
    signal,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let output = '',
    errors = '',
    error: Error | undefined;
  const done = new Promise<number | null>((resolve) => {
    child.on('error', (err) => {
      error = err;
    });
    child.on('close', (code) => resolve(code));
  });
  child.stdin.on('error', () => {});
  child.stdout.setEncoding('utf8').on('data', (chunk) => {
    output += chunk;
    if (output.length > 1600000) {
      error = new Error('输出过大');
      child.kill();
    }
  });
  child.stderr.setEncoding('utf8').on('data', (chunk) => {
    errors = (errors + chunk).slice(-1500);
  });
  try {
    req.notify('agent_started', { pid: child.pid, kind: req.kind });
  } catch (e) {
    child.kill();
    await done;
    throw e;
  }
  child.stdin.end(req.prompt);
  const code = await done;
  signal.throwIfAborted();
  if (error) throw error;
  const rows = output
    .trim()
    .split(/\r?\n/)
    .filter(Boolean)
    .map((s) => JSON.parse(s));
  const turn = rows.find((e) => e.type === 'turn.completed');
  const thread = rows.find((e) => e.type === 'thread.started')?.thread_id;
  const answer = rows.filter((e) => e.type === 'item.completed' && e.item?.type === 'agent_message').at(-1)
    ?.item?.text;
  if (code !== 0 || !thread || !turn || !answer || rows.some((e) => e.type === 'turn.failed')) {
    const diagnostics = [
      errors,
      ...rows
        .filter((e) => e.type === 'error' || e.type === 'turn.failed')
        .map((e) => JSON.stringify(e.error ?? e.message)),
    ].join('\n');
    const rejected = rejectedOption(diagnostics, req.route);
    if (rejected) throw rejected;
    const hint = /401|not logged in|authentication/i.test(diagnostics)
      ? '请检查 Codex 登录'
      : /model_catalog_json/.test(errors)
        ? '模型目录与 CLI 不兼容'
        : '缺少完整执行事件，检查模型连接或配额';
    throw new Error(`Codex 退出 ${code}，${hint}`);
  }
  assert(
    !rows.some((e) =>
      ['command_execution', 'mcp_tool_call', 'file_change', 'collab_tool_call'].includes(e.item?.type),
    ),
    '本次任务不允许额外工具操作',
  );
  assert(text(answer, 700000), '结果为空或过大');
  return { thread, answer: JSON.parse(answer), usage: turn.usage };
};

export const activeAgent: Agent = configured ? httpAgent(configured) : codex;
