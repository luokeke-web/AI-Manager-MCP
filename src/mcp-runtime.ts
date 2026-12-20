import { Worker } from 'node:worker_threads';
import type { Catalog } from './catalog.ts';

export type Output = { text: string; isError: boolean };

// Queue stateful operations in arrival order. A slow model lookup has its own lane.
export function serial<T, R>(run: (arg: T) => Promise<R>) {
  let tail = Promise.resolve();
  return (arg: T) => {
    const result = tail.then(() => run(arg));
    tail = result.then(() => {}, () => {});
    return result;
  };
}

export function teamClient() {
  let worker: Worker | undefined;
  const run = serial<unknown, Output>((action) => new Promise((resolve, reject) => {
    if (!worker) {
      const created = new Worker(new URL('./team-worker.ts', import.meta.url), {
        execArgv: ['--disable-warning=ExperimentalWarning'],
      });
      worker = created;
      created.on('error', () => { if (worker === created) worker = undefined; });
      created.once('exit', () => { if (worker === created) worker = undefined; });
    }
    const current = worker;
    const cleanup = () => {
      clearTimeout(timer);
      current.off('message', done);
      current.off('error', fail);
      current.off('exit', fail);
    };
    const done = (result: Output) => { cleanup(); resolve(result); };
    const fail = () => {
      cleanup();
      if (worker === current) worker = undefined;
      void current.terminate();
      // Never retry a write whose commit status is unknown.
      reject(new Error('协作结果未知，请先核对原单'));
    };
    const timer = setTimeout(fail, 15_000);
    current.once('message', done).once('error', fail).once('exit', fail);
    try { current.postMessage(action); } catch { fail(); }
  }));
  return { run, close: () => { worker?.postMessage(null); worker = undefined; } };
}

// Cache only a successful, sanitized catalog, never goals, decisions, failures or credentials.
export function catalogReader(load: () => Promise<Catalog>, clock = () => performance.now()) {
  let cached: { until: number; catalog: Catalog } | undefined;
  let pending: Promise<Catalog> | undefined;
  return (refresh = false): Promise<Catalog> => {
    if (pending) return pending;
    if (!refresh && cached && clock() < cached.until) return Promise.resolve(cached.catalog);
    cached = undefined;
    pending = load().then((catalog) => {
      if (catalog.models.length && !catalog.warning) cached = { catalog, until: clock() + 30_000 };
      return catalog;
    }).finally(() => { pending = undefined; });
    return pending;
  };
}
