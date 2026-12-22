// The one box: what Nick types becomes a job. Text that is a ticket key, or starts with one, makes a ticket job; a key
// further in only asks whether the work is on that ticket ("…investigating ND-615…" is about something else). The
// repo is the one picked, or the one the text names. Pure, so it is tested without a window.

import type { Job } from '../core/job.js';
import { STOP_FINDING_LEAD } from '../core/machine.js';
import { partLabel } from '../core/project.js';
import { oneLine, ticketTitle } from '../core/title.js';
import { type JobInput, newJobId, planPhaseJobOf } from '../runner/planning.js';
import { NO_REPOS_YET } from './box.js';

export type { JobInput };

export { NO_REPOS_YET };

export interface KnownRepo {
  /** What Nick calls it: repos.json's `name`, or the folder's name. */
  name: string;
  path: string;
}

/** The text names a ticket, but not first: the box asks before making it a ticket job. */
export interface TicketAsk {
  ask: string;
  ticketKey: string;
}

export interface BoxOptions {
  /**
   * Whether the job is on a ticket, when already settled: a key makes a ticket job on that key, null a job in plain
   * words. Left out, the text decides (`ticketOfBox`). Up next and an investigation's hand-on pass their key here:
   * their request (`Read <KEY>, find the problem and fix it. (…)`) doesn't start with it.
   */
  ticket?: string | null | undefined;
  title?: string | null | undefined;
  summary?: string | null | undefined;
  id?: (ticketKey: string | null) => string;
  /** The box's Hard: build and fix on Opus, high. */
  hard?: boolean | undefined;
}

/**
 * A ticket key as people type it: ND-905, or nd-905. Kept upper case. In lower case the project is letters only and
 * the number has two digits or more, so utf-8 isn't taken for a ticket.
 */
const KEY = String.raw`([A-Z][A-Z0-9]{1,9}-\d+|[a-z]{2,10}-\d{2,})\b`;
const TICKET_KEY = new RegExp(String.raw`\b${KEY}`);
const LEADING_TICKET_KEY = new RegExp(`^${KEY}`);

export function isTicketAsk(v: unknown): v is TicketAsk {
  return typeof v === 'object' && v !== null && typeof (v as TicketAsk).ask === 'string' && typeof (v as TicketAsk).ticketKey === 'string';
}

/**
 * `repoPath` is the repo picked in the box, or null to find it in the text. Returns the job, the question to ask
 * first, or what is missing. A ticket job never falls back to a repo: until the app reads it from the ticket, Nick
 * names it or picks it.
 */
export function jobFromBox(text: string, repos: KnownRepo[], repoPath: string | null, options: BoxOptions = {}): JobInput | TicketAsk | string {
  const request = text.trim();
  if (!request) return 'Type what you want done: a ticket key, or plain words.';
  if (options.ticket === undefined) {
    const named = ticketKeyIn(request);
    if (named !== null && leadingTicketKey(request) === null) return { ask: `Is this work on ${named}?`, ticketKey: named };
  }
  const ticketKey = ticketOfBox(request, options.ticket);
  let repo = repoPath;
  if (repo === null) {
    const named = repos.filter((r) => new RegExp(`(^|[^\\w-])${escape(r.name)}($|[^\\w-])`, 'i').test(request));
    if (repos.length === 0) return NO_REPOS_YET;
    if (named.length !== 1) {
      const which = named.length > 1 ? `The request names ${named.map((r) => r.name).join(' and ')}` : 'The request names no repo';
      return `${which}: pick the repo.`;
    }
    repo = named[0]?.path ?? null;
  }
  if (repo === null) return 'Pick the repo.';
  return {
    id: (options.id ?? newJobId)(ticketKey),
    request,
    title: options.title ?? null,
    summary: options.summary ?? null,
    kind: ticketKey ? 'ticket' : 'build',
    ticketKey,
    repoPath: repo,
    ...(options.hard === true ? { hard: true } : {}),
  };
}

/**
 * The ticket a box's job is on: the one settled already (`ticket`, upper-cased; null for none), else the key the
 * text is or starts with. A key further in is not enough: `jobFromBox` asks about it.
 */
export function ticketOfBox(text: string, ticket?: string | null): string | null {
  if (ticket !== undefined) return ticket === null || ticket.trim() === '' ? null : ticket.trim().toUpperCase();
  return leadingTicketKey(text);
}

/**
 * A ticket job from the box, titled `<KEY> · <the ticket's summary>` from one read of it. If the read fails, or the
 * ticket has no summary, the title is the key alone and the job still starts. Any other job comes back as it was.
 */
export async function withTicketTitle(input: JobInput, readSummary: (key: string) => Promise<string | null>): Promise<JobInput> {
  if (!input.ticketKey || input.title) return input;
  const summary = await readSummary(input.ticketKey).catch(() => null);
  return { ...input, title: ticketTitle(input.ticketKey, summary), summary: summary ? oneLine(summary) : input.summary };
}

/**
 * The box's job for "New repo…": its repo doesn't exist yet, so there is none to pick. A ticket key in the text still
 * makes it a ticket job. Returns what is missing, as jobFromBox does.
 */
export function newRepoJobOf(text: string, id = newJobId): Omit<JobInput, 'repoPath'> | string {
  const request = text.trim();
  if (!request) return 'Type what the new repo is for: it goes in its AGENTS.md as its purpose.';
  // As the box: a ticket job only when the request starts with the key, so a key mentioned mid-text is plain words.
  const ticketKey = leadingTicketKey(request);
  return { id: id(ticketKey), request, title: null, summary: null, kind: ticketKey ? 'ticket' : 'build', ticketKey };
}

/**
 * The box's job when the Repo list says "Not sure: investigate first": `jobFromBox`'s rules for the text and the ticket
 * (blank text, a key further in asks first), with no repo to pick. Hard isn't carried: an investigation has no build
 * or fix. Plain words with no ticket make an investigation with no ticket key.
 */
export function investigationFromBox(text: string, options: Pick<BoxOptions, 'ticket' | 'id'> = {}): (JobInput & { baseBranch: string }) | TicketAsk | string {
  const request = text.trim();
  if (!request) return 'Type what you want done: a ticket key, or plain words.';
  if (options.ticket === undefined) {
    const named = ticketKeyIn(request);
    if (named !== null && leadingTicketKey(request) === null) return { ask: `Is this work on ${named}?`, ticketKey: named };
  }
  return investigationOf(request, ticketOfBox(request, options.ticket), options.id ? { id: options.id } : {});
}

/** A job Nick doesn't know the repo for yet: an investigation, with no repo. `ticketKey` is null for plain words. */
export function investigationOf(
  request: string,
  ticketKey: string | null,
  options: Pick<BoxOptions, 'title' | 'summary' | 'id'> = {},
): JobInput & { baseBranch: string } {
  return {
    id: (options.id ?? newJobId)(ticketKey),
    request,
    title: options.title ?? null,
    summary: options.summary ?? null,
    kind: 'investigate',
    ticketKey,
    repoPath: '',
    baseBranch: '',
  };
}

/**
 * The job Start there makes from a ticket job's wrong-repo card: the same ticket in the repo picked, its request the
 * first job's with understand's finding after it (`STOP_FINDING_LEAD`, then that repo's why, or the whole stop text when
 * it has none). With two or more repos on the card each job is one part of the ticket: titled `<KEY>, part n of m ·
 * <first line of the request>`, n being the listed repo's place on the card, whatever order they are pressed in. With
 * one it keeps the first job's title. `listedRepo` is the card's row pressed (null on a one-repo card). Returns what is
 * wrong when the job isn't waiting on that card, the repo isn't on it, or it already has a job.
 */
export function handOnOf(job: Job, listedRepo: string | null, repoPath: string, repos: KnownRepo[], id: (ticketKey: string | null) => string = newJobId): JobInput | string {
  const found = job.waiting;
  if (job.kind === 'investigate' || found?.kind !== 'repo-found' || !found.repos || !job.ticketKey) return 'That job is no longer waiting on a repo to start in.';
  if (!repoPath) return 'Pick the repo.';
  if (!repos.some((r) => r.path === repoPath)) return `The app doesn't know ${repoPath} yet: add it, or pick one it knows.`;
  const place = found.repos.length > 1 ? found.repos.findIndex((r) => r.repo === listedRepo) : 0;
  if (place < 0) return `${listedRepo ?? 'That repo'} isn't one of the repos the first try named.`;
  const entry = found.repos[place];
  if ((found.started ?? []).some((s) => s.repo === entry?.repo)) return `A job is already started in ${entry?.repo}.`;
  const finding = entry?.why || found.finding || found.why;
  const parts = found.repos.length > 1;
  const first = job.request.trim().split(/\r?\n/)[0] ?? '';
  return {
    id: id(job.ticketKey),
    request: `${job.request.trimEnd()}\n\n${STOP_FINDING_LEAD}\n${finding}`,
    title: parts ? ticketTitle(partLabel(job.ticketKey, { n: place + 1, of: found.repos.length }), first) : (job.title ?? null),
    summary: job.summary ?? null,
    kind: 'ticket',
    ticketKey: job.ticketKey,
    repoPath,
  };
}

// A planning job is the engine's (projects.ts makes them), so it lives there; the box's tests still find it here.
export { planPhaseJobOf };

/** The first ticket key the text names, anywhere, upper-cased, or null. */
export function ticketKeyIn(text: string): string | null {
  return TICKET_KEY.exec(text)?.[1]?.toUpperCase() ?? null;
}

/** The ticket key the text is, or starts with (`ND-615`, `nd-615 fix the export`, `ND-615: …`), upper-cased, or null. */
export function leadingTicketKey(text: string): string | null {
  return LEADING_TICKET_KEY.exec(text.trim())?.[1]?.toUpperCase() ?? null;
}

function escape(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
