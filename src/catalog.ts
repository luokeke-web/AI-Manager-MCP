import pkg from '../package.json' with { type:'json' };
import { dirname } from 'node:path';
import childProcess from 'node:child_process';
import type { Readable } from 'node:stream';

export type CapabilityProbe = {capability:string; effort:string; receipt:string; ok:boolean; at:number};
export type ModelInfo = {
  provider?: string; protocol?: string;
  probes?:CapabilityProbe[];
  capabilities?:string[];
  lifecycle?:'reusable'|'single_use';
  id: string;
  efforts: string[];
  defaultEffort?: string;
  isDefault?: boolean;
  description?: string;
};
export type Catalog = { routes?: Record<'lead'|'owner'|'developer'|'review',string>; source: string; models: ModelInfo[]; configuredModel?: string; warning?: string };

const source = 'app-server:model/list';
const effortNames = new Set(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra']);
type Row = Record<string, unknown>;
function record(value: unknown): value is Row {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

export function modelId(id: unknown): id is string {
  return typeof id === 'string' && /^[a-z0-9][a-z0-9._-]{0,95}$/i.test(id)
    && !id.includes('..') && !/^(?:sk-|github_pat_|ghp_|eyJ|(?:null|undefined|unknown|default)$)/i.test(id);
}

function collect(rows: unknown[], models: Map<string, ModelInfo>, blocked: Set<string>) {
  for (const row of rows) {
    if (!record(row) || !modelId(row.id) || blocked.has(row.id)) continue;
    const id = row.id;
    // An unavailable entry also invalidates a duplicate from an earlier page.
    if ((row.model !== undefined && row.model !== id) || (row.hidden !== undefined && row.hidden !== false)
      || row.disabled || row.expired || row.deprecated || row.available === false || row.enabled === false
      || (row.status !== undefined && !['active', 'available', 'enabled'].includes(String(row.status)))) {
      models.delete(id);
      blocked.add(id);
      continue;
    }
    if (models.has(id)) continue;
    const efforts = new Set<string>();
    if (Array.isArray(row.supportedReasoningEfforts)) {
      for (const item of row.supportedReasoningEfforts) {
        const value = record(item) ? item.reasoningEffort : item;
        if (typeof value === 'string' && effortNames.has(value)) efforts.add(value);
      }
    }
    const info: ModelInfo = { id, efforts: [...efforts] };
    if (typeof row.isDefault === 'boolean') info.isDefault = row.isDefault;
    const level = row.defaultReasoningEffort;
    if (typeof level === 'string' && efforts.has(level)) info.defaultEffort = level;
    const desc = row.description;
    if (typeof desc === 'string' && desc.length <= 256 && !/[\x00-\x1f]|sk-|bearer|token|secret|password|api.?key|:\/\/|[\w-]{32}/i.test(desc)) {
      info.description = desc;
    }
    models.set(id, info);
  }
}

// Bound the entire JSONL exchange, including notifications and unterminated lines.
async function* responses(stdout: Readable) {
  let buffer = '';
  let remaining = 4 * 1024 * 1024;
  for await (const chunk of stdout.setEncoding('utf8')) {
    remaining -= chunk.length;
    if (remaining < 0) throw new Error('oversized response');
    const lines = (buffer + chunk).split('\n');
    buffer = lines.pop()!;
    for (const line of lines) {
      if (!line.trim()) continue;
      const message: unknown = JSON.parse(line);
      if (!record(message)) throw new Error('invalid response');
      if (!('method' in message)) yield message;
    }
  }
}

export async function discoverModels(engine: string, signal?: AbortSignal): Promise<Catalog> {
  const failure = (warning: string): Catalog => ({ source, models: [], warning });
  const cancelled = () => failure('已取消读取 Codex 模型目录');
  if (signal?.aborted) return cancelled();
  let timedOut = false;
  try {
    const child = childProcess.spawn(engine, ['app-server'], {
      cwd: dirname(import.meta.dirname), shell: false, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'],
    });
    const closed = new Promise<number | null>((resolve) => child.once('close', resolve));
    const stop = () => {
      child.stdin.destroy();
      child.stdout.destroy();
      if (child.pid && !child.killed && child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    };
    child.on('error', stop);
    child.stdin.on('error', stop);
    const timer = setTimeout(() => { timedOut = true; stop(); }, 8000);
    signal?.addEventListener('abort', stop, { once: true });
    try {
      const replies = responses(child.stdout);
      let seq = 0;
      async function request(method: string, params: object): Promise<Row> {
        const id = ++seq;
        child.stdin.write(JSON.stringify({ id, method, params }) + '\n');
        const reply = await replies.next();
        if (reply.done || !record(reply.value) || reply.value.id !== id) throw new Error('missing response');
        if (reply.value.error && method === 'config/read') return {};
        if (reply.value.error || !record(reply.value.result)) throw new Error('invalid result');
        return reply.value.result;
      }
      await request('initialize', { clientInfo: { name: 'ai_manager', title: 'AI Manager', version: pkg.version } });
      child.stdin.write(JSON.stringify({ method: 'initialized', params: {} }) + '\n');
      const models = new Map<string, ModelInfo>();
      const blocked = new Set<string>();
      const seen = new Set<string>();
      let cursor: string | undefined;
      for (;;) {
        const page = await request('model/list', { limit: 50, includeHidden: false, cursor });
        if (!Array.isArray(page.data)) throw new Error('invalid page');
        collect(page.data, models, blocked);
        const next = page.nextCursor;
        if (next == null) break;
        if (typeof next !== 'string' || !next.trim() || next.length > 4096 || seen.has(next) || seen.size >= 99) {
          throw new Error('invalid cursor');
        }
        seen.add(next);
        cursor = next;
      }
      const result: Catalog = { source, models: [...models.values()] };
      if (models.size) {
        // Never forward the effective config, or revive a stale model just because it was configured.
        const { config } = await request('config/read', { includeLayers: false });
        if (record(config) && modelId(config.model) && models.has(config.model)) result.configuredModel = config.model;
      } else {
        result.warning = 'Codex 模型目录中没有可调度的模型';
      }
      child.stdin.end();
      child.stdout.resume();
      const code = await closed;
      if (code !== 0 || timedOut || signal?.aborted) throw new Error('incomplete discovery');
      return result;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', stop);
      stop();
      await closed;
    }
  } catch {
    // Even JSON parse errors and spawn errors can contain sensitive data.
    if (signal?.aborted) return cancelled();
    return failure(timedOut ? '读取 Codex 模型目录超时' : '无法读取 Codex 模型目录，请检查运行程序和登录状态');
  }
}
