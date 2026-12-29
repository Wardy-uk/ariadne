// A triage run over a list of ticket keys (src/core/triagerun.ts has the rules). It reads each key once through twg, then works
// the keys oldest first as single-ticket triage jobs (`bulk: true`), one at a time, and records what happened to every key.
//
// What a run never does: write Jira, change a repo, or start a model of its own. The only twg commands here are `jira workitem
// get` and `jira workitem comment query` (workitems.ts), a triage job has no repo or checkout, and the jobs it adds are the
// ones the box's "Triage this ticket" makes (the claude call sites are the Runner's, unchanged). Approving a verdict drafts its
// Jira card through the machine, and only once no run is going: the card is Nick's to approve before anything is written.
//
// Everything is in the store (`triage_runs`, `triage_run_items`): a restart carries on from it. An item records its job id
// BEFORE the job is added, so a replay can never start a second job for it.

import type { Job } from '../core/job.js';
import type { JobEvent } from '../core/machine.js';
import { ticketTitle } from '../core/title.js';
import {
  type RunItem,
  type TriageRun,
  blockersOf,
  classify,
  itemAfterJob,
  lightCheckOf,
  newItem,
  nextAction,
  parseCorrection,
  parseLimits,
  parseRunKeyList,
  parseRunKeys,
  reviewable,
  spentOf,
} from '../core/triagerun.js';
import type { Store } from '../store/store.js';
import type { Exec } from './exec.js';
import { newJobId } from './planning.js';
import { latestCommentAt, readStatus, readTriageFacts } from './workitems.js';

/** The job a run adds: a plain triage (no repo), as the box's "Triage this ticket" makes one, marked `bulk`. */
export interface RunJobInput {
  id: string;
  request: string;
  title: string | null;
  summary: string | null;
  kind: 'triage';
  ticketKey: string;
  repoPath: '';
  baseBranch: '';
  bulk: true;
}

export interface TriageRunsOptions {
  store: Store;
  /** The runner's `add`. */
  add: (input: RunJobInput) => Promise<Job>;
  /** The runner's `dispatch`: how an approved verdict reaches its job. */
  dispatch: (jobId: string, event: JobEvent) => string | null;
  /** twg's own login runs these reads (workitems.ts); nothing else is run through it. */
  exec: Exec;
  /** Why Jira mustn't be read now (twg's account isn't confirmed), or null. A run is refused, and one going stops, saying why. */
  accountHold?: () => string | null;
  /** Who approved, as the job records it: the confirmed Jira account's name, else `you`. */
  who?: () => string;
  now?: () => Date;
  /** A run or an item changed: the window redraws. */
  onChange?: () => void;
  /** A new job's id (tests). */
  jobId?: (key: string) => string;
  runId?: () => string;
}

const message = (err: unknown): string => (err instanceof Error ? err.message : String(err));

export class TriageRuns {
  private pumping = false;
  private again = false;
  private halted = false;
  private loop: Promise<void> = Promise.resolve();

  constructor(private readonly o: TriageRunsOptions) {}

  private now(): string {
    return (this.o.now?.() ?? new Date()).toISOString();
  }

  private changed(): void {
    this.o.onChange?.();
  }

  /** The run that isn't over, if any: one run at a time. */
  active(): TriageRun | null {
    return this.o.store.triageRuns().find((r) => r.state !== 'ended') ?? null;
  }

  /** Starts a run over the keys as typed (at most 50). Returns its id, or why not (nothing is saved then). */
  start(keysText: string, maxTickets: unknown, maxSpend: unknown): { id: string } | { refused: string } {
    return this.begin(() => parseRunKeys(keysText), maxTickets, maxSpend);
  }

  /**
   * Starts a run over the keys ticked in a My tickets or By filter list, in the order given (the list's, oldest first). No 50 cap:
   * the ticket limit decides how many are triaged. Everything after the keys is `start`'s. Returns its id, or why not.
   */
  startKeys(keys: unknown, maxTickets: unknown, maxSpend: unknown): { id: string } | { refused: string } {
    return this.begin(() => parseRunKeyList(keys), maxTickets, maxSpend);
  }

  private begin(keysOf: () => string[] | string, maxTickets: unknown, maxSpend: unknown): { id: string } | { refused: string } {
    if (this.halted) return { refused: 'the app is stopping' };
    if (this.active() !== null) return { refused: 'A triage run is already going: stop it, or wait for it to end.' };
    const keys = keysOf();
    if (typeof keys === 'string') return { refused: keys };
    const limits = parseLimits(maxTickets, maxSpend);
    if (typeof limits === 'string') return { refused: limits };
    const hold = this.o.accountHold?.() ?? null;
    if (hold !== null) return { refused: hold };
    const run: TriageRun = {
      id: this.o.runId?.() ?? `run-${Date.now().toString(36)}`,
      createdAt: this.now(),
      ...limits,
      state: 'reading',
      endReason: null,
      endedAt: null,
    };
    this.o.store.saveTriageRun(run);
    keys.forEach((key, i) => this.o.store.saveTriageItem(newItem(run.id, key, i)));
    this.changed();
    this.pump();
    return { id: run.id };
  }

  /**
   * Nick's Stop: the run ends "stopped: by you", no further ticket starts, and a job already running is left to finish (it is
   * not cancelled). Returns why not, or null.
   */
  stop(): string | null {
    const run = this.active();
    if (run === null) return 'No triage run is going.';
    this.end(run, 'stopped: by you');
    return null;
  }

  /** The app is quitting: nothing more starts. */
  halt(): void {
    this.halted = true;
  }

  /** Carries on every run that isn't over (the app started), and brings every item up to date with its job. */
  resume(): void {
    this.pump();
  }

  /** A job changed: a bulk triage's state moves its item, and a finished one lets the run take its next step. */
  jobChanged(job: Job): void {
    if (job.kind === 'triage' && job.bulk === true) this.pump();
  }

  /** Resolves once no pass is going (for tests). */
  settled(): Promise<void> {
    return this.loop;
  }

  // ---- the review list

  /** Approve: records it, and drafts the verdict card once no run is going. Returns why not, or null. */
  approve(runId: string, key: string): string | null {
    return this.review(runId, key, (item) => (reviewable(item) ? { ...item, review: 'approved' } : null));
  }

  /** Correct: Nick's next step (and verdict word) kept beside the original, then approved with them. Never a model call. */
  correct(runId: string, key: string, nextStep: unknown, verdict?: unknown): string | null {
    const correction = parseCorrection(nextStep, verdict);
    if (typeof correction === 'string') return correction;
    return this.review(runId, key, (item) => (reviewable(item) ? { ...item, review: 'approved', correction } : null));
  }

  /** Skip: recorded as skipped by you; nothing is drafted. Any key but one still waiting its turn or running. */
  skip(runId: string, key: string): string | null {
    const open = (item: RunItem): boolean => item.review === null && !['unread', 'queued', 'running'].includes(item.state);
    return this.review(runId, key, (item) => (open(item) ? { ...item, review: 'skipped' } : null));
  }

  private review(runId: string, key: string, apply: (item: RunItem) => RunItem | null): string | null {
    const item = this.o.store.triageItems(runId).find((i) => i.key === key.toUpperCase());
    if (item === undefined) return `No ${key} in that run.`;
    const next = apply(item);
    if (next === null) return item.review !== null ? `${item.key} has already been decided.` : `${item.key} isn't ready for that (${item.state}).`;
    this.o.store.saveTriageItem({ ...next, reviewedAt: this.now() });
    this.flushDrafts();
    this.changed();
    return null;
  }

  /** Every approved verdict not yet drafted, once no run is going: a Jira card per verdict, each approved on its own. */
  private flushDrafts(): void {
    if (this.active() !== null) return;
    for (const run of this.o.store.triageRuns()) {
      for (const item of this.o.store.triageItems(run.id)) {
        if (item.review !== 'approved' || item.drafted || item.jobId === null) continue;
        const event = {
          type: 'TriageVerdictApproved' as const,
          by: this.o.who?.() ?? 'you',
          ...(item.correction !== null ? { correction: item.correction } : {}),
        };
        const why = this.o.dispatch(item.jobId, event);
        // Refused (the job is gone, cleared or already approved): never tried again, and the row says why.
        this.o.store.saveTriageItem({ ...item, drafted: true, ...(why !== null ? { reason: `no card drafted: ${why}` } : {}) });
      }
    }
  }

  // ---- the run

  private pump(): void {
    if (this.halted) return;
    if (this.pumping) {
      this.again = true;
      return;
    }
    this.pumping = true;
    this.loop = (async () => {
      try {
        do {
          this.again = false;
          await this.pass();
        } while (this.again && !this.halted);
      } catch {
        // A pass never takes the app down: the next change looks again.
      } finally {
        this.pumping = false;
      }
    })();
  }

  private runOf(id: string): TriageRun | undefined {
    return this.o.store.triageRuns().find((r) => r.id === id);
  }

  private async pass(): Promise<void> {
    for (const run of this.o.store.triageRuns()) {
      if (this.halted) return;
      this.refresh(run.id);
      if (run.state === 'ended') continue;
      if (run.state === 'reading' && !(await this.read(run.id))) continue;
      await this.advance(run.id);
    }
    this.flushDrafts();
  }

  /** Items follow their jobs: a verdict is done; a card, a stop or a close parks it. A parked one finishes if Nick answers it. */
  private refresh(runId: string): void {
    for (const item of this.o.store.triageItems(runId)) {
      if (item.jobId === null || (item.state !== 'running' && item.state !== 'parked')) continue;
      const job = this.o.store.getJob(item.jobId);
      if (job === null) continue;
      const now = itemAfterJob(job);
      if (item.state === 'parked' && now.state !== 'done') continue;
      if (now.state === item.state && now.reason === item.reason) continue;
      this.o.store.saveTriageItem({ ...item, state: now.state, reason: now.reason });
      this.changed();
    }
  }

  /** The reading phase: one twg read per key (a key with a job isn't read at all), the light check where it applies. */
  private async read(runId: string): Promise<boolean> {
    const jobs = new Map<string, Job>();
    for (const j of this.o.store.allJobs()) {
      if (j.ticketKey === null) continue;
      const have = jobs.get(j.ticketKey.toUpperCase());
      if (have === undefined || have.createdAt < j.createdAt) jobs.set(j.ticketKey.toUpperCase(), j);
    }
    for (const item of this.o.store.triageItems(runId).filter((i) => i.state === 'unread')) {
      const run = this.runOf(runId);
      if (this.halted || run === undefined || run.state !== 'reading') return false;
      const had = jobs.get(item.key);
      if (had !== undefined) {
        this.save({ ...item, state: 'skipped', jobId: had.id, title: had.title ?? item.title, reason: `Skipped: has a job (${had.id})` });
        continue;
      }
      const hold = this.o.accountHold?.() ?? null;
      if (hold !== null) {
        // Nothing is read while twg's account isn't confirmed, but the run isn't over: it stays `reading` and carries on when
        // the hold lifts (main.ts's setupChanged calls `resume()`). A restart reaches this before Setup's first check is back.
        return false;
      }
      try {
        const facts = await readTriageFacts(this.o.exec, item.key);
        // Stopped while twg was answering: what hasn't had its turn stays not-started.
        if (this.runOf(runId)?.state !== 'reading') return false;
        const read: RunItem = {
          ...item,
          title: facts.summary || null,
          status: facts.status || null,
          created: facts.created || null,
          assignee: facts.assignee,
          blockers: blockersOf(facts.links),
        };
        const kind = classify(item.key, facts.status, false);
        if (kind === 'review-chase') {
          this.save({ ...read, state: 'review-chase', reason: `${facts.status}, ${facts.assignee === null ? 'unassigned' : `assigned to ${facts.assignee}`}` });
        } else if (kind === 'light') {
          const light = await this.lightCheck(item.key, facts.status, read.blockers);
          if (this.runOf(runId)?.state !== 'reading') return false;
          this.save({ ...read, state: 'light', light });
        } else {
          this.save({ ...read, state: 'queued' });
        }
      } catch (err) {
        // A read that fails parks that key and the run goes on.
        this.save({ ...item, state: 'parked', reason: `read failed: ${message(err).slice(0, 200)}` });
      }
    }
    const run = this.runOf(runId);
    if (run === undefined || run.state !== 'reading') return false;
    this.o.store.saveTriageRun({ ...run, state: 'running' });
    this.changed();
    return true;
  }

  /** Blocked or waiting: the status, the linked blockers' statuses and the latest comment date, no model. */
  private async lightCheck(key: string, status: string, blockers: string[]): Promise<NonNullable<RunItem['light']>> {
    const read = async <T>(f: () => Promise<T>): Promise<T | null> => f().catch(() => null);
    const states: { key: string; status: string | null }[] = [];
    for (const b of blockers) states.push({ key: b, status: await read(() => readStatus(this.o.exec, b)) });
    return lightCheckOf(status, states, await read(() => latestCommentAt(this.o.exec, key)));
  }

  /** One job at a time, until a limit or the end: the limits are checked here, before a start, never mid-run. */
  private async advance(runId: string): Promise<void> {
    for (;;) {
      const run = this.runOf(runId);
      if (this.halted || run === undefined || run.state !== 'running') return;
      const items = this.o.store.triageItems(runId);
      // Recorded as running, but its job was never added (the app stopped between the two): add it, with the same id.
      const orphan = items.find((i) => i.state === 'running' && i.jobId !== null && this.o.store.getJob(i.jobId) === null);
      if (orphan !== undefined) {
        await this.addJob(orphan);
        continue;
      }
      const next = nextAction(run, items, spentOf(items, (id) => this.o.store.runsFor(id)));
      if (next.do === 'wait') return;
      if (next.do === 'end') {
        this.end(run, next.reason);
        return;
      }
      const item = items.find((i) => i.key === next.key) as RunItem;
      const started: RunItem = { ...item, state: 'running', jobId: this.o.jobId?.(item.key) ?? newJobId(item.key), reason: null };
      // The id is saved before the job exists: a replay sees it and never makes a second job.
      this.save(started);
      await this.addJob(started);
    }
  }

  private async addJob(item: RunItem): Promise<void> {
    if (item.jobId === null) return;
    try {
      await this.o.add({
        id: item.jobId,
        request: `Triage ${item.key}`,
        title: ticketTitle(item.key, item.title),
        summary: item.title,
        kind: 'triage',
        ticketKey: item.key,
        repoPath: '',
        baseBranch: '',
        bulk: true,
      });
    } catch (err) {
      this.save({ ...item, state: 'parked', jobId: null, reason: `couldn't start: ${message(err).slice(0, 200)}` });
    }
  }

  /** Ends the run: what hasn't had its turn stays `not-started` in the list. Jobs already running are left alone. */
  private end(run: TriageRun, reason: string): void {
    for (const item of this.o.store.triageItems(run.id)) {
      if (item.state === 'queued' || item.state === 'unread') this.o.store.saveTriageItem({ ...item, state: 'not-started' });
    }
    this.o.store.saveTriageRun({ ...run, state: 'ended', endReason: reason, endedAt: this.now() });
    this.changed();
    // The run is over: approvals made while it went are drafted now.
    this.flushDrafts();
    this.changed();
  }

  private save(item: RunItem): void {
    this.o.store.saveTriageItem(item);
    this.changed();
  }
}
