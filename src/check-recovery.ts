import { setTimeout as delay } from 'node:timers/promises';
import { compare, digest } from './spec.ts';
import type { Work } from './store.ts';
import { verify, verifyPairs, type CheckResult } from './verify.ts';

export class CheckUnavailable extends Error {}
export class CandidateChanged extends Error {}

// Explicit 'auto' trades bounded replay for fewer FULL SQLite commits. Count
// distinct scripts, not labels; a slow probe warrants an earlier durable barrier.
export function checkpointDue(unique: number, pending: number, slow: boolean) {
  if (!pending) return false;
  if (slow) return true;
  return unique >= 4 && pending >= Math.ceil(Math.sqrt(unique));
}

// Only the event committed alongside this state can attest to an interrupted
// run. Include the ordered spec (via revision), plan, handoffs and runtime.
export async function checkCandidate(w: Work, path: string, revision: string,
  signal: AbortSignal, current: () => boolean,
  last: { kind: string; detail: any } | undefined,
  save: (event: string, detail: object) => void) {
  const { spec: s, state: x, id } = w;
  const binding = digest(['checks-v1', id, revision, x.round, x.tasks, x.done, x.handoffs,
    process.version, process.platform, process.arch]);
  const proof = (rows: CheckResult[]) => digest([binding, rows]);
  const independent = s.checks.some((c) => c.independent);
  const adaptive = !independent && s.resumeChecks === 'auto';
  const resumable = !independent && (s.resumeChecks === true || adaptive) && s.checks.length > 1;
  const unique = adaptive ? new Set(s.checks.map(c => c.script)).size : 0;
  const checkCurrent = () => {
    signal.throwIfAborted();
    if (!current()) throw new CandidateChanged();
  };
  const valid = (rows: CheckResult[], event: string) => !independent && last?.kind === event &&
    Array.isArray(rows) && rows.length > 0 && last.detail?.round === x.round && last.detail.proof === proof(rows) &&
    (event === 'verified' ? last.detail.revision === revision && Array.isArray(last.detail.results) &&
      proof(last.detail.results) === last.detail.proof : last.detail.count === rows.length) &&
    rows.every((r) => r?.ok === true && r.code === 0 && !r.error && !r.signal && !r.reason) &&
    compare(s.checks.slice(0, rows.length), rows);
  checkCurrent();
  const ref = x.verifiedRef;
  const full = adaptive ? (ref && ref.revision === revision && ref.proof === last?.detail?.proof
    ? { revision, results: last?.detail?.results as CheckResult[] } : undefined) : x.validation;
  x.verifiedRef = undefined;
  const progress = x.checkProgress;
  x.checkProgress = undefined;
  // Full receipts already existed for interrupted reviews. Legacy or conflicting
  // records without an event proof are safe to remeasure, never to upgrade.
  if (full?.revision === revision && full.results?.length === s.checks.length && last?.detail?.ok === true &&
      valid(full.results, 'verified')) {
    const results = structuredClone(full.results);
    return { ok: true, results, resumed: results.length, proof: proof(results), width:0 };
  }
  x.validation = undefined;
  const prefix = resumable && progress?.binding === binding && progress.results?.length < s.checks.length &&
    valid(progress.results, 'check_progress') ? progress.results.slice() : [];
  const resumed = prefix.length;
  if (resumed) x.checkProgress = progress;
  // Keep the uncommitted suffix local. A stop, lease loss or retry may persist
  // state at any point, but must never attest to rows without their event.
  const rows = prefix.slice();
  let contiguous = resumable, checkpointed = 0, pending = 0;
  let started = performance.now();
  const options = { cwd: path, checks: s.checks.slice(resumed), signal, timeoutMs: 10000,
    async beforeSpawnRetry() {
      checkCurrent();
      if (x.checkFaults) throw new CheckUnavailable('本机检查进程重复启动失败');
      x.checkFaults = 1;
      save('check_retry', { round: x.round, reason: '未启动检查进程，仅重试当前项' });
      await delay(100, undefined, { signal });
      checkCurrent();
    },
  };
  const concurrent=s.parallelChecks===true && (s.parallel??2)>1 && !s.resumeChecks && !independent &&
    x.round===1 && !x.failures && !x.checkFaults && !x.repeated && s.checks.length>1 &&
    new Set(s.checks.map(c=>c.script)).size===s.checks.length;
  if(concurrent){
    const batch=await verifyPairs(options,checkCurrent);
    checkCurrent();
    if(batch.results.some(r=>r.reason==='spawn_error' && r.code===null))
      throw new CheckUnavailable('本机检查进程无法启动');
    return {ok:batch.ok,results:batch.results,resumed:0,proof:proof(batch.results),width:2};
  }
  const batch = await verify({...options,
    onResult(result, index) {
      signal.throwIfAborted();
      // No process started. This is not evidence of a code defect. A timeout,
      // nonzero exit, bad JSON or assertion failure still follows normal rework.
      if (result.reason === 'spawn_error' && result.code === null) {
        checkCurrent();
        throw new CheckUnavailable('本机检查进程无法启动');
      }
      if (!contiguous) return;
      const n = resumed + index;
      if (!result.ok || result.code !== 0 || !compare([s.checks[n]], [result])) {
        contiguous = false;
        if (x.checkProgress) {
          x.checkProgress = undefined;
          save('check_invalidated', { round: x.round });
        }
        return;
      }
      if (n + 1 === s.checks.length) return; // verified is the final barrier
      checkCurrent();
      rows.push(result);
      if (!result.reusedFrom) pending++;
      const slow = !result.reusedFrom && performance.now() - started >= 500;
      if (!adaptive || checkpointDue(unique, pending, slow)) {
        x.checkProgress = { binding, results: rows.slice() };
        checkpointed += pending;
        save('check_progress', { round: x.round, count: rows.length, executed: pending, proof: proof(rows) });
        pending = 0;
      }
      started = performance.now();
      signal.throwIfAborted();
    },
  });
  checkCurrent();
  const results = [...prefix, ...batch.results];
  x.checkProgress = undefined;
  return { ok: batch.ok, results, resumed, checkpointed, proof: proof(results), width:1 };
}
