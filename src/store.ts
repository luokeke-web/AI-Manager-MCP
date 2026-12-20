import { profile } from './provider-config.ts';
import { parseProviders, usageByModel } from './providers.ts';
import { spend } from './spend.ts';
import { outcomeUsage } from './outcome-usage.ts';
import { balance, jobLimit, type Ledger } from './budget.ts';
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, realpathSync } from 'node:fs';
import { join, isAbsolute } from 'node:path';
import type { Exclusions } from './routing.ts';
import type { runtimeInfo } from './runtime.ts';
import { randomUUID } from 'node:crypto';
import {
  data, digest, assert, fresh, unchanged, reviewDecision, lostPreservation,
  type Spec, type Files, type Task, type Evidence, type Review,
} from './spec.ts';

export type State = {
  round: number;
  tasks: Task[];
  files: Files;
  done: string[];
  feedback: string;
  ledger?: Ledger;
  overhead?: Record<string, number[]>;
  promptStats?: { before: number; after: number; deduplicated: number; exactReferences?: number; deltaReferences?: number; literalCopies?: number; omitted: number; fallback: number };
  handoffs?: { task: string; round: number; summary: string; revision: string; proof?: string }[];
  validation?: { revision: string; results: import('./verify.ts').CheckResult[] };
  // Adaptive mode keeps a small reference, not a second copy of the verified event.
  verifiedRef?: { revision: string; proof: string };
  checkProgress?: { binding: string; results: import('./verify.ts').CheckResult[] };
  checkFaults?: number;
  lastFailure?: string;
  repeated?: boolean;
  savedChecks?: number;
  waits?: ReturnType<typeof import('./execution-policy.ts').newWaitStats>;
  moduleFeedback?: Record<string, string>;
  calls: number;
  failures: number;
  excluded?: Exclusions;
  modules?: Task[];
  delegations?: { module: string; thread: string; tasks: Task[] }[];
  leadThread?: string;
  delivery?: { path: string; revision: string; review: string; evidence: Evidence[]; audit?: Review };
};
// Older jobs can resume without a schema migration. Historical passes without a verifiable
// audit stay in history but cannot be exported as newly certified candidates.
export function currentDelivery(spec: Spec, state: State) {
  const out = state.delivery;
  if (!out?.audit || out.revision !== digest([spec, state.files])) return false;
  try {
    return !lostPreservation(spec, state.files).length &&
      reviewDecision(spec, out.revision, out.evidence, out.audit) === 'pass' &&
      fresh(spec) && unchanged(out.path, state.files);
  } catch {
    return false;
  }
}
export type AuditEvent = { kind: string; detail: object };
export type Work = { id: string; token: string; spec: Spec; state: State };
export const ttl = 12000;
export const startupTimeout = 8000;
export type StartupFailure = 'log_unavailable' | 'spawn_failed' | 'runtime_unavailable' | 'startup_timeout' |
  'worker_exited' | 'worker_failed' | 'integration_changed';

// An inaccessible PID is not proof that a second worker can safely take over.
function processState(pid: number) {
  if (!Number.isSafeInteger(pid) || pid <= 0 || pid > 0x7fffffff) return 'unknown';
  try {
    process.kill(pid, 0);
    return 'alive';
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ESRCH' ? 'gone' : 'unknown';
  }
}

export class Store {
  db: DatabaseSync;
  dir: string;
  private session?: string;
  private automatic = false;
  constructor(dir = data) {
    mkdirSync(dir, { recursive: true });
    this.dir = dir;
    this.db = new DatabaseSync(join(dir, 'manager.sqlite'));
    this.db.exec(`PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;
      CREATE TABLE IF NOT EXISTS jobs(id TEXT PRIMARY KEY,created INTEGER,updated INTEGER,status TEXT,token TEXT,lease INTEGER,spec TEXT,state TEXT);
      CREATE TABLE IF NOT EXISTS events(seq INTEGER PRIMARY KEY,id TEXT,at INTEGER,kind TEXT,detail TEXT);
      CREATE INDEX IF NOT EXISTS by_job ON events(id,seq);
      CREATE TABLE IF NOT EXISTS daemon_policy(id INTEGER PRIMARY KEY, stopped INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS daemon_start(id INTEGER PRIMARY KEY,nonce TEXT NOT NULL,automatic INTEGER NOT NULL,until_ms INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS daemon_failure(id INTEGER PRIMARY KEY,code TEXT NOT NULL,at INTEGER NOT NULL,retryAt INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS daemon (id INTEGER PRIMARY KEY,pid INTEGER,until_ms INTEGER,stop INTEGER);
      CREATE TABLE IF NOT EXISTS daemon_runtime (id INTEGER PRIMARY KEY,pid INTEGER,manager TEXT,engine TEXT,source TEXT,version TEXT);
      CREATE TRIGGER IF NOT EXISTS clear_runtime BEFORE INSERT ON daemon BEGIN DELETE FROM daemon_runtime WHERE id=NEW.id; END;`);
  }
  tx<T>(fn: () => T,mode:'read'|'write'='write'): T {
    this.db.exec(mode==='read'?'BEGIN':'BEGIN IMMEDIATE');
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
  }
  log(id: string, kind: string, detail: unknown = {}) {
    this.db
      .prepare('INSERT INTO events(id,at,kind,detail) VALUES(?,?,?,?)')
      .run(id, Date.now(), kind, JSON.stringify(detail));
  }
  submit(spec: Spec, expected?: { pid: number; manager: string }) {
    return this.tx(() => {
      if (expected) {
        const worker = this.daemon();
        assert(this.alive(worker) && worker.pid === expected.pid && worker.manager === expected.manager,
          '后台已停止或更换，未提交工单，请核对后重试');
      }
      const existing = this.db
        .prepare("SELECT id FROM jobs WHERE status IN ('queued','running') AND spec=? LIMIT 1")
        .get(JSON.stringify(spec));
      if (existing) return String(existing.id);
      const id = randomUUID(),
        now = Date.now();
      const state: State = {
        round: 1,
        tasks: spec.tasks,
        modules: spec.modules,
        files: spec.base,
        done: [],
        feedback: '',
        calls: 0,
        failures: 0,
      };
      this.db
        .prepare("INSERT INTO jobs VALUES(?,?,?,'queued',NULL,0,?,?)")
        .run(id, now, now, JSON.stringify(spec), JSON.stringify(state));
      this.log(id, 'submitted', {
        hash: digest(spec),
        checks: spec.checks.map((c) => c.id),
        write: spec.write,
      });
      return id;
    });
  }
  claim(): Work | undefined {
    return this.tx(() => {
      const now = Date.now();
      // Stop, loss of ownership and claiming a new job are serialized by BEGIN IMMEDIATE.
      if (this.session) {
        if (!this.ownsWorker(now)) return;
      } else if (this.manuallyStopped() || this.starting() || this.alive()) return;
      const row: any = this.db.prepare(`SELECT * FROM jobs WHERE
        (status='queued' AND token IS NULL AND lease=0) OR
        (? AND status='running' AND token!='' AND typeof(lease)='integer' AND lease<=?)
        ORDER BY updated,created LIMIT 1`).get(Number(!this.automatic), now);
      if (!row) return;
      const token = randomUUID(),
        { id } = row;
      const state: State = JSON.parse(row.state);
      if (row.status === 'running') {
        state.failures++;
        this.log(id, 'lease_recovered', { round: state.round, done: state.done });
        if (state.failures > 3) {
          this.db.prepare("UPDATE jobs SET status='blocked',token=NULL,lease=0 WHERE id=?").run(id);
          this.log(id, 'blocked', { reason: '中断恢复次数已用尽' });
          return;
        }
      }
      this.db
        .prepare("UPDATE jobs SET token=?,lease=?,updated=?,status='running',state=? WHERE id=?")
        .run(token, now + ttl, now, JSON.stringify(state), id);
      this.log(id, 'claimed', { pid: process.pid, round: state.round });
      return { id, token, state, spec: JSON.parse(row.spec) };
    });
  }
  pulse(w: Work) {
    return this.tx(() => {
      const now = Date.now();
      if (this.session && !this.ownsWorker(now, true)) return false;
      return this.db.prepare("UPDATE jobs SET lease=? WHERE id=? AND token=? AND status='running' AND lease>?")
        .run(now + ttl, w.id, w.token, now).changes === 1;
    });
  }
  save(w: Work, kind: string, detail: unknown = {}, status = 'running', preceding: AuditEvent[] = []) {
    this.tx(() => {
      const now = Date.now();
      if (this.session) assert(this.ownsWorker(now, kind === 'suspended' && status === 'queued'), '后台已停止或租约已失效');
      const running = status === 'running';
      const row = this.db
        .prepare(
          "UPDATE jobs SET updated=?,status=?,state=?,token=?,lease=? WHERE id=? AND token=? AND status='running' AND lease>?",
        )
        .run(
          now,
          status,
          JSON.stringify(w.state),
          running ? w.token : null,
          running ? now + ttl : 0,
          w.id,
          w.token,
          now,
        );
      assert(row.changes === 1, '任务已取消或租约已失效');
      // Receipt, audit trail and successor state share a single lease-checked COMMIT.
      for (const event of preceding) this.log(w.id, event.kind, event.detail);
      this.log(w.id, kind, detail);
    });
  }
  cancel(id: string) {
    return this.tx(() => {
      assert(
        this.db
          .prepare(
            "UPDATE jobs SET status='cancelled', updated=?,lease=0,token=NULL WHERE id=? AND status IN ('running','queued')",
          )
          .run(Date.now(), id).changes === 1,
        '任务不存在或已结束',
      );
      this.log(id, 'cancelled');
      return { id, status: 'cancelled' };
    });
  }
  history(id: string) {
    return this.db
      .prepare('SELECT seq,at,kind,detail FROM events WHERE id=? ORDER BY seq')
      .all(id)
      .map((r: any) => ({ ...r, detail: JSON.parse(r.detail) }));
  }
  get(id: string) {
    const row: any = this.db.prepare('SELECT * FROM jobs WHERE id=?').get(id);
    assert(row, '任务不存在');
    return {
      id,
      status: row.status,
      updated: row.updated,
      spec: JSON.parse(row.spec) as Spec,
      state: JSON.parse(row.state) as State,
    };
  }
  summary(id: string, full = true) {
    const { spec, state, status, updated } = this.get(id);
    const out = state.delivery;
    const current = status !== 'passed' || currentDelivery(spec, state);
    const events = full ? this.history(id) : [];
    return {
      id,
      wish: spec.wish,
      status: current ? status : 'stale',
      updated,
      round: state.round,
      calls: state.calls,
      tokens: state.ledger ? balance(state.ledger, spec.maxTokens ?? jobLimit) : undefined,
      ...(profile && full ? {byModel:usageByModel(events,parseProviders(profile.config))} : {}),
      cost: !profile && state.ledger && full ? spend(this.dir, balance(state.ledger, spec.maxTokens ?? jobLimit)) : undefined,
      promptStats: state.promptStats,
      savedChecks: state.savedChecks ?? 0,
      delivery: current && status === 'passed' ? out : undefined,
      ...(full
        ? {
            corrections: spec.corrections ?? [],
            baseline: spec.baseline ?? [],
            preserve: spec.preserve ?? [],
            criteria: spec.criteria,
            modules: state.modules,
            delegations: state.delegations,
            ...(spec.modulePlans ? { modulePlans:spec.modulePlans } : {}),
            leadThread: state.leadThread,
            steps: state.tasks,
            completed: state.done,
            handoffs: state.handoffs,
            outcomeUsage: current && status === 'passed' ? outcomeUsage(state, events, spec.base) : undefined,
            events,
          }
        : {}),
    };
  }
  // Filter in SQLite before reading or revalidating any candidate files. No wish or paths in MCP lists.
  listBrief(project?: string) {
    let scope: string | null = null;
    if (project !== undefined) {
      assert(isAbsolute(project) && !/^[/\\]{2}/.test(project), '需要本地项目绝对路径');
      scope = realpathSync(project);
    }
    return this.db.prepare(`SELECT id FROM jobs WHERE ? IS NULL OR json_extract(spec, '$.project') = ?
      ORDER BY created DESC LIMIT 50`).all(scope, scope).map(({ id }) => {
        const { status, updated, round, calls, savedChecks } = this.summary(String(id), false);
        return { id, status, updated, round, calls, savedChecks };
      });
  }
  list() {
    return this.db
      .prepare('SELECT id FROM jobs ORDER BY created DESC LIMIT 50')
      .all()
      .map((r: any) => {
        const { delivery, ...result } = this.summary(r.id, false);
        return { ...result, path: delivery?.path };
      });
  }
  daemon() {
    return this.db
      .prepare(
        `SELECT d.*,r.manager,r.engine,r.source,r.version FROM daemon d LEFT JOIN daemon_runtime r ON d.id=r.id AND d.pid=r.pid WHERE d.id=1`,
      )
      .get() as any;
  }
  alive(d = this.daemon()) {
    return !!d && d.stop === 0 && Number.isSafeInteger(d.until_ms) && d.until_ms > Date.now() &&
      processState(d.pid) === 'alive';
  }
  private manuallyStopped(d = this.daemon()) {
    return !!d?.stop || !!this.db.prepare('SELECT 1 FROM daemon_policy WHERE id=1 AND stopped=1').get();
  }
  private pendingStart() {
    return this.db.prepare('SELECT * FROM daemon_start WHERE id=1 AND until_ms>0').get() as
      { nonce: string; automatic: number; until_ms: number } | undefined;
  }
  starting(nonce?: string) {
    const pending = this.pendingStart();
    return !!pending && (!nonce || nonce === pending.nonce) && pending.until_ms > Date.now();
  }
  lastFailure() {
    return this.db.prepare('SELECT code,at,retryAt FROM daemon_failure WHERE id=1').get() as
      { code: StartupFailure; at: number; retryAt: number } | undefined;
  }
  jobCounts() {
    // Unknown states and inconsistent lease metadata cannot be treated as completed work.
    return this.db.prepare(`SELECT
      count(*) FILTER (WHERE status='queued') AS queued,
      count(*) FILTER (WHERE status='running') AS running,
      count(*) FILTER (WHERE status='running' AND typeof(lease)='integer' AND lease<=?) AS expired,
      count(*) FILTER (WHERE status IS NULL OR status NOT IN ('queued','running','passed','cancelled','blocked','stale')
        OR (status='running' AND (typeof(lease)!='integer' OR token IS NULL OR token=''))
        OR (status!='running' AND (token IS NOT NULL OR coalesce(lease,0)!=0))
        OR (status='queued' AND lease IS NULL)) AS unknown
      FROM jobs`).get(Date.now()) as { queued: number; running: number; expired: number; unknown: number };
  }
  // Explicit start may resume known jobs. Submit and managed recovery never authorize replay.
  private readiness(automatic: boolean, nonce?: string, d = this.daemon(), counts?: ReturnType<Store['jobCounts']>) {
    if (process.env.AIM_PROFILE === 'portable') return 'portable';
    if (automatic && this.manuallyStopped(d)) return 'manual_stop';
    if (this.alive(d)) return 'running';
    const pending = this.pendingStart();
    if (pending && pending.nonce !== nonce && pending.until_ms > Date.now()) return 'starting';
    const jobs = counts ?? this.jobCounts();
    if (jobs.unknown || (automatic && (jobs.queued || jobs.running))) return 'review_jobs';
    if (d && processState(d.pid) !== 'gone' && !(d.stop && d.pid === process.pid && !automatic))
      return d.stop ? 'stopping' : 'review_worker';
    if (automatic && (this.lastFailure()?.retryAt ?? 0) > Date.now()) return 'cooldown';
    return 'idle';
  }
  recovery() {
    return this.readiness(true);
  }
  recoveryReport() {
    // A concurrent restart must not mix a previous worker version with the new worker's readiness.
    this.db.exec('SAVEPOINT recovery_report');
    try {
      const daemon = this.daemon();
      const jobs = this.jobCounts();
      const recovery = this.readiness(true, undefined, daemon, jobs);
      const running = recovery === 'running';
      return { recovery, jobs, lastFailure: this.lastFailure(),
        worker: { running, version: running ? daemon.manager ?? null : null } };
    } finally {
      this.db.exec('RELEASE recovery_report');
    }
  }
  reserveStart(automatic: boolean) {
    return this.tx(() => {
      const state = this.readiness(automatic);
      if (state !== 'idle') return { state };
      const nonce = randomUUID();
      this.db.prepare('INSERT OR REPLACE INTO daemon_start VALUES(1,?,?,?)')
        .run(nonce, Number(automatic), Date.now() + startupTimeout);
      return { state, nonce };
    });
  }
  private recordFailure(code: StartupFailure) {
    const now = Date.now();
    this.db.prepare('INSERT OR REPLACE INTO daemon_failure VALUES(1,?,?,?)').run(code, now, now + 60000);
  }
  failStart(nonce: string, code: StartupFailure) {
    return this.tx(() => {
      if (!this.db.prepare('DELETE FROM daemon_start WHERE id=1 AND nonce=? AND until_ms>0').run(nonce).changes)
        return false; // Already registered, superseded or stopped. Never report a stale launcher failure.
      this.recordFailure(code);
      return true;
    });
  }
  register(runtime?: ReturnType<typeof runtimeInfo> & { manager: string }, automatic = false, nonce?: string) {
    const session = nonce ?? randomUUID();
    const accepted = this.tx(() => {
      if (nonce !== undefined) {
        const pending = this.pendingStart();
        if (!pending || pending.nonce !== nonce || pending.automatic !== Number(automatic)) return false;
        if (pending.until_ms <= Date.now() || this.readiness(automatic, nonce) !== 'idle') {
          this.db.exec('DELETE FROM daemon_start WHERE id=1');
          if (pending.until_ms <= Date.now()) this.recordFailure('startup_timeout');
          return false;
        }
      } else if (this.readiness(automatic) !== 'idle') return false;
      if (!automatic) this.db.exec('DELETE FROM daemon_policy WHERE id=1');
      this.db.exec('DELETE FROM daemon_failure WHERE id=1');
      this.db.prepare('INSERT OR REPLACE INTO daemon VALUES(1,?,?,0)').run(process.pid, Date.now() + ttl);
      // until_ms=0 binds the nonce to the incumbent, including across PID reuse.
      this.db.prepare('INSERT OR REPLACE INTO daemon_start VALUES(1,?,?,0)').run(session, Number(automatic));
      if (runtime)
        this.db.prepare('INSERT INTO daemon_runtime VALUES(1,?,?,?,?,?)')
          .run(process.pid, runtime.manager, runtime.engine, runtime.source, runtime.version);
      return true;
    });
    if (accepted) {
      this.session = session;
      this.automatic = automatic;
    }
    return accepted;
  }
  private ownsWorker(now: number, suspending = false) {
    return this.db.prepare(`SELECT 1 FROM daemon d JOIN daemon_start s ON d.id=s.id
      WHERE d.id=1 AND d.pid=? AND (d.stop=0 OR ?) AND d.until_ms>? AND s.nonce=? AND s.until_ms=0`)
      .get(process.pid, Number(suspending), now, this.session ?? '');
  }
  beat() {
    return this.tx(() => {
      const now = Date.now();
      if (!this.ownsWorker(now)) return false;
      this.db.prepare('UPDATE daemon SET until_ms=? WHERE id=1').run(now + ttl);
      return true;
    });
  }
  unregister(failure?: StartupFailure) {
    this.tx(() => {
      if (!this.db.prepare('DELETE FROM daemon_start WHERE id=1 AND nonce=? AND until_ms=0')
        .run(this.session ?? '').changes) return;
      const d = this.daemon();
      if (failure && !d?.stop) this.recordFailure(failure);
      this.db.prepare('DELETE FROM daemon WHERE id=1 AND pid=?').run(process.pid);
    });
  }
  stop() {
    return this.tx(() => {
      this.db.prepare('INSERT OR REPLACE INTO daemon_policy VALUES(1,1)').run();
      const pending = this.db.prepare('DELETE FROM daemon_start WHERE id=1 AND until_ms>0').run().changes;
      return { requested: !!this.db.prepare('UPDATE daemon SET stop=1 WHERE id=1').run().changes || !!pending };
    });
  }
  close() {
    this.db.close();
  }
}
