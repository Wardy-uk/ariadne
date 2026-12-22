// Feedback to Jira through twg, with no approval card: Nick's decision (13 Dec 2026), and the one Jira write that passes
// none. A person's own Send goes at once; an agent's friction note is held until a person reviews it (18 Dec 2026:
// `reviewList`, `approve`, `discard`) and is sent only after `approve`. It covers only these twg commands: `user get` (the owner's account), `jira workitem query` (the open
// `ariadne-feedback` items), `jira workitem create` (a new item), `jira workitem transition` (the new item only: a
// listing, then "Ready for DevOps work" by its id), `jira workitem comment create` (on an open feedback item the query
// found, never another key) and `jira workitem attachment upload` (the screenshot). Every job's own Jira writes
// (src/runner/jira.ts) keep their cards.
//
// Every item is saved in the store before a send is tried, so nothing is lost: a send that fails (Jira's reason, on one
// line), twg missing or signed out, Setup's account hold, a bad feedback.json or the agents' daily cap keep it queued
// with why, and it is retried every few minutes, at start and when twg signs in. One send runs at a time, so nothing
// goes out twice. Settings are built in (DEFAULT_FEEDBACK_SETTINGS); a valid feedback.json replaces them whole.

import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  type FeedbackInput,
  type FeedbackItem,
  type FeedbackSettings,
  FEEDBACK_FILE,
  FEEDBACK_LABEL,
  HELD_FOR_REVIEW,
  READY_TRANSITION,
  type ReviewItem,
  WAITS_FOR_TOMORROW,
  agentCapLeft,
  defaultFeedbackSettings,
  feedbackLineOf,
  fieldArgs,
  frictionLineOf,
  frictionOf,
  issueTypeOf,
  needsReview,
  notMovedNote,
  parseFeedbackSettings,
  similarSummary,
  textsOf,
} from '../core/feedback.js';
import { type Job, frictionNotesOf } from '../core/job.js';
import type { FeedbackRecord, Store } from '../store/store.js';
import { type Exec, exec as realExec } from './exec.js';
import { searchTickets, twgJson } from './twg.js';

/** How often queued items are tried again. */
const RETRY_EVERY_MS = 5 * 60 * 1000;

/** The only twg commands feedback runs (a test holds it to them). */
export const FEEDBACK_COMMANDS = [
  'user get',
  'jira workitem query',
  'jira workitem create',
  'jira workitem transition',
  'jira workitem comment create',
  'jira workitem attachment upload',
] as const;

export const TWG_SIGNED_OUT = 'Feedback waits for twg: sign in on the Setup screen';
export const TWG_MISSING = 'Feedback waits for twg: install it on the Setup screen';

export interface FeedbackOptions {
  store: Store;
  /** feedback.json is read from here, fresh each send; screenshots are kept in `<data>/feedback/`. */
  dataDir: string;
  /** Which copy of ARIADNE this is (the machine's name), said in each item. */
  copy: string;
  /** ARIADNE's version, said in an agent's item (a person's comes with the form). */
  version: string;
  exec?: Exec;
  now?: () => Date;
  /** Asks twg whether it is signed in, after a send fails (Setup's probe). Without it, a failure keeps twg's own error. */
  signInProbe?: (tool: 'twg') => Promise<'missing' | 'signed-out' | 'ok'>;
  /** Why Jira writes wait now (Setup's twg account hold), or null. While it gives a why, nothing is sent. */
  accountHold?: () => string | null;
  /** Something kept or sent changed: the board redraws. */
  onChange?: () => void;
  retryEveryMs?: number;
}

/**
 * What Send (or a friction note) came to: the key, or why it is kept. `note` says why a new item was left in its first
 * status (the To Do transition wasn't offered, or failed); the item is sent all the same.
 */
export type SendResult = { key: string; commented: boolean; note?: string } | { kept: string };

/** The board's feedback line, and nothing else: the job screen asks per job. */
export interface FeedbackStatus {
  line: string | null;
}

/** Local midnight of the day `now` falls in, as an ISO string: the daily cap's start. */
export function startOfLocalDay(now: Date): string {
  return new Date(now.getFullYear(), now.getMonth(), now.getDate()).toISOString();
}

export function feedbackSettingsFile(dataDir: string): string {
  return join(dataDir, FEEDBACK_FILE);
}

/**
 * The settings to send with, read now: the built-in default when there is no feedback.json; the file's own, replacing
 * the default whole, when it is valid; and why nothing can be sent when the file is there but bad or unreadable (never
 * the default in its place). Never throws.
 */
export function readFeedbackSettings(dataDir: string): FeedbackSettings | string {
  const file = feedbackSettingsFile(dataDir);
  if (!existsSync(file)) return defaultFeedbackSettings();
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch (err) {
    return `${FEEDBACK_FILE} can't be read: ${oneLineOf(err instanceof Error ? err.message : String(err))}`;
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (err) {
    return `${FEEDBACK_FILE} doesn't read as JSON: ${err instanceof Error ? err.message : String(err)}`;
  }
  return parseFeedbackSettings(raw);
}

/** The most of a Jira refusal the board's line keeps. */
const REASON_MAX = 200;

/** A message on one line: whitespace (newlines too) collapsed, cut at `REASON_MAX`. */
function oneLineOf(text: string): string {
  const t = text.replace(/\s+/g, ' ').trim();
  return t.length > REASON_MAX ? `${t.slice(0, REASON_MAX - 1)}…` : t;
}

/** The folder screenshots wait in until sent. */
export function screenshotsDir(dataDir: string): string {
  return join(dataDir, 'feedback');
}

/**
 * The screenshots in the folder no queued item names: a form closed without sending one, Send with it left unticked,
 * or an app closed with the form open. Only `.png` files; names are compared without case (Windows).
 */
export function staleShots(dir: string, files: string[], keep: (string | null)[]): string[] {
  const kept = new Set(keep.flatMap((k) => (k === null ? [] : [resolve(k).toLowerCase()])));
  return files.filter((f) => /\.png$/i.test(f)).map((f) => join(dir, f)).filter((p) => !kept.has(resolve(p).toLowerCase()));
}

/** A work item's key from what twg printed for create: the first `<SPACE>-<n>` it names. */
function createdKey(out: unknown, space: string): string | null {
  const d = (out as { data?: Record<string, unknown> }).data ?? {};
  const pick = (v: unknown): string | null => (typeof v === 'string' && new RegExp(`^${space}-\\d+$`).test(v) ? v : null);
  const nested = (k: string): unknown => (d[k] && typeof d[k] === 'object' ? (d[k] as { key?: unknown }).key : undefined);
  const direct = pick(d.key) ?? pick(d.issueKey) ?? pick(nested('issue')) ?? pick(nested('workItem')) ?? pick(nested('item'));
  if (direct) return direct;
  const m = new RegExp(`"(?:key|issueKey)"\\s*:\\s*"(${space}-\\d+)"`).exec(JSON.stringify(out));
  return m?.[1] ?? null;
}

export class Feedback {
  private readonly store: Store;
  private readonly exec: Exec;
  private readonly now: () => Date;
  /** Owner (as written in feedback.json) to account id, looked up once per run. */
  private readonly owners = new Map<string, string>();
  /** The send in progress: the next waits for it. */
  private chain: Promise<unknown> = Promise.resolve();
  private timer: NodeJS.Timeout | null = null;

  constructor(private readonly opts: FeedbackOptions) {
    this.store = opts.store;
    this.exec = opts.exec ?? realExec;
    this.now = opts.now ?? (() => new Date());
  }

  /** Sweeps screenshots nothing will send, then tries what is queued now, and every few minutes. */
  start(): void {
    this.sweepShots();
    void this.retry();
    if (this.timer === null) {
      this.timer = setInterval(() => void this.retry(), this.opts.retryEveryMs ?? RETRY_EVERY_MS);
      this.timer.unref?.();
    }
  }

  stop(): void {
    if (this.timer !== null) clearInterval(this.timer);
    this.timer = null;
  }

  /** The screenshots kept for queued items: never swept or dropped. */
  private queuedShots(): (string | null)[] {
    return this.store.queuedFeedback().map((r) => r.item.screenshot);
  }

  /**
   * Deletes every screenshot no queued item names. Called at start, before any form can be open: the window can show
   * ticket or customer text, so no copy of it is kept that won't be sent.
   */
  sweepShots(): void {
    const dir = screenshotsDir(this.opts.dataDir);
    if (!existsSync(dir)) return;
    for (const file of staleShots(dir, readdirSync(dir), this.queuedShots())) rmSync(file, { force: true });
  }

  /**
   * The Feedback form closed: its screenshot goes, unless a queued item will still send it (one sent is gone already).
   * Only a plain id in the screenshots folder.
   */
  dropShot(id: string): void {
    if (!/^[\w-]{1,64}$/.test(id)) return;
    const dir = screenshotsDir(this.opts.dataDir);
    for (const file of staleShots(dir, [`${id}.png`], this.queuedShots())) rmSync(file, { force: true });
  }

  /** A person's Send: saved first, then sent at once. Never capped. */
  async submit(input: FeedbackInput & { version: string; screenshot: string | null }): Promise<SendResult> {
    const item: FeedbackItem = {
      source: 'person',
      type: input.type,
      text: input.text,
      version: input.version,
      screen: input.screen,
      jobId: input.jobId,
      jobTitle: null,
      copy: this.opts.copy,
      screenshot: input.screenshot,
    };
    const id = this.store.saveFeedback(item, this.now().toISOString());
    this.opts.onChange?.();
    return this.send(id);
  }

  /**
   * A job that entered Done: its friction notes other than `none` become one agent item, saved and held for a person to
   * review: nothing is sent until `approve`. Nothing at all for a job whose notes are all `none`, or that has none, or
   * whose notes were raised (or discarded) already.
   */
  async raiseFriction(job: Job): Promise<SendResult | null> {
    const text = frictionOf(frictionNotesOf(job));
    if (text === null) return null;
    if (this.store.agentFeedbackFor(job.id) !== null) return null;
    const item: FeedbackItem = {
      source: 'agent',
      type: 'friction',
      text,
      version: this.opts.version,
      screen: 'job',
      jobId: job.id,
      jobTitle: job.title,
      copy: this.opts.copy,
      screenshot: null,
    };
    this.store.saveFeedback(item, this.now().toISOString());
    this.opts.onChange?.();
    return { kept: HELD_FOR_REVIEW };
  }

  /** Tries every queued item, oldest first. Notes no one has reviewed stay queued, whatever the day's count. */
  async retry(): Promise<void> {
    for (const r of this.store.queuedFeedback()) await this.send(r.id);
  }

  /** The queued agent notes no one has reviewed, each as the exact text that would be posted (masked). */
  reviewList(): ReviewItem[] {
    return this.store
      .queuedFeedback()
      .filter((r) => needsReview(r.item))
      .map((r) => {
        const t = textsOf(r.item);
        return { id: r.id, jobId: r.item.jobId, jobTitle: r.item.jobTitle, summary: t.summary, description: t.description };
      });
  }

  /** Why a note can't be approved or discarded here, or null: only a queued agent note no one has reviewed. */
  private reviewRefusal(id: number): string | null {
    const r = this.store.feedback(id);
    if (r === null) return 'there is no such note';
    if (r.item.source !== 'agent') return "a person's own feedback is not reviewed here";
    if (r.state !== 'queued') return r.state === 'sent' ? 'that note was sent already' : 'that note was discarded already';
    if (!needsReview(r.item)) return 'that note was reviewed already';
    return null;
  }

  /** Marks a note reviewed, then sends it by the normal path (the cap, similar items and masking still apply). */
  async approve(id: number): Promise<SendResult | { refused: string }> {
    const refused = this.reviewRefusal(id);
    if (refused !== null) return { refused };
    if (!this.store.feedbackApprove(id)) return { refused: 'that note could not be approved' };
    this.opts.onChange?.();
    return this.send(id);
  }

  /** Sets a note aside: never sent, and its job raises no second note. */
  discard(id: number): { ok: true } | { refused: string } {
    const refused = this.reviewRefusal(id);
    if (refused !== null) return { refused };
    if (!this.store.feedbackDiscard(id)) return { refused: 'that note could not be discarded' };
    this.opts.onChange?.();
    return { ok: true };
  }

  /**
   * The board's line: notes to review, how many are kept and why, and how many reviewed friction notes wait for
   * tomorrow. Notes to review are counted apart, and never as waiting for tomorrow.
   */
  status(): FeedbackStatus {
    const queued = this.store.queuedFeedback();
    const toReview = queued.filter((r) => needsReview(r.item));
    const rest = queued.filter((r) => !needsReview(r.item));
    const waiting = rest.filter((r) => r.error === WAITS_FOR_TOMORROW);
    const kept = rest.filter((r) => r.error !== WAITS_FOR_TOMORROW);
    const why = kept.length > 0 ? (kept[kept.length - 1]?.error ?? null) : null;
    return {
      line: feedbackLineOf({ kept: kept.length, why, waitingForTomorrow: waiting.length, sentToday: this.sentToday(), toReview: toReview.length }),
    };
  }

  /** The job screen's line for a job's friction note: its key, or why it is kept; null when none was raised. */
  jobLine(jobId: string): string | null {
    const r = this.store.agentFeedbackFor(jobId);
    if (r === null) return null;
    if (r.state === 'discarded') return 'Friction note discarded';
    return frictionLineOf({ key: r.state === 'sent' ? r.key : null, why: r.error ?? (needsReview(r.item) ? HELD_FOR_REVIEW : null) });
  }

  private sentToday(): number {
    return this.store.agentFeedbackSentSince(startOfLocalDay(this.now()));
  }

  /** One item's send, after any send in progress. */
  private send(id: number): Promise<SendResult> {
    const next = this.chain.then(() => this.trySend(id));
    this.chain = next.catch(() => undefined);
    return next;
  }

  private keep(r: FeedbackRecord, why: string, tried: boolean): SendResult {
    this.store.feedbackKept(r.id, why, tried);
    this.opts.onChange?.();
    return { kept: why };
  }

  private async trySend(id: number): Promise<SendResult> {
    const r = this.store.feedback(id);
    if (r === null) return { kept: 'the item is gone' };
    if (r.state === 'sent' && r.key !== null) return { key: r.key, commented: r.commented };
    if (r.state === 'discarded') return { kept: 'the note was discarded' };
    // A note no one has reviewed is never sent: before the hold, the settings, the cap and any twg call.
    if (needsReview(r.item)) return r.error === HELD_FOR_REVIEW ? { kept: HELD_FOR_REVIEW } : this.keep(r, HELD_FOR_REVIEW, false);
    const hold = this.opts.accountHold?.() ?? null;
    if (hold !== null) return this.keep(r, hold, false);
    const settings = readFeedbackSettings(this.opts.dataDir);
    if (typeof settings === 'string') return this.keep(r, settings, false);
    if (r.item.source === 'agent' && agentCapLeft(this.sentToday()) === 0) return this.keep(r, WAITS_FOR_TOMORROW, false);

    let sent: { key: string; commented: boolean; note?: string };
    try {
      sent = await this.raise(r.item, settings);
    } catch (err) {
      return this.keep(r, await this.whyFailed(err), true);
    }
    this.store.feedbackSent(r.id, sent.key, sent.commented, this.now().toISOString());
    // The screenshot goes once the item is there; one that won't attach doesn't send the item twice.
    if (r.item.screenshot !== null) {
      try {
        if (existsSync(r.item.screenshot)) {
          await twgJson(this.exec, ['jira', 'workitem', 'attachment', 'upload', '--issue-id', sent.key, '--file', r.item.screenshot]);
        }
      } catch {
        // The item is sent; its text says what happened. A lost screenshot isn't worth a second item.
      } finally {
        rmSync(r.item.screenshot, { force: true });
      }
    }
    this.opts.onChange?.();
    return sent;
  }

  /** Why a send failed: twg asked whether it is signed in, else Jira's (or twg's) own reason, on one line. */
  private async whyFailed(err: unknown): Promise<string> {
    const own = oneLineOf(err instanceof Error ? err.message : String(err));
    if (!this.opts.signInProbe) return own;
    try {
      const state = await this.opts.signInProbe('twg');
      if (state === 'signed-out') return TWG_SIGNED_OUT;
      if (state === 'missing') return TWG_MISSING;
    } catch {
      // The probe failing says nothing more than the send did.
    }
    return own;
  }

  /** The owner's account id, by `twg user get <owner>`, once per run. */
  private async ownerId(owner: string): Promise<string> {
    const known = this.owners.get(owner);
    if (known) return known;
    const out = (await twgJson(this.exec, ['user', 'get', owner])) as { data?: { accountId?: string } };
    const id = out.data?.accountId;
    if (!id) throw new Error(`twg found no account for the feedback owner`);
    this.owners.set(owner, id);
    return id;
  }

  /** The item raised: a comment on a similar open feedback item, or a new one. Throws with why. */
  private async raise(item: FeedbackItem, s: FeedbackSettings): Promise<{ key: string; commented: boolean; note?: string }> {
    const texts = textsOf(item);
    const open = await searchTickets(
      this.exec,
      `project = "${s.space}" AND labels = "${FEEDBACK_LABEL}" AND statusCategory != Done ORDER BY created DESC`,
      50,
    );
    const similar = open.find((t) => t.key.startsWith(`${s.space}-`) && similarSummary(t.summary, texts.summary)) ?? null;
    if (similar !== null) {
      await this.withFile(texts.comment, (file) =>
        twgJson(this.exec, ['jira', 'workitem', 'comment', 'create', '--issue-id', similar.key, '--body-file', file, '--body-format', 'plain']),
      );
      return { key: similar.key, commented: true };
    }
    const assignee = await this.ownerId(s.owner);
    const fields = fieldArgs(s.fields);
    const out = await this.withFile(texts.description, (file) =>
      twgJson(this.exec, [
        'jira',
        'workitem',
        'create',
        '--space',
        s.space,
        '--type',
        issueTypeOf(item, s),
        '--summary',
        texts.summary,
        '--description-file',
        file,
        '--description-format',
        'plain',
        '--assignee',
        assignee,
        '--labels',
        FEEDBACK_LABEL,
        ...fields,
      ]),
    );
    const key = createdKey(out, s.space);
    if (key === null) throw new Error('twg created the item but gave back no key: check the space for it before it is sent again');
    // The item exists now: nothing below may throw, or it would be created twice.
    const note = await this.moveToReady(key);
    return note === null ? { key, commented: false } : { key, commented: false, note };
  }

  /**
   * Moves a new item to To Do with the `READY_TRANSITION` transition, found by name in the item's offered transitions and
   * run by its numeric id (never by status name: ND has two transitions to To Do, and twg refuses the name as ambiguous).
   * Returns null once moved, else why it was left where it was. Never throws.
   */
  private async moveToReady(key: string): Promise<string | null> {
    try {
      // With no --transition-id, twg only lists the transitions on offer: a read.
      const listed = (await twgJson(this.exec, ['jira', 'workitem', 'transition', '--id', key])) as {
        data?: { transitions?: { id?: string | number; name?: string }[] };
      };
      const wanted = READY_TRANSITION.toLowerCase();
      const t = (listed.data?.transitions ?? []).find((x) => typeof x.name === 'string' && x.name.trim().toLowerCase() === wanted && x.id !== undefined);
      if (t === undefined) return notMovedNote('not-offered');
      await twgJson(this.exec, ['jira', 'workitem', 'transition', '--id', key, '--transition-id', String(t.id)]);
      return null;
    } catch (err) {
      return notMovedNote({ failed: oneLineOf(err instanceof Error ? err.message : String(err)) });
    }
  }

  /** The text goes through a file of its own, so no feedback text but the summary is ever on a command line. */
  private async withFile<T>(text: string, run: (file: string) => Promise<T>): Promise<T> {
    const file = join(tmpdir(), `ariadne-feedback-${randomUUID()}.txt`);
    writeFileSync(file, text, { flag: 'wx' });
    try {
      return await run(file);
    } finally {
      rmSync(file, { force: true });
    }
  }
}
