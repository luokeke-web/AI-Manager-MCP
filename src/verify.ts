import { isUtf8 } from 'node:buffer';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { resolve } from 'node:path';

export type VerifyOptions = {
  cwd: string;
  checks: readonly { id: string; script: string; independent?: boolean }[];
  signal?: AbortSignal;
  /** Per check, including Node startup. */
  timeoutMs?: number;
  /** Synchronous barrier: never start the next process after a failed checkpoint. */
  onResult?: (result: CheckResult, index: number) => void;
  /** Only if no process was created. A running check is never retried here. */
  beforeSpawnRetry?: () => Promise<void>;
};

export type CheckResult = {
  id: string;
  ok: boolean;
  code: number | null;
  stdout: string;
  stderr: string;
  observed?: unknown;
  reusedFrom?: string;
  reason?: string;
  signal?: NodeJS.Signals;
  error?: string;
};

const MAX_BYTES = 64 * 1024; // Per stream. Never evaluate a truncated report.
const PLACEHOLDER =
  /^(?:todo|tbd|placeholder.*|no test was run|n\/a|null|undefined|\.\.\.|…|待定|待补充|占位符?|\[\s*\]|\{\s*\})$/i;

function hasEvidence(value: unknown): boolean {
  if (typeof value === 'string') return !!value.trim() && !PLACEHOLDER.test(value.trim());
  if (value === null || value === undefined) return false;
  if (typeof value === 'object') return Object.values(value).some(hasEvidence);
  return true; // Both 0 and false can be measured values.
}

function judge(result: CheckResult): CheckResult {
  if (result.reason) return result;
  // Preserve a structured observation on nonzero exit without trusting its verdict.
  const exitFailure = result.code !== 0 ? 'nonzero_exit' : undefined;
  try {
    // Parse the entire stream, including any accidental console.log output.
    const report = JSON.parse(result.stdout, (_key, value) => {
      if (typeof value === 'number' && !Number.isFinite(value)) throw new RangeError();
      return value;
    });
    if (
      !report ||
      typeof report !== 'object' ||
      Array.isArray(report) ||
      typeof report.passed !== 'boolean'
    ) {
      return { ...result, reason: exitFailure ?? 'invalid_report' };
    }
    if (Object.hasOwn(report, 'observed')) result.observed = report.observed;
    if (exitFailure || !report.passed) return { ...result, reason: exitFailure ?? 'check_failed' };
    if (!hasEvidence(result.observed)) return { ...result, reason: 'empty_observed' };
    return { ...result, ok: true };
  } catch {
    return { ...result, reason: exitFailure ?? 'invalid_json' };
  }
}

function decodeLog(bytes: Buffer): string {
  const text = bytes.toString('utf8');
  if (Buffer.byteLength(text) <= MAX_BYTES) return text;
  // Invalid or truncated UTF-8 can expand to replacement characters. Buffer.write
  // stops before a partial character even when the cap falls inside a code point.
  const bounded = Buffer.alloc(MAX_BYTES);
  const written = bounded.write(text);
  return bounded.toString('utf8', 0, written);
}

function childEnv(): NodeJS.ProcessEnv {
  // Node forwards coverage settings and Windows fills in missing system keys.
  const env: NodeJS.ProcessEnv = { NODE_V8_COVERAGE: '' };
  if (process.platform === 'win32') {
    env.SystemRoot = process.env.SystemRoot;
    for (const key of [
      'PATH',
      'HOMEDRIVE',
      'HOMEPATH',
      'LOGONSERVER',
      'SYSTEMDRIVE',
      'TEMP',
      'USERDOMAIN',
      'USERNAME',
      'USERPROFILE',
      'WINDIR',
    ])
      env[key] = '';
  }
  return env;
}

async function runCheck(
  cwd: string,
  id: string,
  script: string,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<CheckResult> {
  const result: CheckResult = { id, ok: false, code: null, stdout: '', stderr: '' };
  if (signal?.aborted) return { ...result, reason: 'cancelled' };
  if (!cwd) return { ...result, reason: 'invalid_cwd' };
  if (!id.trim() || !script.trim()) return { ...result, reason: 'invalid_check' };
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2_147_483_647) {
    return { ...result, reason: 'invalid_timeout' };
  }

  let child: ChildProcessWithoutNullStreams;
  try {
    child = spawn(process.execPath, ['--permission', `--allow-fs-read=${cwd}`, '--input-type=module'], {
      cwd,
      env: childEnv(),
      windowsHide: true,
      shell: false,
      stdio: 'pipe',
    });
  } catch (error) {
    return { ...result, reason: 'spawn_error', error: String(error) };
  }

  function stop(reason: string, error?: Error) {
    if (result.reason) return;
    result.reason = reason;
    if (error) result.error = error.message;
    if (child.pid && child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  }

  function capture(name: 'stdout' | 'stderr') {
    const buffer = Buffer.alloc(MAX_BYTES);
    let size = 0;
    child[name].on('data', (chunk: Buffer) => {
      const copied = chunk.copy(buffer, size);
      size += copied;
      if (copied < chunk.length) stop(`${name}_limit`);
    });
    return () => buffer.subarray(0, size);
  }

  const stdout = capture('stdout');
  const stderr = capture('stderr');
  const cancel = () => stop('cancelled');
  const timer = setTimeout(() => stop('timeout'), timeoutMs);
  signal?.addEventListener('abort', cancel, { once: true });
  child.on('error', (error) => stop(child.pid ? 'io_error' : 'spawn_error', error));
  for (const stream of [child.stdin, child.stdout, child.stderr]) {
    stream.on('error', (error) => stop('io_error', error));
  }
  // Wait for the pipes to close even after cancellation or a failed spawn.
  const closed = new Promise<void>((done) =>
    child.once('close', (code, exitSignal) => {
      result.code = child.pid ? code : null;
      if (exitSignal) result.signal = exitSignal;
      done();
    }),
  );
  child.stdin.end(script, 'utf8');
  await closed;
  clearTimeout(timer);
  signal?.removeEventListener('abort', cancel);
  const bytes = stdout();
  result.stdout = decodeLog(bytes);
  result.stderr = decodeLog(stderr());
  if (!isUtf8(bytes)) result.reason ??= 'invalid_utf8';
  return judge(result);
}

// Only for explicitly concurrent, distinct, candidate-only scripts. Never
// share a process. Drain both children before reporting, retrying a failed
// spawn or starting the next wave. No checkpoint callback inside a wave.
export async function verifyPairs(options:Omit<VerifyOptions,'onResult'>, beforeWave:()=>void) {
  const {cwd,signal,timeoutMs=10000,beforeSpawnRetry}=options;
  const batch=options.checks.map(({id,script,independent})=>({id,script,independent}));
  if(batch.some(c=>c.independent)||new Set(batch.map(c=>c.script)).size!==batch.length)
    throw Error('并发检查仅限不同且可并行的脚本');
  const directory=cwd && resolve(cwd), results:CheckResult[]=[];
  for(let i=0;i<batch.length;i+=2){
    beforeWave();
    const wave=batch.slice(i,i+2);
    const run=({id,script}:typeof wave[number])=>runCheck(directory,id,script,timeoutMs,signal);
    const settled=await Promise.allSettled(wave.map(run));
    for(const [j,entry] of settled.entries()){
      signal?.throwIfAborted();
      if(entry.status==='rejected')throw entry.reason;
      let result=entry.value;
      if(result.reason==='spawn_error' && result.code===null && beforeSpawnRetry){
        await beforeSpawnRetry();
        result=await run(wave[j]);
        if(result.reason==='spawn_error' && result.code===null)return {ok:false,results:[...results,result]};
      }
      results.push(result);
    }
  }
  return {ok:results.length>0 && results.every(r=>r.ok),results};
}

/** Each manager-owned script gets a fresh process and a read-only candidate directory. */
export async function verify({
  cwd,
  checks,
  signal,
  timeoutMs = 10_000,
  onResult,
  beforeSpawnRetry,
}: VerifyOptions): Promise<{ ok: boolean; results: CheckResult[] }> {
  const results: CheckResult[] = [];
  const directory = cwd && resolve(cwd);
  // Snapshot the entire batch before awaiting the first check.
  const batch = checks.map(({ id, script, independent }) => ({ id, script, independent }));
  const seen = new Map<string, CheckResult>();
  for (const { id, script, independent } of batch) {
    // One execution, separate expected comparisons. A failed or cancelled probe is never evidence.
    const prior = !independent && !signal?.aborted && id.trim() && seen.get(script);
    if (prior) results.push({ ...structuredClone(prior), id, reusedFrom: prior.id });
    else {
      let result = await runCheck(directory, id, script, timeoutMs, signal);
      if (beforeSpawnRetry && result.reason === 'spawn_error' && result.code === null && !signal?.aborted) {
        await beforeSpawnRetry();
        result = await runCheck(directory, id, script, timeoutMs, signal);
      }
      if (result.ok && !independent) seen.set(script, result);
      results.push(result);
    }
    if (onResult) onResult(structuredClone(results.at(-1)!), results.length - 1);
  }
  return { ok: results.length > 0 && results.every((result) => result.ok), results };
}
