// Job state in a local SQLite file (node:sqlite, built into Node). A job is stored as its plain JSON, so the
// machine's model needs no mapping. Calls are synchronous: a dispatch reads, transitions and saves in one go.

import { DatabaseSync } from 'node:sqlite';
import type { Job, StepName } from '../core/job.js';

/** Where a job's work happens. The runner's business, not the machine's. */
export interface Workspace {
  jobId: string;
  worktree: string;
  branch: string;
  /** The branch the job started from: the PR's target. */
  baseBranch: string;
  /** The commit the job started from: the reviewer's diff is against it. */
  baseCommit: string;
}

/** One run of `claude` for a step. Kept as proof of how it ran, and to measure time and usage. */
export interface StepRun {
  id: number;
  jobId: string;
  step: StepName;
  sessionId: string;
  pid: number | null;
  startedAt: string;
  endedAt: string | null;
  /** From the run's init event. "none" means it ran on the claude.ai login, not a key. */
  apiKeySource: string | null;
  /** finished, question, failed, or interrupted (the app stopped while it ran). */
  outcome: string | null;
  durationMs: number | null;
  numTurns: number | null;
  /** A list-price estimate from the result event, not billing. A rough measure of seat usage. */
  costUsd: number | null;
}

export class Store {
  private readonly db: DatabaseSync;

  constructor(file: string) {
    this.db = new DatabaseSync(file);
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS jobs (id TEXT PRIMARY KEY, json TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS workspaces (
        job_id TEXT PRIMARY KEY, worktree TEXT NOT NULL, branch TEXT NOT NULL,
        base_branch TEXT NOT NULL, base_commit TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS step_runs (
        id INTEGER PRIMARY KEY AUTOINCREMENT, job_id TEXT NOT NULL, step TEXT NOT NULL, session_id TEXT NOT NULL,
        pid INTEGER, started_at TEXT NOT NULL, ended_at TEXT, api_key_source TEXT, outcome TEXT,
        duration_ms INTEGER, num_turns INTEGER, cost_usd REAL);
    `);
  }

  close(): void {
    this.db.close();
  }

  saveJob(job: Job): void {
    this.db.prepare('INSERT OR REPLACE INTO jobs (id, json) VALUES (?, ?)').run(job.id, JSON.stringify(job));
  }

  getJob(id: string): Job | null {
    const row = this.db.prepare('SELECT json FROM jobs WHERE id = ?').get(id) as { json: string } | undefined;
    return row ? (JSON.parse(row.json) as Job) : null;
  }

  allJobs(): Job[] {
    const rows = this.db.prepare('SELECT json FROM jobs').all() as { json: string }[];
    return rows.map((r) => JSON.parse(r.json) as Job);
  }

  saveWorkspace(w: Workspace): void {
    this.db
      .prepare('INSERT OR REPLACE INTO workspaces VALUES (?, ?, ?, ?, ?)')
      .run(w.jobId, w.worktree, w.branch, w.baseBranch, w.baseCommit);
  }

  getWorkspace(jobId: string): Workspace | null {
    const r = this.db.prepare('SELECT * FROM workspaces WHERE job_id = ?').get(jobId) as
      | { job_id: string; worktree: string; branch: string; base_branch: string; base_commit: string }
      | undefined;
    if (!r) return null;
    return { jobId: r.job_id, worktree: r.worktree, branch: r.branch, baseBranch: r.base_branch, baseCommit: r.base_commit };
  }

  startRun(jobId: string, step: StepName, sessionId: string, startedAt: string): number {
    const r = this.db
      .prepare('INSERT INTO step_runs (job_id, step, session_id, started_at) VALUES (?, ?, ?, ?)')
      .run(jobId, step, sessionId, startedAt);
    return Number(r.lastInsertRowid);
  }

  setRunPid(id: number, pid: number): void {
    this.db.prepare('UPDATE step_runs SET pid = ? WHERE id = ?').run(pid, id);
  }

  setRunApiKeySource(id: number, source: string): void {
    this.db.prepare('UPDATE step_runs SET api_key_source = ? WHERE id = ?').run(source, id);
  }

  endRun(
    id: number,
    endedAt: string,
    outcome: string,
    result: { durationMs?: number | null | undefined; numTurns?: number | null | undefined; costUsd?: number | null | undefined } = {},
  ): void {
    this.db
      .prepare('UPDATE step_runs SET ended_at = ?, outcome = ?, duration_ms = ?, num_turns = ?, cost_usd = ? WHERE id = ?')
      .run(endedAt, outcome, result.durationMs ?? null, result.numTurns ?? null, result.costUsd ?? null, id);
  }

  /** Runs still marked as running: after a crash, these may have left a `claude` process behind. */
  unfinishedRuns(): StepRun[] {
    return this.runs('WHERE ended_at IS NULL');
  }

  runsFor(jobId: string): StepRun[] {
    return this.runs('WHERE job_id = ?', jobId);
  }

  private runs(where: string, ...params: string[]): StepRun[] {
    const rows = this.db.prepare(`SELECT * FROM step_runs ${where} ORDER BY id`).all(...params) as Record<
      string,
      string | number | null
    >[];
    return rows.map((r) => ({
      id: r.id as number,
      jobId: r.job_id as string,
      step: r.step as StepName,
      sessionId: r.session_id as string,
      pid: r.pid as number | null,
      startedAt: r.started_at as string,
      endedAt: r.ended_at as string | null,
      apiKeySource: r.api_key_source as string | null,
      outcome: r.outcome as string | null,
      durationMs: r.duration_ms as number | null,
      numTurns: r.num_turns as number | null,
      costUsd: r.cost_usd as number | null,
    }));
  }
}
