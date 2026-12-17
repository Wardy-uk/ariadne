// The chat's turns: one `claude -p` per message, on Nick's login, with Read, Grep and Glob over a masked copy of
// ARIADNE's state. Read-only in this slice: nothing here changes a job, a project, a repo entry or a setting, and every
// file written is under <data>/chat/ (`under` refuses any other place). docs/pilot.md says what the chat can do.

import { randomUUID } from 'node:crypto';
import { closeSync, existsSync, fstatSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, renameSync, rmSync, rmdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import { itemTitle } from '../core/title.js';
import {
  CHAT_RUN_ID,
  type ChatConversation,
  type ChatJob,
  type ChatMessage,
  type ChatRun,
  type ChatView,
  JOB_FILES,
  type JobFile,
  LOG_LINES,
  archiveName,
  chatArgs,
  chatSettings,
  maskText,
  newConversation,
  parseConversation,
  snapshotOf,
  toolLine,
} from '../core/chat.js';
import type { Job } from '../core/job.js';
import { type Effort, type ModelSettings, modelFor } from '../core/models.js';
import { deployStatus, nowLine, waitItems, waitLabel } from '../app/board.js';
import { type ClaudeCommand, type RunResult, type RunningClaude, checkSubscription, childEnv, startClaude } from './claude.js';
import type { Exec } from './exec.js';
import type { Store } from '../store/store.js';

export interface ChatOptions {
  dataDir: string;
  store: Store;
  /** The claude the app runs; null while none is found. */
  claude: () => ClaudeCommand | null;
  exec: Exec;
  env?: NodeJS.ProcessEnv;
  /** Options' rows: the chat's model and effort are the `chat` row. Read fresh each turn. */
  modelSettings: () => ModelSettings;
  /** The projects as the window shows them (`Projects.views()`), as data. */
  projects: () => unknown;
  /** A job's handover file (brief.md, plan.md ...) where its worktree still has it. */
  jobFile: (job: Job, name: JobFile) => string | null;
  /** The conversation or a turn's state changed: the window redraws. */
  onChange?: () => void;
  now?: () => string;
  newId?: () => string;
}

/** One job as the chat is told of it: the card's own words (`waitLabel`, `nowLine`, `deployStatus`). */
export function chatJobOf(job: Job): ChatJob {
  return {
    id: job.id,
    title: itemTitle(job),
    kind: job.kind,
    ticket: job.ticketKey,
    repo: job.repoPath.split(/[\\/]/).filter(Boolean).pop() ?? '',
    stage: job.stage,
    step: job.step,
    running: job.running,
    waits: waitItems(job).map((item) => waitLabel(item)),
    stopped: job.stopped?.reason ?? null,
    closed: job.closed?.reason ?? null,
    cleared: job.cleared !== null,
    pr: job.prUrl,
    deploy: deployStatus(job),
    now: nowLine(job),
    project: job.project ? `${job.project.project} / ${job.project.plannedId}` : (job.planning?.project ?? null),
    request: job.request,
  };
}

/** The last `lines` lines of a text file, read from its last 64 KB. Never throws. */
function tailLines(file: string, lines: number): string[] {
  try {
    const fd = openSync(file, 'r');
    try {
      const size = fstatSync(fd).size;
      const length = Math.min(size, 64 * 1024);
      const buffer = Buffer.alloc(length);
      readSync(fd, buffer, 0, length, size - length);
      const all = buffer.toString('utf8').split(/\r?\n/);
      return all.slice(size > length ? 1 : 0).filter((l) => l !== '').slice(-lines);
    } finally {
      closeSync(fd);
    }
  } catch {
    return [];
  }
}

/** A settings file as parsed, `{ error }` when it doesn't, null when there is none. */
function readJson(file: string): unknown {
  if (!existsSync(file)) return null;
  try {
    return JSON.parse(readFileSync(file, 'utf8')) as unknown;
  } catch (err) {
    return { error: `${file.split(/[\\/]/).pop() ?? 'the file'} doesn't parse: ${err instanceof Error ? err.message : String(err)}` };
  }
}

export class Chat {
  private readonly dir: string;
  private conv: ChatConversation;
  private current: RunningClaude | null = null;
  private busy = false;
  private stopped = false;
  private error: string | null = null;

  constructor(private readonly opts: ChatOptions) {
    this.dir = resolve(opts.dataDir, 'chat');
    this.conv = this.load();
  }

  private now(): string {
    return (this.opts.now ?? ((): string => new Date().toISOString()))();
  }

  private id(): string {
    return (this.opts.newId ?? randomUUID)();
  }

  /** A path inside the chat's folder. Every write the chat makes goes through here: any other place throws. */
  private under(...parts: string[]): string {
    const path = resolve(this.dir, ...parts);
    if (path !== this.dir && !path.startsWith(this.dir + sep)) throw new Error(`the chat only writes under ${this.dir}`);
    return path;
  }

  private load(): ChatConversation {
    const file = this.under('conversation.json');
    if (existsSync(file)) {
      try {
        const read = parseConversation(JSON.parse(readFileSync(file, 'utf8')) as unknown);
        if (read !== null) return read;
      } catch {
        // Falls through: a file that doesn't read is put aside below, never written over.
      }
      const to = this.under('old', `unreadable-${archiveName(this.now())}.json`);
      mkdirSync(dirname(to), { recursive: true });
      renameSync(file, to);
    }
    return newConversation(this.id(), this.now());
  }

  private save(): void {
    const file = this.under('conversation.json');
    const tmp = this.under(`.conversation.${randomUUID().slice(0, 8)}.tmp`);
    const folder = this.under();
    mkdirSync(folder, { recursive: true });
    writeFileSync(tmp, `${JSON.stringify(this.conv, null, 2)}\n`);
    try {
      renameSync(tmp, file);
    } finally {
      rmSync(tmp, { force: true });
    }
  }

  view(): ChatView {
    return { messages: this.conv.messages.map((m) => ({ ...m })), busy: this.busy, error: this.error };
  }

  /** Files the conversation away under old/ and starts an empty one on a new session. Refused while a reply is coming. */
  newChat(): string | null {
    if (this.busy) return 'A reply is still coming: New chat is possible once it has arrived.';
    if (this.conv.messages.length > 0) {
      const from = this.under('conversation.json');
      const to = this.under('old', `${archiveName(this.now())}.json`);
      mkdirSync(dirname(to), { recursive: true });
      this.save();
      renameSync(from, to);
    }
    this.conv = newConversation(this.id(), this.now());
    this.error = null;
    this.opts.onChange?.();
    return null;
  }

  /** The app is quitting: a running turn is ended. */
  stop(): void {
    this.stopped = true;
    this.current?.kill();
  }

  /**
   * Takes the last copy's files away, one file at a time (the app deletes nothing recursively), and the folders a job's
   * files were in once they are empty.
   */
  private clearContext(parts: string[] = []): void {
    const folder = this.under('context', ...parts);
    if (!existsSync(folder)) return;
    for (const e of readdirSync(folder, { withFileTypes: true })) {
      if (e.isDirectory()) this.clearContext([...parts, e.name]);
      else {
        const file = this.under('context', ...parts, e.name);
        rmSync(file, { force: true });
      }
    }
    if (parts.length > 0) {
      try {
        rmdirSync(folder);
      } catch {
        // Something is still in it: the next copy writes over it.
      }
    }
  }

  /** The files the chat reads, rewritten from the app's state as it is now. */
  private writeSnapshot(): void {
    const { store, dataDir } = this.opts;
    const jobs = store.allJobs();
    const runs: ChatRun[] = [...jobs.map((j) => j.id), CHAT_RUN_ID].flatMap((id) =>
      store.runsFor(id).map((r) => ({
        job: r.jobId,
        step: r.step,
        model: r.model,
        effort: r.effort,
        startedAt: r.startedAt,
        endedAt: r.endedAt,
        outcome: r.outcome,
        durationMs: r.durationMs,
        costUsd: r.costUsd,
      })),
    );
    const logs = join(dataDir, 'logs');
    const logLines = existsSync(logs)
      ? readdirSync(logs)
          .filter((f) => f.endsWith('.log'))
          .sort()
          .flatMap((f) => tailLines(join(logs, f), LOG_LINES / 2).map((l) => `[${f}] ${l}`))
      : [];
    const files = jobs
      .filter((j) => j.cleared === null)
      .flatMap((j) => JOB_FILES.flatMap((name) => ((text) => (text === null ? [] : [{ jobId: j.id, name, text }]))(this.opts.jobFile(j, name))));
    const snapshot = snapshotOf({
      now: this.now(),
      jobs: jobs.map(chatJobOf),
      projects: this.opts.projects(),
      runs,
      repos: readJson(join(dataDir, 'repos.json')),
      feedback: readJson(join(dataDir, 'feedback.json')),
      logLines,
      files,
    });
    this.clearContext();
    const folder = this.under('context');
    mkdirSync(folder, { recursive: true });
    for (const f of snapshot) {
      const file = this.under('context', ...f.path.split('/'));
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, f.text);
    }
  }

  /**
   * One turn. Returns why it didn't run (a second Send while a turn runs, nothing typed), or null once the turn has
   * been taken on: its end, and any failure of claude, show in the view. Never throws.
   */
  async send(text: string): Promise<string | null> {
    const typed = text.trim();
    if (typed === '') return 'Type a message first.';
    if (this.busy) return 'A reply is still coming: wait for it before sending another message.';
    this.busy = true;
    this.error = null;
    // What is kept and what claude sees is the masked text: a secret pasted into the box goes nowhere.
    const masked = maskText(typed);
    this.conv.messages.push({ role: 'user', text: masked, at: this.now() });
    this.save();
    this.opts.onChange?.();
    try {
      await this.turn(masked);
    } catch (err) {
      this.error = maskText(err instanceof Error ? err.message : String(err));
    } finally {
      this.busy = false;
      this.current = null;
      if (!this.stopped) this.opts.onChange?.();
    }
    return null;
  }

  private async turn(prompt: string): Promise<void> {
    const claude = this.opts.claude();
    if (claude === null) {
      this.error = "claude isn't installed: install it from the Setup screen, then send again.";
      return;
    }
    const env = childEnv(this.opts.env ?? process.env);
    let refusal: string | null;
    try {
      refusal = await checkSubscription(this.opts.exec, claude, env);
    } catch (err) {
      this.error = `claude can't be started: ${err instanceof Error ? err.message : String(err)}`;
      return;
    }
    if (refusal !== null) {
      this.error = `${refusal}: sign in again on the Setup screen, then send again.`;
      return;
    }
    this.writeSnapshot();
    const settingsFile = this.under('settings.json');
    writeFileSync(settingsFile, `${JSON.stringify(chatSettings(), null, 2)}\n`);
    const model = modelFor('chat', { hard: false, opusSteps: [] }, this.opts.modelSettings());
    const contextDir = this.under('context');

    let resume = this.conv.sessionStarted;
    let { result, calls } = await this.run(claude, env, { prompt, resume, settingsFile, contextDir, model });
    if (this.stopped) return;
    if (resume && result.init === null && /no conversation found/i.test(result.stderrTail)) {
      // The session is gone (cleared from claude's own store): carry on in a new one, and say so.
      this.conv.sessionId = this.id();
      this.conv.sessionStarted = false;
      this.conv.messages.push({ role: 'note', text: "Started a new session: the old one couldn't be resumed, so it doesn't remember the earlier messages.", at: this.now() });
      resume = false;
      ({ result, calls } = await this.run(claude, env, { prompt, resume, settingsFile, contextDir, model }));
      if (this.stopped) return;
    }
    if (result.init !== null) this.conv.sessionStarted = true;
    const r = result.result;
    if (r === null || r.isError) {
      this.error = maskText(r?.text || result.stderrTail || `claude stopped (exit ${result.exitCode ?? 'unknown'}) without an answer`).slice(0, 400);
      this.save();
      return;
    }
    const reply: ChatMessage = { role: 'assistant', text: maskText(r.text) || '(no reply)', at: this.now(), ...(calls.length > 0 ? { tools: calls } : {}) };
    this.conv.messages.push(reply);
    this.save();
  }

  /** One claude process, recorded as a run of step `chat` (cost and model like any other run's). */
  private async run(
    claude: ClaudeCommand,
    env: NodeJS.ProcessEnv,
    t: { prompt: string; resume: boolean; settingsFile: string; contextDir: string; model: { model: string; effort: Effort } },
  ): Promise<{ result: RunResult; calls: string[] }> {
    const { store } = this.opts;
    const calls: string[] = [];
    const runId = store.startRun(CHAT_RUN_ID, 'chat', this.conv.sessionId, this.now());
    store.setRunClaude(runId, claude.file, claude.version ?? null);
    store.setRunModel(runId, t.model.model, t.model.effort);
    let refused: string | null = null;
    const args = chatArgs({ sessionId: this.conv.sessionId, resume: t.resume, model: t.model.model, effort: t.model.effort, settingsFile: t.settingsFile });
    const running = startClaude(claude, args, {
      cwd: t.contextDir,
      env,
      prompt: t.prompt,
      onTool: (call) => calls.push(toolLine(call, t.contextDir)),
      onInit: (init) => {
        // claude has the session from here on, even if the app quits before the reply: the next turn must resume it.
        if (!this.conv.sessionStarted) {
          this.conv.sessionStarted = true;
          this.save();
        }
        store.setRunApiKeySource(runId, init.apiKeySource);
        if (init.model !== null) store.setRunModelUsed(runId, init.model);
        if (init.apiKeySource !== 'none') {
          refused = `the chat ran with apiKeySource "${init.apiKeySource}", not the claude.ai login, so it was ended`;
          running.kill();
        }
      },
    });
    this.current = running;
    if (running.pid !== undefined) store.setRunPid(runId, running.pid);
    const result = await running.done;
    if (refused !== null) throw new Error(refused);
    const ok = result.result !== null && !result.result.isError;
    store.endRun(runId, this.now(), this.stopped ? 'interrupted' : ok ? 'finished' : result.init === null && /no conversation found/i.test(result.stderrTail) ? 'no-session' : 'failed', {
      durationMs: result.result?.durationMs ?? null,
      numTurns: result.result?.numTurns ?? null,
      costUsd: result.result?.costUsd ?? null,
      usage: result.result?.usage,
      modelUsage: result.result?.modelUsage ?? null,
    });
    return { result, calls };
  }
}
