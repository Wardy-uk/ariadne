// The session runner: all of the I/O around the pure machine. It feeds events in, saves the job, and carries out
// the effects: a `claude -p` run per step, the PR steps, approvals and notices. Job state is in SQLite, so the
// app can stop at any moment and carry on when it starts again.

import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { type Job, type NewJob, type StepName, createJob } from '../core/job.js';
import { type Effect, type JobEvent, type StepCheck, type StepOutcome, transition } from '../core/machine.js';
import { DEFAULT_SLOTS, jobsToStart } from '../core/scheduler.js';
import type { Store, Workspace } from '../store/store.js';
import { ApprovalServer, type ExtraRoute } from './approvals.js';
import { type ClaudeCommand, type RunResult, type RunningClaude, checkSubscription, childEnv, startClaude, stepArgs } from './claude.js';
import { type Exec, exec as realExec } from './exec.js';
import { gatherCheck, handoverPath, readHandover, removeHandover } from './handover.js';
import { checkPr, openPr } from './pr.js';
import { killIfStill } from './processes.js';
import { stepPrompt } from './prompts.js';
import { createWorktree } from './worktree.js';

export interface RunnerOptions {
  store: Store;
  /** Worktrees and per-step settings files go here. Keep it outside any folder with a CLAUDE.md. */
  dataDir: string;
  claude: ClaudeCommand;
  /** Absolute path to hook/permission-request.mjs. */
  hookScript: string;
  /** How long an approval may wait before the step is paused as a question. */
  approvalTimeoutMs: number;
  slots?: number;
  exec?: Exec;
  env?: NodeJS.ProcessEnv;
  now?: () => string;
  notify?: (jobId: string, text: string) => void;
  extraRoute?: ExtraRoute;
}

/** A step's run in progress. */
interface Live {
  claude: RunningClaude | null;
  /** Set when an approval waited too long and the step was ended for it. */
  approvalTimedOut: string | null;
  /** Set when the run must not go on, e.g. it is not on the claude.ai login. */
  refused: string | null;
}

export class Runner {
  private readonly store: Store;
  private readonly server: ApprovalServer;
  private readonly exec: Exec;
  private readonly env: NodeJS.ProcessEnv;
  private readonly now: () => string;
  private readonly live = new Map<string, Live>();
  private port = 0;
  private depth = 0;
  private scheduling = false;
  private halted = false;

  constructor(private readonly opts: RunnerOptions) {
    this.store = opts.store;
    this.exec = opts.exec ?? realExec;
    this.env = childEnv(opts.env ?? process.env);
    this.now = opts.now ?? (() => new Date().toISOString());
    this.server = new ApprovalServer(
      {
        requested: (jobId, approval) => {
          if (!this.live.has(jobId)) return 'No step of this job is running in the work-loop app.';
          return this.dispatch(jobId, { type: 'ApprovalRequested', approval });
        },
        timedOut: (jobId, approval) => {
          const live = this.live.get(jobId);
          if (!live) return;
          live.approvalTimedOut = approval.summary;
          live.claude?.kill();
        },
      },
      opts.approvalTimeoutMs,
      opts.extraRoute ?? null,
    );
  }

  get serverPort(): number {
    return this.port;
  }

  /** Starts the app's side: the approval server, then picks up whatever was running when it last stopped. */
  async start(): Promise<void> {
    this.port = await this.server.listen();
    for (const run of this.store.unfinishedRuns()) {
      if (run.pid !== null) killIfStill(run.pid, this.opts.claude.file);
      this.store.endRun(run.id, this.now(), 'interrupted');
    }
    for (const job of this.store.allJobs()) {
      if (job.running) this.dispatch(job.id, { type: 'AppRestarted' });
    }
    this.schedule();
  }

  /** Quits: ends running steps. They carry on from their sessions when the app starts again. */
  stop(): void {
    this.halted = true;
    for (const live of this.live.values()) live.claude?.kill();
    this.server.close();
  }

  /** Stops as a crash would: running steps are left running. Only for testing a restart. */
  halt(): void {
    this.halted = true;
    this.server.close();
  }

  add(input: NewJob): Job {
    // The id goes into a branch name, a URL and a hook command: letters, digits, - and _ only.
    if (!/^[\w-]+$/.test(input.id)) throw new Error(`job id "${input.id}" may only use letters, digits, - and _`);
    const job = createJob(input, this.now());
    this.store.saveJob(job);
    this.schedule();
    return this.store.getJob(job.id) ?? job;
  }

  /** Feeds an event to a job. Returns null, or why the event does not apply. */
  dispatch(jobId: string, event: JobEvent): string | null {
    if (this.halted) return 'the app is stopping';
    const before = this.store.getJob(jobId);
    if (!before) return `no job ${jobId}`;
    const t = transition(before, event, this.now());
    if (t.rejected !== null) return t.rejected;
    this.store.saveJob(t.job);
    this.depth++;
    try {
      for (const effect of t.effects) this.carryOut(before, t.job, effect);
    } finally {
      this.depth--;
    }
    if (this.depth === 0) this.schedule();
    return null;
  }

  /** Nick's answer to an approval card, found by its id across jobs. */
  answerApproval(approvalId: string, allow: boolean): string | null {
    const job = this.store.allJobs().find((j) => j.approvals.some((a) => a.id === approvalId));
    if (!job) return `no approval ${approvalId} is pending`;
    return this.dispatch(job.id, { type: 'ApprovalAnswered', id: approvalId, allow });
  }

  private schedule(): void {
    if (this.scheduling || this.halted) return;
    this.scheduling = true;
    try {
      for (const job of jobsToStart(this.store.allJobs(), this.opts.slots ?? DEFAULT_SLOTS)) {
        this.dispatch(job.id, { type: 'SlotGranted' });
      }
    } finally {
      this.scheduling = false;
    }
  }

  private carryOut(before: Job, after: Job, effect: Effect): void {
    switch (effect.type) {
      case 'Notify':
        this.opts.notify?.(after.id, effect.text);
        return;
      case 'AnswerApproval':
        this.server.answer(effect.id, effect.allow);
        return;
      case 'RunStep':
        void this.runStep(after.id, effect, before.waiting?.kind === 'question');
        return;
      case 'OpenPr':
        void this.appStep(after.id, 'open-pr', async (w, job) => ({
          prUrl: await openPr(this.exec, w, job, effect.pushBranch, effect.openFindings),
        }));
        return;
      case 'CheckPr':
        void this.appStep(after.id, 'check-pr', (w) => checkPr(this.exec, w));
        return;
    }
  }

  private async runStep(jobId: string, e: Extract<Effect, { type: 'RunStep' }>, answering: boolean): Promise<void> {
    const live: Live = { claude: null, approvalTimedOut: null, refused: null };
    this.live.set(jobId, live);
    let outcome: StepOutcome;
    let runId: number | null = null;
    let result: RunResult | null = null;
    try {
      const refusal = await checkSubscription(this.exec, this.opts.claude, this.env);
      if (refusal !== null) throw new Error(refusal);
      const job = this.mustGetJob(jobId);
      const w = await this.workspace(job);
      let resume = e.session.mode === 'resume';
      const sessionId = e.session.mode === 'resume' ? e.session.sessionId : randomUUID();
      if (!resume) {
        // Before spawning, so a crash before the session's first event still leaves an id to resume.
        const rejected = this.dispatch(jobId, { type: 'SessionStarted', step: e.step, sessionId });
        if (rejected !== null) throw new Error(rejected);
      }

      const question = readHandover(w.worktree, 'question.md');
      removeHandover(w.worktree, 'question.md');
      const prompt = stepPrompt(
        e.step,
        { request: job.request, ticketKey: job.ticketKey, baseCommit: w.baseCommit },
        e.message,
        answering ? question : null,
      );
      const settingsFile = this.writeSettings(jobId);

      const runOnce = (): { id: number; done: Promise<RunResult> } => {
        const id = this.store.startRun(jobId, e.step, sessionId, this.now());
        const claude = startClaude(
          this.opts.claude,
          stepArgs({ prompt, sessionId, resume, settingsFile, strictMcp: true }),
          w.worktree,
          this.env,
          (init) => {
            if (this.halted) return;
            this.store.setRunApiKeySource(id, init.apiKeySource);
            if (init.apiKeySource !== 'none') {
              live.refused = `the step ran with apiKeySource "${init.apiKeySource}", not the claude.ai login, so the app ended it`;
              claude.kill();
            }
          },
        );
        live.claude = claude;
        if (claude.pid !== undefined) this.store.setRunPid(id, claude.pid);
        return { id, done: claude.done };
      };

      let attempt = runOnce();
      runId = attempt.id;
      result = await attempt.done;
      if (this.halted) return;
      if (resume && result.init === null && /no conversation found/i.test(result.stderrTail)) {
        // The app stopped before the session was first written. Start it under the same id.
        this.store.endRun(attempt.id, this.now(), 'no-session');
        resume = false;
        attempt = runOnce();
        runId = attempt.id;
        result = await attempt.done;
        if (this.halted) return;
      }
      outcome = await this.outcomeOf(e.step, result, live, w);
    } catch (err) {
      if (this.halted) return;
      outcome = { kind: 'failed', reason: err instanceof Error ? err.message : String(err) };
    } finally {
      if (this.live.get(jobId) === live) this.live.delete(jobId);
    }
    if (runId !== null) {
      const r = result?.result;
      this.store.endRun(runId, this.now(), outcome.kind, { durationMs: r?.durationMs, numTurns: r?.numTurns, costUsd: r?.costUsd });
    }
    this.dispatch(jobId, { type: 'StepEnded', step: e.step, outcome });
  }

  private async outcomeOf(step: StepName, result: RunResult, live: Live, w: Workspace): Promise<StepOutcome> {
    if (live.refused !== null) return { kind: 'failed', reason: live.refused };
    if (live.approvalTimedOut !== null) {
      const minutes = Math.round(this.opts.approvalTimeoutMs / 60000);
      const text =
        `A permission prompt waited ${minutes} min with no answer, so the step was paused: ${live.approvalTimedOut}. ` +
        `Answer to carry on; the step will ask for it again.`;
      writeFileSync(handoverPath(w.worktree, 'question.md'), text);
      return { kind: 'question', text };
    }
    if (result.init === null) {
      return { kind: 'failed', reason: `claude did not start (exit ${result.exitCode}): ${result.stderrTail.slice(0, 300)}` };
    }
    if (result.result === null) {
      return { kind: 'failed', reason: `claude ended without a result (exit ${result.exitCode}): ${result.stderrTail.slice(0, 300)}` };
    }
    if (result.result.isError || result.result.subtype !== 'success') {
      return { kind: 'failed', reason: `${result.result.subtype}: ${result.result.text.slice(0, 300)}` };
    }
    const question = readHandover(w.worktree, 'question.md')?.trim();
    if (question) return { kind: 'question', text: question };
    return { kind: 'finished', check: await gatherCheck(this.exec, step, w) };
  }

  private async appStep(
    jobId: string,
    step: 'open-pr' | 'check-pr',
    work: (w: Workspace, job: Job) => Promise<StepCheck>,
  ): Promise<void> {
    let outcome: StepOutcome;
    try {
      const job = this.mustGetJob(jobId);
      const w = this.store.getWorkspace(jobId);
      if (!w) throw new Error('the job has no worktree');
      outcome = { kind: 'finished', check: await work(w, job) };
    } catch (err) {
      outcome = { kind: 'failed', reason: err instanceof Error ? err.message : String(err) };
    }
    if (this.halted) return;
    this.dispatch(jobId, { type: 'StepEnded', step, outcome });
  }

  private async workspace(job: Job): Promise<Workspace> {
    const known = this.store.getWorkspace(job.id);
    if (known) {
      if (!existsSync(known.worktree)) throw new Error(`the job's worktree is gone: ${known.worktree}`);
      return known;
    }
    const w = await createWorktree(this.exec, job.repoPath, join(this.opts.dataDir, 'worktrees', job.id), job.id);
    this.store.saveWorkspace(w);
    return w;
  }

  /** The step's settings: the PermissionRequest hook, pointed at this run of the app. */
  private writeSettings(jobId: string): string {
    const dir = join(this.opts.dataDir, 'settings');
    mkdirSync(dir, { recursive: true });
    const slash = (p: string): string => p.replace(/\\/g, '/');
    const command = `"${slash(process.execPath)}" "${slash(this.opts.hookScript)}" http://127.0.0.1:${this.port}/permission/${jobId}`;
    const timeout = Math.ceil(this.opts.approvalTimeoutMs / 1000) + 60;
    const settings = { hooks: { PermissionRequest: [{ matcher: '*', hooks: [{ type: 'command', command, timeout }] }] } };
    const file = join(dir, `${jobId}.json`);
    writeFileSync(file, JSON.stringify(settings, null, 2));
    return file;
  }

  private mustGetJob(id: string): Job {
    const job = this.store.getJob(id);
    if (!job) throw new Error(`no job ${id}`);
    return job;
  }
}
