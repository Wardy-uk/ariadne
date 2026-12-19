// Reporting jobs to NOVA's /api/dev-jobs (C5), pure: no I/O, no clock (callers pass `at` and `now`), type-only imports
// from outside core so the window can bundle it. What NOVA is sent is decided here: a job's stage change, a question
// it raises, and a finished run's usage. Never a tool call, never activity. The routes are NOVA's (C3) and were not
// built when this was written: each is one constant below, so C3 can change one line.

import type { Job, Stage } from './job.js';
import { ownCostsOf } from './cost.js';
import { maskSecrets } from './secrets.js';
import { itemTitle } from './title.js';
import type { StepRun } from '../store/store.js';

/** The browser opens `<address><SIGN_IN_PATH>?return=http://127.0.0.1:<port>/`, and NOVA sends it back there with `?token=<t>`. */
export const SIGN_IN_PATH = '/api/auth/sso/login';
export const TOKEN_PARAM = 'token';
/** `POST` with `Authorization: Bearer <token>` and `{ copyId, events }`: a 2xx means every event in that call is stored. */
export const EVENTS_PATH = '/api/dev-jobs/events';
/** `POST` (bearer, `{ copyId }`), reply `{ token }`: called only when the stored token is over a day old. */
export const RENEW_PATH = '/api/dev-jobs/renew';

/** A token this old is renewed before its next use, so an engineer who opens ARIADNE monthly never signs in again. */
export const RENEW_AFTER_MS = 24 * 60 * 60_000;
/** A call to NOVA that takes longer than this is given up: the events stay queued. */
export const CALL_TIMEOUT_MS = 10_000;
/** The browser sign-in is given this long to hand the token back. */
export const SIGN_IN_WAIT_MS = 5 * 60_000;
/** Events in one call. */
export const BATCH_MAX = 50;
/** A question's text, cut to this. */
export const QUESTION_MAX = 2000;
const TITLE_MAX = 200;

export type NovaEvent =
  | { kind: 'stage'; id: string; jobId: string; ticketKey: string | null; title: string; stage: Stage; at: string }
  | { kind: 'question'; id: string; jobId: string; text: string; at: string }
  | {
      kind: 'usage';
      id: string;
      jobId: string;
      runId: number;
      step: string;
      model: string | null;
      effort: string | null;
      /** claude's own list-price estimate for this run (API-equivalent, not a bill); null when it gave none. */
      costUsd: number | null;
      inputTokens: number | null;
      outputTokens: number | null;
      at: string;
    };

/** What NOVA has been told about one job already, so a restart or a repeat sends nothing twice. */
export interface Reported {
  stage: Stage | null;
  /** The question text being waited on, or null while none is. */
  question: string | null;
  /** Ids of the runs whose usage has been queued. */
  runs: number[];
}

const clean = (text: string, max: number): string => {
  const masked = maskSecrets(text, '[hidden]').text.replace(/\s+/g, ' ').trim();
  return masked.length > max ? `${masked.slice(0, max - 1)}…` : masked;
};

/**
 * The events a job gives now, against what was reported of it before (`undefined`: never seen), and the new record.
 * First sight of a live job gives one stage event (where it is now) and a question if it waits on one; its runs that
 * ended already are marked as reported, not sent. A cleared job never seen, or one closed before it was seen, gives
 * nothing (`next` null). Nothing else makes an event: not a tool call, an approval or any other change.
 */
export function eventsOf(job: Job, runs: StepRun[], reported: Reported | undefined, at: string): { events: NovaEvent[]; next: Reported | null } {
  if (reported === undefined && (job.cleared !== null || job.closed !== null)) return { events: [], next: null };
  const events: NovaEvent[] = [];
  const ended = runs.filter((r) => r.endedAt !== null);
  let next: Reported = reported ?? { stage: null, question: null, runs: ended.map((r) => r.id) };
  if (job.cleared !== null) return { events, next };
  const title = clean(itemTitle(job), TITLE_MAX);
  if (next.stage !== job.stage) {
    events.push({ kind: 'stage', id: `${job.id}:stage:${job.stage}:${at}`, jobId: job.id, ticketKey: job.ticketKey, title, stage: job.stage, at });
    next = { ...next, stage: job.stage };
  }
  const asking = job.waiting?.kind === 'question' ? clean(job.waiting.text, QUESTION_MAX) : null;
  if (asking !== next.question) {
    if (asking !== null) events.push({ kind: 'question', id: `${job.id}:question:${at}`, jobId: job.id, text: asking, at });
    next = { ...next, question: asking };
  }
  const own = ownCostsOf(runs);
  const fresh = ended.filter((r) => !next.runs.includes(r.id));
  for (const r of fresh) {
    events.push({
      kind: 'usage',
      id: `${job.id}:run:${r.id}`,
      jobId: job.id,
      runId: r.id,
      step: r.step,
      model: r.model,
      effort: r.effort,
      costUsd: own.get(r.id) ?? null,
      inputTokens: r.inputTokens ?? null,
      outputTokens: r.outputTokens ?? null,
      at,
    });
  }
  if (fresh.length > 0) next = { ...next, runs: [...next.runs, ...fresh.map((r) => r.id)] };
  return { events, next };
}

/** The queue file: events waiting to be sent, oldest first, and what has been reported of each job (for the address named). */
export interface NovaQueue {
  address: string | null;
  events: NovaEvent[];
  reported: Record<string, Reported>;
}

export const emptyQueue = (): NovaQueue => ({ address: null, events: [], reported: {} });

/** The queue file's text read back; null when it isn't a queue (the caller keeps the bad file aside rather than lose it). */
export function parseQueue(text: string): NovaQueue | null {
  try {
    const raw = JSON.parse(text) as Partial<NovaQueue> | null;
    if (raw === null || typeof raw !== 'object' || !Array.isArray(raw.events) || raw.reported === null || typeof raw.reported !== 'object') return null;
    return { address: typeof raw.address === 'string' ? raw.address : null, events: raw.events, reported: raw.reported };
  } catch {
    return null;
  }
}

/** The next events to send, oldest first, at most `max`. */
export const nextBatch = (q: NovaQueue, max: number = BATCH_MAX): NovaEvent[] => q.events.slice(0, max);

/** The queue without its first `count` events: the ones NOVA acknowledged. Order is kept. */
export const ack = (q: NovaQueue, count: number): NovaQueue => ({ ...q, events: q.events.slice(count) });

/** The queue with `events` added at the end. */
export const enqueue = (q: NovaQueue, events: NovaEvent[]): NovaQueue => ({ ...q, events: [...q.events, ...events] });

/** The address as saved: its origin. Blank is off; anything else must be https (http only on localhost or 127.0.0.1), with no login in it. */
export function addressOf(text: string): { address: string } | { off: true } | { error: string } {
  const t = text.trim();
  if (t === '') return { off: true };
  let url: URL;
  try {
    url = new URL(t);
  } catch {
    return { error: 'not a web address: use https://… (or leave it empty to turn sync off)' };
  }
  const local = url.hostname === 'localhost' || url.hostname === '127.0.0.1';
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && local)) return { error: 'the NOVA address must be https (http only on localhost or 127.0.0.1)' };
  if (url.username !== '' || url.password !== '') return { error: 'the NOVA address must not hold a login' };
  return { address: url.origin };
}

/** Whether `url` is on `address`'s origin: the only place the token is ever sent. False for anything that doesn't parse. */
export function sameOrigin(url: string, address: string): boolean {
  try {
    return new URL(url).origin === new URL(address).origin;
  } catch {
    return false;
  }
}

/** The sign-in's return address: `http://127.0.0.1:<port>/` and nothing else. */
export function isLoopbackReturn(url: string): boolean {
  try {
    const u = new URL(url);
    return u.protocol === 'http:' && u.hostname === '127.0.0.1' && u.port !== '' && u.pathname === '/' && u.search === '' && u.hash === '';
  } catch {
    return false;
  }
}

/** The address the browser is sent to for the sign-in. */
export const signInUrl = (address: string, port: number): string => `${new URL(address).origin}${SIGN_IN_PATH}?return=${encodeURIComponent(`http://127.0.0.1:${port}/`)}`;

/** A token as NOVA hands it back: one run of URL-safe characters (JWT and base64url shaped), so nothing odd reaches a header. */
export const isTokenShaped = (token: string): boolean => /^[A-Za-z0-9._~+/=-]{8,4096}$/.test(token);

/**
 * Where sync stands. `off`: no address. `signed-out`: no usable token (never signed in, signed out, or signed in on
 * another address). `refused`: NOVA refused the token (expired or revoked). `unreached`: NOVA didn't answer; the queue
 * keeps. `ok`: signed in and the last call went through (or nothing to send yet). Never holds the token.
 */
export type NovaStatus = 'off' | 'signed-out' | 'ok' | 'refused' | 'unreached';

export interface NovaState {
  status: NovaStatus;
  /** One line on why, for `unreached` and `refused`; never the token. */
  why: string | null;
  /** Events waiting to be sent. */
  queued: number;
  /** A token is held and not refused (`ok`, `unreached`). */
  signedIn: boolean;
}

/** The banner's one note: only when NOVA needs a sign-in (signed out, or the token refused) with an address set. */
export interface NovaNote {
  text: 'Sign in to NOVA';
  tooltip: string;
}

export function novaBannerOf(state: NovaState | undefined): NovaNote | null {
  if (state === undefined || (state.status !== 'signed-out' && state.status !== 'refused')) return null;
  const waiting = state.queued === 0 ? 'Nothing is waiting to send.' : `${state.queued} update${state.queued === 1 ? ' is' : 's are'} waiting, and will be sent in order once you sign in.`;
  const lead = state.status === 'refused' ? 'NOVA refused the sign-in (it has probably expired).' : "You're not signed in to NOVA.";
  return { text: 'Sign in to NOVA', tooltip: `${lead} ${waiting} ARIADNE carries on meanwhile.` };
}

/** Options' status line. */
export function novaStatusLine(state: NovaState): string {
  switch (state.status) {
    case 'off':
      return 'Sync is off: no NOVA address is set.';
    case 'signed-out':
      return state.queued === 0 ? 'Not signed in.' : `Not signed in: ${state.queued} update${state.queued === 1 ? '' : 's'} waiting to send.`;
    case 'refused':
      return `NOVA refused the sign-in: ${state.queued} update${state.queued === 1 ? '' : 's'} waiting to send.`;
    case 'unreached':
      return `NOVA not reached${state.why ? `: ${state.why}` : ''}. ${state.queued} update${state.queued === 1 ? '' : 's'} waiting to send.`;
    case 'ok':
      return state.queued === 0 ? 'Signed in.' : `Signed in: ${state.queued} update${state.queued === 1 ? '' : 's'} waiting to send.`;
  }
}
