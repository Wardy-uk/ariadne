// The one box: what Nick types becomes a job. Text that is a ticket key, or starts with one, makes a ticket job; a key
// further in only asks whether the work is on that ticket ("…investigating ND-615…" is about something else). The
// repo is the one picked, or the one the text names. Pure, so it is tested without a window.

import { randomBytes } from 'node:crypto';
import type { JobKind, Planning } from '../core/job.js';
import { oneLine, shortTitle, ticketTitle } from '../core/title.js';

export interface KnownRepo {
  /** What Nick calls it: repos.json's `name`, or the folder's name. */
  name: string;
  path: string;
}

export interface JobInput {
  id: string;
  request: string;
  /** The job's short title, if known when it starts: a ticket job's `<KEY> · <summary>`. Else understand sets it. */
  title: string | null;
  summary: string | null;
  kind: JobKind;
  ticketKey: string | null;
  repoPath: string;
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
    if (repos.length === 0) return 'No repos are set up yet: add one to repos.json.';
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

/** A ticket Nick doesn't know the repo for yet: an investigation, with no repo. */
export function investigationOf(
  request: string,
  ticketKey: string,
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
 * "Plan a phase": a planning job for a project (existing, or a new name) from a brief, a full path to a file (Explorer's
 * "Copy as path" quotes it: the quotes go). The box's text, if any, is a note to the planner. No repo, no ticket. Returns
 * the job, or what is missing. Whether the file is there is the app's to check.
 */
export function planPhaseJobOf(
  project: string,
  brief: string,
  note: string,
  id: () => string = () => newJobId(null),
): (JobInput & { baseBranch: string; planning: Planning }) | string {
  const name = project.trim();
  const path = brief.trim().replace(/^"(.*)"$/, '$1').trim();
  if (!name) return 'Name the project: one of yours, or a new name.';
  if (!path) return "Give the brief's full path: the note or file the phase is planned from.";
  if (!/^([A-Za-z]:[\\/]|\\\\|\/)/.test(path)) return `Give the brief's full path, from the drive (C:\\…): ${path} isn't one.`;
  const file = path.split(/[\\/]/).pop() ?? path;
  const words = note.trim();
  return {
    id: id(),
    request: `Plan a phase of ${name} from ${path}${words ? `\n\nNick's note: ${words}` : ''}`,
    title: shortTitle(`Plan ${name}: ${file.replace(/\.md$/i, '')}`),
    summary: null,
    kind: 'plan-phase',
    ticketKey: null,
    repoPath: '',
    baseBranch: '',
    planning: { project: name, brief: path },
  };
}

/** The first ticket key the text names, anywhere, upper-cased, or null. */
export function ticketKeyIn(text: string): string | null {
  return TICKET_KEY.exec(text)?.[1]?.toUpperCase() ?? null;
}

/** The ticket key the text is, or starts with (`ND-615`, `nd-615 fix the export`, `ND-615: …`), upper-cased, or null. */
export function leadingTicketKey(text: string): string | null {
  return LEADING_TICKET_KEY.exec(text.trim())?.[1]?.toUpperCase() ?? null;
}

/** Letters, digits and - only: the id goes into a branch name, a URL and a hook command. */
function newJobId(ticketKey: string | null): string {
  return `${(ticketKey ?? 'job').toLowerCase()}-${randomBytes(3).toString('hex')}`;
}

function escape(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
