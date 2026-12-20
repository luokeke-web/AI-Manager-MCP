import { closeSync, openSync, readSync, fstatSync, readdirSync, lstatSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { normalize, type Usage } from './budget.ts';
import { inside, digest } from './spec.ts';

export type Sample = { source: string; counts: Usage };
// Opt-in local CLI only. Never take a chat id or log location from MCP arguments.
// Inspect the tail of the caller's own rollout, not all agents or historical messages.
export function rolloutTail(
  home = process.env.CODEX_HOME || join(homedir(), '.codex'),
  id = process.env.CODEX_THREAD_ID,
  now = new Date(),
): { path: string; lines: string[] } | undefined {
  if (!id || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(id)) return;
  const root = join(home, 'sessions');
  for (let i = 0; i < 14; i++) {
    const day = new Date(now);
    day.setDate(day.getDate() - i);
    const dir = join(
      root,
      String(day.getFullYear()),
      String(day.getMonth() + 1).padStart(2, '0'),
      String(day.getDate()).padStart(2, '0'),
    );
    if (!lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) continue;
    const files = readdirSync(dir)
      .filter(
        (f) =>
          f.startsWith('rollout-') &&
          f.endsWith('.jsonl') &&
          (f.endsWith('-' + id + '.jsonl') || f.includes('-' + id + '_')),
      )
      .sort();
    if (!files.length) continue;
    const path = join(dir, files.at(-1)!);
    if (!lstatSync(path).isFile() || !inside(realpathSync(root), realpathSync(path))) return;
    const fd = openSync(path, 'r');
    try {
      const size = fstatSync(fd).size,
        buffer = Buffer.alloc(Math.min(size, 2 * 1024 * 1024));
      readSync(fd, buffer, 0, buffer.length, size - buffer.length);
      const lines = buffer.toString('utf8').split('\n');
      if (size > buffer.length) lines.shift();
      return { path, lines };
    } finally {
      closeSync(fd);
    }
  }
}
export function sample(
  home = process.env.CODEX_HOME || join(homedir(), '.codex'),
  id = process.env.CODEX_THREAD_ID,
  now = new Date(),
): Sample | undefined {
  const tail = rolloutTail(home, id, now);
  if (!tail) return;
  const { lines, path } = tail;
  for (const line of lines.reverse()) {
    if (!line.includes('token_count') || !line.includes('total_token_usage')) continue;
    try {
      const evt = JSON.parse(line);
      if (evt.type !== 'event_msg' || evt.payload?.type !== 'token_count') continue;
      const counts = normalize(evt.payload.info?.total_token_usage);
      if (counts) return { counts, source: digest([id, path]) };
    } catch {
      /* partial record */
    }
  }
}

export function delta(a?: Sample, b?: Sample): Usage | undefined {
  if (!a || !b || a.source !== b.source) return;
  const u = normalize({
    input_tokens: b.counts.input - a.counts.input,
    output_tokens: b.counts.output - a.counts.output,
    cached_input_tokens: b.counts.cached - a.counts.cached,
  });
  return u && u.input + u.output > 0 ? u : undefined;
}
