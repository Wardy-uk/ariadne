// Job state in a local SQLite file (node:sqlite, built into Node). A job is stored as its plain JSON, so the
// machine's model needs no mapping. Calls are synchronous: a dispatch reads, transitions and saves in one go.

import { DatabaseSync } from 'node:sqlite';
import type { ConfirmedAccount } from '../core/account.js';
import type { ModelUsage } from '../core/cost.js';
import type { FeedbackItem } from '../core/feedback.js';
import type { SafetyCheck } from '../core/friction.js';
import { type Job, type StepName, holdsOf } from '../core/job.js';
import type { QueuedStart } from '../core/project.js';
import { isSignInTool } from '../core/signin.js';
import type { RunItem, TriageRun } from '../core/triagerun.js';
import type { Clock, Interval, StoredInterval } from '../core/time.js';
import type { Dismissal } from '../core/upnext.js';

/** `creating`: the row is written before `git worktree add` (a crash leaves it for clean-up to find); `ready`: set up. */
export type WorkspaceState = 'creating' | 'ready';

/**
 * Where a job's work happens. The runner's business, not the machine's. A job has one row per repo (D41, MR1): the
 * primary's has no `repo` (it is the one `getWorkspace` returns, in the shape it always had), an extra's names its repo.
 */
export interface Workspace {
  jobId: string;
  worktree: string;
  branch: string;
  /** The branch the job started from: the PR's target. */
  baseBranch: string;
  /** The commit the job started from: the reviewer's diff is against it. */
  baseCommit: string;
  /** An extra repo's name (also its subfolder in the job folder). Missing: this is the primary's row. */
  repo?: string;
  /** An extra's checkout. Missing for the primary, whose path is the job's `repoPath`. */
  repoPath?: string;
  /** Missing reads as `ready`, as every row saved before this part (see `workspaceReady`). */
  state?: WorkspaceState;
  /** An extra's place after the primary (1, 2): `getWorkspaces` is in this order. Missing: the next free place. */
  position?: number;
  /**
   * True once ARIADNE made this repo's branch (`git worktree add -b` went through), recorded for clean-up (MR4): only a branch
   * the job made may be deleted. Only a multi-repo job's rows carry it; never cleared once set.
   */
  made?: boolean;
  /** True once ARIADNE pushed the branch (recorded BEFORE the push), so clean-up keeps it. Multi-repo rows only; never cleared. */
  pushed?: boolean;
}

/** A row with no state is a ready one: every workspace saved before `state` existed was made and set up. */
export function workspaceReady(w: Workspace): boolean {
  return (w.state ?? 'ready') === 'ready';
}

interface WorkspaceRow {
  job_id: string;
  repo: string;
  position: number;
  repo_path: string | null;
  worktree: string;
  branch: string;
  base_branch: string;
  base_commit: string;
  state: string | null;
  branch_made: number | null;
  pushed: number | null;
}

function workspaceOf(r: WorkspaceRow): Workspace {
  const w: Workspace = { jobId: r.job_id, worktree: r.worktree, branch: r.branch, baseBranch: r.base_branch, baseCommit: r.base_commit };
  // Only what was saved: a primary saved before this part reads with exactly the five fields it had.
  if (r.repo !== '') w.repo = r.repo;
  if (r.repo_path !== null) w.repoPath = r.repo_path;
  if (r.state === 'creating' || r.state === 'ready') w.state = r.state;
  if (r.repo !== '') w.position = Number(r.position);
  if (r.branch_made === 1) w.made = true;
  if (r.pushed === 1) w.pushed = true;
  return w;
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
  /** The claude it ran with, resolved when the app started: a resume must use the same one. */
  claudePath: string | null;
  claudeVersion: string | null;
  /** The model and effort the app started it with (`--model`, `--effort`). Null in runs saved before them. */
  model: string | null;
  effort: string | null;
  /** The model claude said it ran on (the init event's `model`, e.g. claude-sonnet-5-5), or null. */
  modelUsed: string | null;
  /**
   * The run's own token counts from the result event's `usage`, and the per-model figures from `modelUsage` (each with its
   * own reported cost; a session total on a resume, like `costUsd`). Null where the run has none: a run that ended with no
   * result event, or one saved before these were kept. Never 0 for "unknown".
   */
  inputTokens?: number | null;
  outputTokens?: number | null;
  cacheCreationTokens?: number | null;
  cacheReadTokens?: number | null;
  modelUsage?: ModelUsage | null;
  /**
   * The usage reading (the runner's `UsageReading`: when it came in, and its windows) as JSON text, taken as the run
   * ended. Null when no step had sent one yet, and in runs saved before.
   */
  usage?: string | null;
}

/** An approval card, kept after it is answered: what asked, and what Nick said. */
export interface ApprovalRecord {
  id: string;
  jobId: string;
  step: string;
  tool: string;
  summary: string;
  askedAt: string;
  answeredAt: string | null;
  /** allowed, denied, timed out, or denied because the job was closed. Null while it waits. */
  answer: string | null;
}

/** A feedback item in the outbox: queued until sent, then its key. Kept after it is sent. */
export interface FeedbackRecord {
  id: number;
  item: FeedbackItem;
  state: 'queued' | 'sent' | 'discarded';
  key: string | null;
  /** Sent as a comment on a similar open item (`key`), not a new one. */
  commented: boolean;
  /** Why it is still kept, while queued. */
  error: string | null;
  /** Sends that reached twg. */
  tries: number;
  createdAt: string;
  sentAt: string | null;
}

interface FeedbackRow {
  id: number;
  json: string;
  state: string;
  key: string | null;
  commented: number;
  error: string | null;
  tries: number;
  created_at: string;
  sent_at: string | null;
}

function feedbackOf(r: FeedbackRow): FeedbackRecord {
  return {
    id: Number(r.id),
    item: JSON.parse(r.json) as FeedbackItem,
    state: r.state === 'sent' ? 'sent' : r.state === 'discarded' ? 'discarded' : 'queued',
    key: r.key,
    commented: Number(r.commented) === 1,
    error: r.error,
    tries: Number(r.tries),
    createdAt: r.created_at,
    sentAt: r.sent_at,
  };
}

/**
 * Multi-repo jobs (D41, MR1): `workspaces` is keyed by job and repo, not by job alone. A key can't be changed with ALTER
 * TABLE, so a table that doesn't have the `repo` column yet (found by the same PRAGMA table_info the columns below use) is
 * rebuilt in one transaction: each old row becomes the job's primary row (`repo` '', place 0, no path, no state), which
 * `getWorkspace` reads back as the five fields it always had.
 */
function keyWorkspacesByRepo(db: DatabaseSync): void {
  const have = (db.prepare('PRAGMA table_info(workspaces)').all() as { name: string }[]).map((c) => c.name);
  if (have.includes('repo')) return;
  db.exec('BEGIN');
  try {
    db.exec(`
      ALTER TABLE workspaces RENAME TO workspaces_before_repo;
      CREATE TABLE workspaces (
        job_id TEXT NOT NULL, repo TEXT NOT NULL DEFAULT '', position INTEGER NOT NULL DEFAULT 0, repo_path TEXT,
        worktree TEXT NOT NULL, branch TEXT NOT NULL, base_branch TEXT NOT NULL, base_commit TEXT NOT NULL, state TEXT,
        PRIMARY KEY (job_id, repo));
      INSERT INTO workspaces (job_id, worktree, branch, base_branch, base_commit)
        SELECT job_id, worktree, branch, base_branch, base_commit FROM workspaces_before_repo;
      DROP TABLE workspaces_before_repo;
    `);
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}

/**
 * After `close()` the store answers every call quietly: a read gives nothing (`[]`, null, false, 0), a write does
 * nothing, and `close()` again does nothing. Never "database is not open": a timer or handler still in flight while the
 * app quits must not throw an uncaught exception (13 Dec 2026, restart-self hung behind Electron's error box).
 */
export class Store {
  private readonly db: DatabaseSync;
  private closed = false;

  constructor(file: string) {
    this.db = new DatabaseSync(file);
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS jobs (id TEXT PRIMARY KEY, json TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS workspaces (
        job_id TEXT NOT NULL, repo TEXT NOT NULL DEFAULT '', position INTEGER NOT NULL DEFAULT 0, repo_path TEXT,
        worktree TEXT NOT NULL, branch TEXT NOT NULL, base_branch TEXT NOT NULL, base_commit TEXT NOT NULL, state TEXT,
        PRIMARY KEY (job_id, repo));
      CREATE TABLE IF NOT EXISTS step_runs (
        id INTEGER PRIMARY KEY AUTOINCREMENT, job_id TEXT NOT NULL, step TEXT NOT NULL, session_id TEXT NOT NULL,
        pid INTEGER, started_at TEXT NOT NULL, ended_at TEXT, api_key_source TEXT, outcome TEXT,
        duration_ms INTEGER, num_turns INTEGER, cost_usd REAL);
      CREATE TABLE IF NOT EXISTS approvals (
        id TEXT PRIMARY KEY, job_id TEXT NOT NULL, step TEXT NOT NULL, tool TEXT NOT NULL, summary TEXT NOT NULL,
        asked_at TEXT NOT NULL, answered_at TEXT, answer TEXT);
      CREATE TABLE IF NOT EXISTS dismissals (key TEXT PRIMARY KEY, kind TEXT NOT NULL, until TEXT, at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS project_switches (name TEXT PRIMARY KEY, keep_going INTEGER NOT NULL, at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS start_queue (
        project TEXT NOT NULL, planned_id TEXT NOT NULL, anyway INTEGER NOT NULL, at TEXT NOT NULL,
        wont INTEGER NOT NULL DEFAULT 0, position INTEGER NOT NULL, PRIMARY KEY (project, planned_id));
      CREATE TABLE IF NOT EXISTS accounts (tool TEXT PRIMARY KEY, account_id TEXT NOT NULL, name TEXT NOT NULL, login TEXT, at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS feedback (
        id INTEGER PRIMARY KEY AUTOINCREMENT, source TEXT NOT NULL, job_id TEXT, json TEXT NOT NULL,
        state TEXT NOT NULL, key TEXT, commented INTEGER NOT NULL DEFAULT 0, error TEXT, tries INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL, sent_at TEXT);
      CREATE TABLE IF NOT EXISTS safety_checks (
        id INTEGER PRIMARY KEY AUTOINCREMENT, job_id TEXT NOT NULL, step TEXT NOT NULL, at TEXT NOT NULL,
        action_class TEXT NOT NULL, verdict TEXT NOT NULL, saved_card INTEGER NOT NULL,
        input_tokens INTEGER, output_tokens INTEGER, cache_creation_tokens INTEGER, cache_read_tokens INTEGER,
        cost_usd REAL, model_usage TEXT);
      CREATE TABLE IF NOT EXISTS time_intervals (
        id INTEGER PRIMARY KEY AUTOINCREMENT, job_id TEXT, step TEXT, stage TEXT, clock TEXT NOT NULL,
        start TEXT NOT NULL, end TEXT, kind TEXT, ref TEXT);
      CREATE INDEX IF NOT EXISTS time_intervals_job ON time_intervals (job_id);
      CREATE INDEX IF NOT EXISTS time_intervals_end ON time_intervals (end);
      CREATE TABLE IF NOT EXISTS time_state (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS triage_runs (id TEXT PRIMARY KEY, created_at TEXT NOT NULL, json TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS triage_run_items (run_id TEXT NOT NULL, key TEXT NOT NULL, position INTEGER NOT NULL, json TEXT NOT NULL, PRIMARY KEY (run_id, key));
    `);
    keyWorkspacesByRepo(this.db);
    // Multi-repo clean-up (MR4): whether the job made the branch and whether ARIADNE pushed it. Null in every row saved before.
    const workspaceColumns = (this.db.prepare('PRAGMA table_info(workspaces)').all() as { name: string }[]).map((c) => c.name);
    for (const column of ['branch_made', 'pushed']) {
      if (!workspaceColumns.includes(column)) this.db.exec(`ALTER TABLE workspaces ADD COLUMN ${column} INTEGER`);
    }
    const columns = (this.db.prepare('PRAGMA table_info(step_runs)').all() as { name: string }[]).map((c) => c.name);
    if (!columns.includes('claude_path')) this.db.exec('ALTER TABLE step_runs ADD COLUMN claude_path TEXT');
    if (!columns.includes('claude_version')) this.db.exec('ALTER TABLE step_runs ADD COLUMN claude_version TEXT');
    for (const column of ['model', 'effort', 'model_used']) {
      if (!columns.includes(column)) this.db.exec(`ALTER TABLE step_runs ADD COLUMN ${column} TEXT`);
    }
    // Cost telemetry (17 Dec 2026): tokens and per-model usage from the result event. Nullable: old rows keep nulls.
    for (const column of ['input_tokens', 'output_tokens', 'cache_creation_tokens', 'cache_read_tokens']) {
      if (!columns.includes(column)) this.db.exec(`ALTER TABLE step_runs ADD COLUMN ${column} INTEGER`);
    }
    if (!columns.includes('model_usage')) this.db.exec('ALTER TABLE step_runs ADD COLUMN model_usage TEXT');
    // Time (18 Dec 2026): the usage reading at the run's end, as JSON text; null when none was read.
    if (!columns.includes('usage')) this.db.exec('ALTER TABLE step_runs ADD COLUMN usage TEXT');
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.db.close();
  }

  /** Whether `close()` has been called: every call since answers quietly. */
  get isClosed(): boolean {
    return this.closed;
  }

  saveJob(job: Job): void {
    if (this.closed) return;
    this.db.prepare('INSERT OR REPLACE INTO jobs (id, json) VALUES (?, ?)').run(job.id, JSON.stringify(job));
  }

  getJob(id: string): Job | null {
    if (this.closed) return null;
    const row = this.db.prepare('SELECT json FROM jobs WHERE id = ?').get(id) as { json: string } | undefined;
    return row ? parseJob(row.json) : null;
  }

  allJobs(): Job[] {
    if (this.closed) return [];
    const rows = this.db.prepare('SELECT json FROM jobs').all() as { json: string }[];
    return rows.map((r) => parseJob(r.json));
  }

  /**
   * Records one repo's workspace: the primary's (no `repo`) or an extra's, replacing that repo's row and no other. An extra
   * with no `position` goes after the job's others.
   */
  saveWorkspace(w: Workspace): void {
    if (this.closed) return;
    const repo = w.repo ?? '';
    let position = 0;
    if (repo !== '') {
      if (w.position !== undefined && w.position >= 1) position = w.position;
      else {
        // Saved again with no place: it keeps the one it had, else goes after the job's others.
        const had = this.db.prepare('SELECT position FROM workspaces WHERE job_id = ? AND repo = ?').get(w.jobId, repo) as { position: number } | undefined;
        const last = this.db.prepare('SELECT COALESCE(MAX(position), 0) AS p FROM workspaces WHERE job_id = ?').get(w.jobId) as { p: number };
        position = had ? Number(had.position) : Number(last.p) + 1;
      }
    }
    // `made` and `pushed` are only ever set: a save from an older copy of the row (one read before the push) can't clear them.
    const kept = this.db.prepare('SELECT branch_made, pushed FROM workspaces WHERE job_id = ? AND repo = ?').get(w.jobId, repo) as
      | { branch_made: number | null; pushed: number | null }
      | undefined;
    const flag = (now: boolean | undefined, before: number | null | undefined): number | null => (now === true || before === 1 ? 1 : null);
    this.db
      .prepare(
        'INSERT OR REPLACE INTO workspaces (job_id, repo, position, repo_path, worktree, branch, base_branch, base_commit, state, branch_made, pushed) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      )
      .run(
        w.jobId,
        repo,
        position,
        repo === '' ? null : (w.repoPath ?? null),
        w.worktree,
        w.branch,
        w.baseBranch,
        w.baseCommit,
        w.state ?? null,
        flag(w.made, kept?.branch_made),
        flag(w.pushed, kept?.pushed),
      );
  }

  /** The job's primary workspace: the one a single-repo job has, in the shape it always had. */
  getWorkspace(jobId: string): Workspace | null {
    if (this.closed) return null;
    const r = this.db.prepare("SELECT * FROM workspaces WHERE job_id = ? AND repo = ''").get(jobId) as WorkspaceRow | undefined;
    return r ? workspaceOf(r) : null;
  }

  /** Every repo's workspace for the job: the primary first, then the extras by place. None for an unknown job. */
  getWorkspaces(jobId: string): Workspace[] {
    if (this.closed) return [];
    const rows = this.db.prepare('SELECT * FROM workspaces WHERE job_id = ? ORDER BY position, rowid').all(jobId) as unknown as WorkspaceRow[];
    return rows.map(workspaceOf);
  }

  startRun(jobId: string, step: StepName | 'chat', sessionId: string, startedAt: string): number {
    if (this.closed) return 0;
    const r = this.db
      .prepare('INSERT INTO step_runs (job_id, step, session_id, started_at) VALUES (?, ?, ?, ?)')
      .run(jobId, step, sessionId, startedAt);
    return Number(r.lastInsertRowid);
  }

  setRunPid(id: number, pid: number): void {
    if (this.closed) return;
    this.db.prepare('UPDATE step_runs SET pid = ? WHERE id = ?').run(pid, id);
  }

  setRunApiKeySource(id: number, source: string): void {
    if (this.closed) return;
    this.db.prepare('UPDATE step_runs SET api_key_source = ? WHERE id = ?').run(source, id);
  }

  setRunClaude(id: number, path: string, version: string | null): void {
    if (this.closed) return;
    this.db.prepare('UPDATE step_runs SET claude_path = ?, claude_version = ? WHERE id = ?').run(path, version, id);
  }

  /** The model and effort the run was started with. */
  setRunModel(id: number, model: string, effort: string): void {
    if (this.closed) return;
    this.db.prepare('UPDATE step_runs SET model = ?, effort = ? WHERE id = ?').run(model, effort, id);
  }

  /** The model claude reported in the run's init event. */
  setRunModelUsed(id: number, model: string): void {
    if (this.closed) return;
    this.db.prepare('UPDATE step_runs SET model_used = ? WHERE id = ?').run(model, id);
  }

  approvalAsked(a: Omit<ApprovalRecord, 'answeredAt' | 'answer'>): void {
    if (this.closed) return;
    this.db
      .prepare('INSERT OR IGNORE INTO approvals (id, job_id, step, tool, summary, asked_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(a.id, a.jobId, a.step, a.tool, a.summary, a.askedAt);
  }

  /** Records the answer, unless the card already has one. */
  approvalAnswered(id: string, answeredAt: string, answer: string): void {
    if (this.closed) return;
    this.db.prepare('UPDATE approvals SET answered_at = ?, answer = ? WHERE id = ? AND answer IS NULL').run(answeredAt, answer, id);
  }

  approvalsFor(jobId: string): ApprovalRecord[] {
    if (this.closed) return [];
    return approvalsOf(this.db.prepare('SELECT * FROM approvals WHERE job_id = ? ORDER BY asked_at').all(jobId) as Record<string, string | null>[]);
  }

  /** Every approval of every job, oldest first: the friction scorecard's input. */
  allApprovals(): ApprovalRecord[] {
    if (this.closed) return [];
    return approvalsOf(this.db.prepare('SELECT * FROM approvals ORDER BY asked_at').all() as Record<string, string | null>[]);
  }

  /**
   * One row per safety check (the quick `claude -p` call that judges a prompt): its tokens and cost as the call reported
   * them (null where it gave none, never 0), the action class, and whether it let the prompt through with no card. Never the
   * command itself. The only thing the check stores.
   */
  recordSafetyCheck(c: Omit<SafetyCheck, 'id'>): void {
    if (this.closed) return;
    this.db
      .prepare(
        'INSERT INTO safety_checks (job_id, step, at, action_class, verdict, saved_card, input_tokens, output_tokens, cache_creation_tokens, cache_read_tokens, cost_usd, model_usage) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      )
      .run(
        c.jobId,
        c.step,
        c.at,
        c.actionClass,
        c.verdict,
        c.savedCard ? 1 : 0,
        c.inputTokens,
        c.outputTokens,
        c.cacheCreationTokens,
        c.cacheReadTokens,
        c.costUsd,
        c.modelUsage ? JSON.stringify(c.modelUsage) : null,
      );
  }

  /** Every safety check, oldest first. */
  safetyChecks(): SafetyCheck[] {
    if (this.closed) return [];
    const rows = this.db.prepare('SELECT * FROM safety_checks ORDER BY id').all() as Record<string, string | number | null>[];
    return rows.map((r) => ({
      id: r.id as number,
      jobId: r.job_id as string,
      step: r.step as string,
      at: r.at as string,
      actionClass: r.action_class as string,
      verdict: r.verdict === 'allow-local' ? 'allow-local' : 'card',
      savedCard: r.saved_card === 1,
      inputTokens: (r.input_tokens as number | null) ?? null,
      outputTokens: (r.output_tokens as number | null) ?? null,
      cacheCreationTokens: (r.cache_creation_tokens as number | null) ?? null,
      cacheReadTokens: (r.cache_read_tokens as number | null) ?? null,
      costUsd: (r.cost_usd as number | null) ?? null,
      modelUsage: parseModelUsage(r.model_usage),
    }));
  }

  /** Up next's Skip or Not mine for a ticket. A later one replaces it. */
  dismiss(d: Dismissal, at: string): void {
    if (this.closed) return;
    this.db.prepare('INSERT OR REPLACE INTO dismissals (key, kind, until, at) VALUES (?, ?, ?, ?)').run(d.key, d.kind, d.until, at);
  }

  dismissals(): Dismissal[] {
    if (this.closed) return [];
    const rows = this.db.prepare('SELECT key, kind, until FROM dismissals').all() as { key: string; kind: string; until: string | null }[];
    return rows.map((r) => ({ key: r.key, kind: r.kind as Dismissal['kind'], until: r.until }));
  }

  /**
   * A project's keep going switch: off unless Nick turned it on in the window. Kept here, never in the project file,
   * so writing a project file can't turn it on.
   */
  keepGoing(project: string): boolean {
    if (this.closed) return false;
    const row = this.db.prepare('SELECT keep_going FROM project_switches WHERE name = ?').get(project) as { keep_going: number } | undefined;
    return row?.keep_going === 1;
  }

  setKeepGoing(project: string, on: boolean, at: string): void {
    if (this.closed) return;
    this.db.prepare('INSERT OR REPLACE INTO project_switches (name, keep_going, at) VALUES (?, ?, ?)').run(project, on ? 1 : 0, at);
  }

  /**
   * Nick's queued starts (Start on a planned job whose repo was busy), in the order they run. A stored request, never a
   * job: nothing but `Projects.pass` reads it to start anything.
   */
  queuedStarts(): QueuedStart[] {
    if (this.closed) return [];
    const rows = this.db.prepare('SELECT project, planned_id, anyway, at, wont, position FROM start_queue ORDER BY position, at').all() as {
      project: string;
      planned_id: string;
      anyway: number;
      at: string;
      wont: number;
      position: number;
    }[];
    return rows.map((r) => ({ project: r.project, plannedId: r.planned_id, anyway: r.anyway === 1, at: r.at, wont: r.wont === 1, position: r.position }));
  }

  /**
   * Queues a start at the end of the queue. One already queued keeps its place and its first `at`; `anyway` is only ever
   * raised (a plain Start after a Start anyway doesn't take it back).
   */
  queueStart(entry: { project: string; plannedId: string; anyway: boolean; at: string; wont: boolean }): void {
    if (this.closed) return;
    this.db
      .prepare(
        `INSERT INTO start_queue (project, planned_id, anyway, at, wont, position)
         VALUES (?, ?, ?, ?, ?, (SELECT COALESCE(MAX(position) + 1, 0) FROM start_queue))
         ON CONFLICT (project, planned_id) DO UPDATE SET anyway = MAX(anyway, excluded.anyway)`,
      )
      .run(entry.project, entry.plannedId, entry.anyway ? 1 : 0, entry.at, entry.wont ? 1 : 0);
  }

  /** Takes a start off the queue. Returns whether one was there. */
  unqueueStart(project: string, plannedId: string): boolean {
    if (this.closed) return false;
    return Number(this.db.prepare('DELETE FROM start_queue WHERE project = ? AND planned_id = ?').run(project, plannedId).changes) > 0;
  }

  /** Rewrites the queue's order: the entries named, in this order, take places 0 to n. Any other entry follows them. */
  setQueueOrder(keys: { project: string; plannedId: string }[]): void {
    if (this.closed) return;
    const rest = this.queuedStarts().filter((e) => !keys.some((k) => k.project === e.project && k.plannedId === e.plannedId));
    const all = [...keys, ...rest];
    const update = this.db.prepare('UPDATE start_queue SET position = ? WHERE project = ? AND planned_id = ?');
    this.db.exec('BEGIN');
    try {
      all.forEach((k, i) => update.run(i, k.project, k.plannedId));
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  /** The account the engineer confirmed for each tool on Setup: its id, name, login and when. Never a token. */
  confirmedAccounts(): ConfirmedAccount[] {
    if (this.closed) return [];
    const rows = this.db.prepare('SELECT tool, account_id, name, login, at FROM accounts').all() as {
      tool: string;
      account_id: string;
      name: string;
      login: string | null;
      at: string;
    }[];
    return rows.flatMap((r) => (isSignInTool(r.tool) ? [{ tool: r.tool, id: r.account_id, name: r.name, login: r.login, at: r.at }] : []));
  }

  /** Yes to "Is this you?": replaces the tool's confirmed account. Only these fields are written. */
  confirmAccount(a: ConfirmedAccount): void {
    if (this.closed) return;
    this.db.prepare('INSERT OR REPLACE INTO accounts (tool, account_id, name, login, at) VALUES (?, ?, ?, ?, ?)').run(a.tool, a.id, a.name, a.login, a.at);
  }

  /** Keeps a feedback item, queued, before any send is tried: nothing is lost if the send (or the app) fails. */
  saveFeedback(item: FeedbackItem, createdAt: string): number {
    if (this.closed) return 0;
    const r = this.db
      .prepare("INSERT INTO feedback (source, job_id, json, state, created_at) VALUES (?, ?, ?, 'queued', ?)")
      .run(item.source, item.jobId, JSON.stringify(item), createdAt);
    return Number(r.lastInsertRowid);
  }

  feedback(id: number): FeedbackRecord | null {
    if (this.closed) return null;
    const row = this.db.prepare('SELECT * FROM feedback WHERE id = ?').get(id) as FeedbackRow | undefined;
    return row ? feedbackOf(row) : null;
  }

  /** The items not sent yet, oldest first. */
  queuedFeedback(): FeedbackRecord[] {
    if (this.closed) return [];
    return (this.db.prepare("SELECT * FROM feedback WHERE state = 'queued' ORDER BY id").all() as unknown as FeedbackRow[]).map(feedbackOf);
  }

  /** Sent: the work item's key, and whether it was a comment on a similar item. Only a queued item is marked. */
  feedbackSent(id: number, key: string, commented: boolean, sentAt: string): void {
    if (this.closed) return;
    this.db
      .prepare("UPDATE feedback SET state = 'sent', key = ?, commented = ?, error = NULL, sent_at = ? WHERE id = ? AND state = 'queued'")
      .run(key, commented ? 1 : 0, sentAt, id);
  }

  /** Still queued, with why; `tried` counts a send that reached twg. */
  feedbackKept(id: number, why: string, tried: boolean): void {
    if (this.closed) return;
    this.db.prepare(`UPDATE feedback SET error = ?, tries = tries + ? WHERE id = ? AND state = 'queued'`).run(why, tried ? 1 : 0, id);
  }

  /** A queued item marked reviewed in its stored JSON; every other field is left as it was. False when nothing changed. */
  feedbackApprove(id: number): boolean {
    if (this.closed) return false;
    const row = this.db.prepare("SELECT json FROM feedback WHERE id = ? AND state = 'queued'").get(id) as { json: string } | undefined;
    if (!row) return false;
    const json = JSON.stringify({ ...(JSON.parse(row.json) as FeedbackItem), reviewed: true });
    return Number(this.db.prepare("UPDATE feedback SET json = ? WHERE id = ? AND state = 'queued'").run(json, id).changes) > 0;
  }

  /** A queued item set aside, never sent: `queuedFeedback` drops it, `agentFeedbackFor` still finds it. False when nothing changed. */
  feedbackDiscard(id: number): boolean {
    if (this.closed) return false;
    return Number(this.db.prepare("UPDATE feedback SET state = 'discarded' WHERE id = ? AND state = 'queued'").run(id).changes) > 0;
  }

  /** Agent items sent since a time (an ISO string): the daily cap counts these. */
  agentFeedbackSentSince(at: string): number {
    if (this.closed) return 0;
    const row = this.db.prepare("SELECT COUNT(*) AS n FROM feedback WHERE source = 'agent' AND state = 'sent' AND sent_at >= ?").get(at) as { n: number };
    return Number(row.n);
  }

  /** A job's agent item (the newest), sent or kept: the job screen shows its key or why. */
  agentFeedbackFor(jobId: string): FeedbackRecord | null {
    if (this.closed) return null;
    const row = this.db.prepare("SELECT * FROM feedback WHERE source = 'agent' AND job_id = ? ORDER BY id DESC LIMIT 1").get(jobId) as FeedbackRow | undefined;
    return row ? feedbackOf(row) : null;
  }

  endRun(
    id: number,
    endedAt: string,
    outcome: string,
    result: {
      durationMs?: number | null | undefined;
      numTurns?: number | null | undefined;
      costUsd?: number | null | undefined;
      usage?: { input: number | null; output: number | null; cacheCreation: number | null; cacheRead: number | null } | undefined;
      modelUsage?: ModelUsage | null | undefined;
    } = {},
  ): void {
    if (this.closed) return;
    // A run with no result event passes none of these: every one is stored null, never 0.
    this.db
      .prepare(
        'UPDATE step_runs SET ended_at = ?, outcome = ?, duration_ms = ?, num_turns = ?, cost_usd = ?, input_tokens = ?, output_tokens = ?, cache_creation_tokens = ?, cache_read_tokens = ?, model_usage = ? WHERE id = ?',
      )
      .run(
        endedAt,
        outcome,
        result.durationMs ?? null,
        result.numTurns ?? null,
        result.costUsd ?? null,
        result.usage?.input ?? null,
        result.usage?.output ?? null,
        result.usage?.cacheCreation ?? null,
        result.usage?.cacheRead ?? null,
        result.modelUsage ? JSON.stringify(result.modelUsage) : null,
        id,
      );
  }

  /** Every step run of every job, and the chat's, oldest first: the Cost screen's and `ctl cost`'s input. */
  allRuns(): StepRun[] {
    return this.runs('');
  }

  /** Runs still marked as running: after a crash, these may have left a `claude` process behind. */
  unfinishedRuns(): StepRun[] {
    return this.runs('WHERE ended_at IS NULL');
  }

  /** Runs that ended at or after `at` (ISO times, so text order is time order). Unfinished runs never match. */
  runsEndedSince(at: string): StepRun[] {
    return this.runs('WHERE ended_at IS NOT NULL AND ended_at >= ?', at);
  }

  runsFor(jobId: string): StepRun[] {
    return this.runs('WHERE job_id = ?', jobId);
  }

  /**
   * Each job's latest run that has a model (the highest id), for the cards: app steps such as open-pr record none, so
   * they never replace it. One row per job, finished or not.
   */
  latestModelRuns(): StepRun[] {
    return this.runs('WHERE model IS NOT NULL AND id IN (SELECT MAX(id) FROM step_runs WHERE model IS NOT NULL GROUP BY job_id)');
  }

  private runs(where: string, ...params: (string | number)[]): StepRun[] {
    if (this.closed) return [];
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
      claudePath: (r.claude_path as string | null) ?? null,
      claudeVersion: (r.claude_version as string | null) ?? null,
      model: (r.model as string | null) ?? null,
      effort: (r.effort as string | null) ?? null,
      modelUsed: (r.model_used as string | null) ?? null,
      inputTokens: (r.input_tokens as number | null) ?? null,
      outputTokens: (r.output_tokens as number | null) ?? null,
      cacheCreationTokens: (r.cache_creation_tokens as number | null) ?? null,
      cacheReadTokens: (r.cache_read_tokens as number | null) ?? null,
      modelUsage: parseModelUsage(r.model_usage),
      usage: (r.usage as string | null) ?? null,
    }));
  }

  /** The run with this id, or null. */
  runOf(id: number): StepRun | null {
    return this.runs('WHERE id = ?', id)[0] ?? null;
  }

  /** The usage reading at a run's end, as JSON text (null for none). */
  setRunUsage(id: number, json: string | null): void {
    if (this.closed) return;
    this.db.prepare('UPDATE step_runs SET usage = ? WHERE id = ?').run(json, id);
  }

  /** Writes one interval (a clock's stretch) and gives its id. 0 once the store is closed. */
  addInterval(i: Interval): number {
    if (this.closed) return 0;
    const r = this.db
      .prepare('INSERT INTO time_intervals (job_id, step, stage, clock, start, end, kind, ref) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(i.jobId, i.step, i.stage, i.clock, i.start, i.end, i.kind, i.ref);
    return Number(r.lastInsertRowid);
  }

  /** Sets an interval's end: closes an open one, or moves the end of an attended stretch a sample later. */
  closeInterval(id: number, end: string): void {
    if (this.closed) return;
    this.db.prepare('UPDATE time_intervals SET end = ? WHERE id = ?').run(end, id);
  }

  /** Every interval still open (no end), oldest first: after a crash these are the ones to close. */
  openIntervals(): StoredInterval[] {
    return this.intervals('WHERE end IS NULL');
  }

  /** A job's intervals of all three clocks (a gap is no job's), oldest first. Never summed: each stands on its own. */
  intervalsFor(jobId: string): StoredInterval[] {
    return this.intervals('WHERE job_id = ?', jobId);
  }

  /** Every interval of every clock, gaps included, oldest first. */
  allIntervals(): StoredInterval[] {
    return this.intervals('');
  }

  private intervals(where: string, ...params: string[]): StoredInterval[] {
    if (this.closed) return [];
    const rows = this.db.prepare(`SELECT * FROM time_intervals ${where} ORDER BY start, id`).all(...params) as Record<string, string | number | null>[];
    return rows.map((r) => ({
      id: Number(r.id),
      jobId: (r.job_id as string | null) ?? null,
      step: (r.step as string | null) ?? null,
      stage: (r.stage as string | null) ?? null,
      clock: r.clock as Clock,
      start: r.start as string,
      end: (r.end as string | null) ?? null,
      kind: (r.kind as string | null) ?? null,
      ref: (r.ref as string | null) ?? null,
    }));
  }

  /** The last time the app said it was running (ISO), or null before one. */
  lastHeartbeat(): string | null {
    if (this.closed) return null;
    const row = this.db.prepare("SELECT value FROM time_state WHERE key = 'heartbeat'").get() as { value: string } | undefined;
    return row?.value ?? null;
  }

  setHeartbeat(at: string): void {
    if (this.closed) return;
    this.db.prepare("INSERT OR REPLACE INTO time_state (key, value) VALUES ('heartbeat', ?)").run(at);
  }

  /** A triage run (src/core/triagerun.ts), replacing its row. A run survives a restart: nothing of it is kept only in memory. */
  saveTriageRun(run: TriageRun): void {
    if (this.closed) return;
    this.db.prepare('INSERT OR REPLACE INTO triage_runs (id, created_at, json) VALUES (?, ?, ?)').run(run.id, run.createdAt, JSON.stringify(run));
  }

  /** Every triage run, oldest first. */
  triageRuns(): TriageRun[] {
    if (this.closed) return [];
    const rows = this.db.prepare('SELECT json FROM triage_runs ORDER BY created_at, id').all() as { json: string }[];
    return rows.map((r) => JSON.parse(r.json) as TriageRun);
  }

  /** One key of a run, replacing its row. */
  saveTriageItem(item: RunItem): void {
    if (this.closed) return;
    this.db
      .prepare('INSERT OR REPLACE INTO triage_run_items (run_id, key, position, json) VALUES (?, ?, ?, ?)')
      .run(item.runId, item.key, item.position, JSON.stringify(item));
  }

  /** A run's items in the order the keys were given. */
  triageItems(runId: string): RunItem[] {
    if (this.closed) return [];
    const rows = this.db.prepare('SELECT json FROM triage_run_items WHERE run_id = ? ORDER BY position').all(runId) as { json: string }[];
    return rows.map((r) => JSON.parse(r.json) as RunItem);
  }
}

function approvalsOf(rows: Record<string, string | null>[]): ApprovalRecord[] {
  return rows.map((r) => ({
    id: r.id as string,
    jobId: r.job_id as string,
    step: r.step as string,
    tool: r.tool as string,
    summary: r.summary as string,
    askedAt: r.asked_at as string,
    answeredAt: r.answered_at ?? null,
    answer: r.answer ?? null,
  }));
}

/** A saved `model_usage` column: the parsed object, or null for none or text that doesn't parse as one. */
function parseModelUsage(text: string | number | null | undefined): ModelUsage | null {
  if (typeof text !== 'string') return null;
  try {
    const v = JSON.parse(text) as unknown;
    return v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as ModelUsage) : null;
  } catch {
    return null;
  }
}

/** A saved job, with fields added since it was saved filled in. */
function parseJob(json: string): Job {
  const job = {
    closed: null,
    jiraWrites: [],
    prOpenedAt: null,
    prDraft: null,
    cleared: null,
    title: null,
    summary: null,
    project: null,
    planning: null,
    prMerge: null,
    deploy: null,
    mergeWhenReady: null,
    merging: null,
    mergeError: null,
    signIn: [],
    hard: false,
    opusSteps: [],
    stepFailures: [],
    ...(JSON.parse(json) as Partial<Job>),
  } as Job;
  // Always a list: none before holds, or a single hold as saved before lists.
  return { ...job, signIn: holdsOf(job) };
}
