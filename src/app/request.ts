// The one box: what Nick types becomes a job. A ticket key in the text makes it a ticket job; the repo is the one
// picked, or the one the text names. Nothing else to choose. Pure, so it is tested without a window.

import { randomBytes } from 'node:crypto';
import type { JobKind } from '../core/job.js';

export interface KnownRepo {
  /** What Nick calls it: repos.json's `name`, or the folder's name. */
  name: string;
  path: string;
}

export interface JobInput {
  id: string;
  request: string;
  kind: JobKind;
  ticketKey: string | null;
  repoPath: string;
}

/**
 * A ticket key as people type it: ND-905, or nd-905. Kept upper case. In lower case the project is letters only and
 * the number has two digits or more, so utf-8 isn't taken for a ticket.
 */
const TICKET_KEY = /\b([A-Z][A-Z0-9]{1,9}-\d+|[a-z]{2,10}-\d{2,})\b/;

/**
 * `repoPath` is the repo picked in the box, or null to find it in the text. Returns the job, or what is missing. A
 * ticket job never falls back to a repo: until the app reads it from the ticket, Nick names it or picks it.
 */
export function jobFromBox(text: string, repos: KnownRepo[], repoPath: string | null, id = newJobId): JobInput | string {
  const request = text.trim();
  if (!request) return 'Type what you want done: a ticket key, or plain words.';
  const ticketKey = ticketKeyIn(request);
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
  return { id: id(ticketKey), request, kind: ticketKey ? 'ticket' : 'build', ticketKey, repoPath: repo };
}

/**
 * The box's job for "New repo…": its repo doesn't exist yet, so there is none to pick. A ticket key in the text still
 * makes it a ticket job. Returns what is missing, as jobFromBox does.
 */
export function newRepoJobOf(text: string, id = newJobId): Omit<JobInput, 'repoPath'> | string {
  const request = text.trim();
  if (!request) return 'Type what the new repo is for: it goes in its AGENTS.md as its purpose.';
  const ticketKey = ticketKeyIn(request);
  return { id: id(ticketKey), request, kind: ticketKey ? 'ticket' : 'build', ticketKey };
}

/** A ticket Nick doesn't know the repo for yet: an investigation, with no repo. */
export function investigationOf(request: string, ticketKey: string, id = newJobId): JobInput & { baseBranch: string } {
  return { id: id(ticketKey), request, kind: 'investigate', ticketKey, repoPath: '', baseBranch: '' };
}

/** The ticket key the text names, upper-cased, or null. */
export function ticketKeyIn(text: string): string | null {
  return TICKET_KEY.exec(text)?.[1]?.toUpperCase() ?? null;
}

/** Letters, digits and - only: the id goes into a branch name, a URL and a hook command. */
function newJobId(ticketKey: string | null): string {
  return `${(ticketKey ?? 'job').toLowerCase()}-${randomBytes(3).toString('hex')}`;
}

function escape(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
