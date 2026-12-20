import { spawn } from 'node:child_process';
import { closeSync, fstatSync, openSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import pkg from '../package.json' with { type: 'json' };
import { currentRuntime } from './agent.ts';
import { execute } from './engine.ts';
import { releaseIdleTokenizer } from './tokenizer.ts';
import { configure } from './global.ts';
import { profile } from './provider-config.ts';
import { root, dataRoot } from './spec.ts';
import { startupTimeout, type Store, type StartupFailure } from './store.ts';

export function health(store: Store) {
  const d = store.daemon();
  // A client may have a different PATH. Report only the registered runtime.
  const active = process.env.AIM_PROFILE !== 'portable' && store.alive(d) ? d : undefined;
  return {
    running: !!active,
    pid: active?.pid,
    db: store.dir,
    managerVersion: active?.manager ?? null,
    engine: active?.engine ?? null,
    source: active?.source ?? null,
    engineVersion: active?.version ?? null,
  };
}

function managedCurrent() {
  const status = configure('status');
  return status.registered && status.version === pkg.version && !status.override && status.active?.mcp;
}

function failure(code: StartupFailure) {
  return new Error(`后台未启动（${code}），请查看 doctor 和 worker.log`);
}

export async function serve(store: Store, automatic: boolean, permit?: string) {
  // A direct foreground invocation also needs a permit before the potentially slow runtime probe.
  const nonce = permit ?? store.reserveStart(automatic).nonce;
  if (!nonce || !store.starting(nonce)) return { running: false, state: store.recovery() };
  const managed = automatic && process.env.AIM_MANAGED === '1';
  let stage: StartupFailure = 'integration_changed';
  try {
    if (managed && !managedCurrent()) throw failure(stage);
    stage = 'runtime_unavailable';
    const runtime = currentRuntime();
    if (runtime.source === 'unresolved' || !runtime.version) throw failure(stage);
    // The MCP could have been uninstalled or superseded while this child was starting.
    stage = 'integration_changed';
    if (managed && !managedCurrent()) throw failure(stage);
    stage = 'worker_failed';
    if (!store.register({ ...runtime, manager: pkg.version }, automatic, nonce))
      return { running: false, state: store.recovery() };
  } catch {
    store.failStart(nonce, stage);
    throw failure(stage);
  }

  const controller = new AbortController();
  const halt = () => controller.abort();
  process.on('SIGINT', halt);
  process.on('SIGTERM', halt);
  let failed = false;
  const beat = setInterval(() => {
    try {
      if (!store.beat()) halt();
    } catch {
      failed = true;
      halt();
    }
  }, 1000);
  try {
    let idleSince: number | undefined;
    while (!controller.signal.aborted) {
      const w = store.claim();
      if (w) {
        idleSince = undefined;
        await execute(store, w, undefined, controller.signal);
      } else {
        idleSince ??= performance.now();
        await releaseIdleTokenizer(performance.now() - idleSince);
        await wait(650);
      }
    }
  } catch (error) {
    failed = true;
    throw error;
  } finally {
    clearInterval(beat);
    process.off('SIGINT', halt);
    process.off('SIGTERM', halt);
    store.unregister(failed ? 'worker_failed' : undefined);
  }
  return { stopped: true };
}

export async function start(store: Store, automatic: boolean) {
  const started = Date.now();
  const { state, nonce } = store.reserveStart(automatic);
  if (!nonce && state !== 'starting') return { ...health(store), state };
  let exited = false;
  let stage: StartupFailure = 'log_unavailable';
  if (nonce) {
    try {
      const log = openSync(join(store.dir, 'worker.log'), 'a');
      try {
        if (!fstatSync(log).isFile()) throw failure(stage);
        stage = 'spawn_failed';
        const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', join(root, 'src', 'cli.ts'),
          'serve', automatic ? '--recover' : '--start', nonce], {
          cwd: root,
          env: { ...process.env, AIM_HOME: profile ? dataRoot : store.dir, ...(profile ? {AIM_PROFILE_PIN:profile.id} : {}) },
          windowsHide: true,
          detached: true,
          stdio: ['ignore', log, log],
        });
        child.once('error', () => { exited = true; });
        child.once('exit', () => { stage = 'worker_exited'; exited = true; });
        child.unref();
      } finally {
        closeSync(log);
      }
    } catch {
      if (store.failStart(nonce, stage)) throw failure(stage);
    }
  }
  // All concurrent callers wait for the same reservation. Never retry after stop or an unknown result.
  const deadline = performance.now() + startupTimeout;
  while (store.starting(nonce) && performance.now() < deadline && !exited) await wait(60);
  if (nonce && store.failStart(nonce, exited ? stage : 'startup_timeout'))
    throw failure(exited ? stage : 'startup_timeout');
  const worker = health(store);
  if (worker.running) return { ...worker, state: 'running' };
  const last = store.lastFailure();
  if (nonce && last && last.at >= started) throw failure(last.code);
  return { ...worker, state: store.recovery() };
}
