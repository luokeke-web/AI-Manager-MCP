import { Worker } from 'node:worker_threads';
import { createHash } from 'node:crypto';

export type Meter = { encoding: string; mapped: boolean; counts: number[]; fallback?: 'unavailable' | 'timeout' };
let worker: Worker | undefined;
let queue = Promise.resolve();
let unavailableUntil = 0;
// Bound to one worker lifetime (one loaded tokenizer version), model and
// encoding. No prompts or fragments survive the queue item.
let receipts: { model: string; encoding: string; sizes: Map<string, number> } | undefined;

// A pathological BPE input must not stall the job/daemon heartbeat or other MCP calls.
function send(texts: string[], model?: string): Promise<Meter> {
  const fallback = (reason: Meter['fallback']): Meter => ({
    encoding: 'utf8-upper-bound', mapped: false, counts: texts.map((t) => Buffer.byteLength(t)), fallback: reason,
  });
  if (Date.now() < unavailableUntil) return Promise.resolve(fallback('unavailable'));
  return new Promise((resolve) => {
    let w: Worker;
    try { w = worker ??= new Worker(new URL('./token-worker.mjs', import.meta.url), { execArgv: [] }); }
    catch {
      unavailableUntil = Date.now() + 30_000;
      resolve(fallback('unavailable'));
      return;
    }
    w.ref();
    const timer = setTimeout(() => fail('timeout'), 2500);
    function done(value: Meter) {
      clearTimeout(timer);
      w.off('error', lost).off('exit', lost).off('message', done);
      w.unref();
      resolve(value);
    }
    function lost() { fail('unavailable'); }
    function fail(reason: Meter['fallback']) {
      if (worker !== w) return;
      worker = undefined;
      receipts = undefined;
      unavailableUntil = Date.now() + (reason === 'timeout' ? 3000 : 30_000);
      w.on('error', () => {});
      void w.terminate();
      done(fallback(reason));
    }
    w.once('error', lost).once('exit', lost).once('message', done);
    try { w.postMessage({ texts, model }); } catch { lost(); }
  });
}
async function measure(texts: string[], model?: string): Promise<Meter> {
  if (receipts && model !== receipts.model) receipts = undefined;
  const known = receipts;
  const unique = [...new Set(texts)];
  const keys = model ? unique.map((t) => createHash('sha256').update(t, 'utf16le').digest('hex')) : [];
  const values = new Map<string, number>();
  const missed: number[] = [];
  for (const [i,t] of unique.entries()) {
    const size = known?.sizes.get(keys[i]);
    if (size === undefined) missed.push(i);
    else values.set(t, size);
  }
  const expand = () => texts.map((text) => values.get(text)!);
  if (known && !missed.length) return { encoding: known.encoding, mapped: true, counts: expand() };
  const result = await send(missed.map((i) => unique[i]), model);
  if (result.fallback) return { ...result, counts: texts.map((t) => Buffer.byteLength(t)) };
  if (known && (!result.mapped || result.encoding !== known.encoding)) {
    receipts = undefined;
    return send(texts, model); // never mix different encodings
  }
  if (model && result.mapped && !receipts)
    receipts = { model, encoding: result.encoding, sizes: new Map() };
  for (const [j,i] of missed.entries()) {
    const size = result.counts[j];
    values.set(unique[i], size);
    if (!receipts) continue;
    const sizes = receipts.sizes;
    if (sizes.size >= 512) sizes.delete(sizes.keys().next().value!);
    sizes.set(keys[i], size);
  }
  return { ...result, counts: expand() };
}
export function countTokens(texts: string[], model?: string) {
  const result = queue.then(() => measure(texts, model));
  queue = result.then(() => {}, () => {});
  return result;
}

// Called only by the scheduler between jobs. Serialize teardown with measurement:
// a new request must never post to a terminating vocabulary worker.
export function releaseIdleTokenizer(idleMs: number) {
  if (!worker || !Number.isFinite(idleMs) || idleMs < 120_000) return Promise.resolve(false);
  const target = worker;
  const pending = queue;
  const result = pending.then(async () => {
    if (worker !== target) return false;
    worker = undefined;
    receipts = undefined;
    target.on('error', () => {});
    await target.terminate();
    return true;
  });
  queue = result.then(() => {}, () => {});
  return result;
}
