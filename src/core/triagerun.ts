// A triage run over a list of ticket keys, pure: the model, the rules and the words. The run's I/O (twg reads, adding jobs,
// the store) is src/runner/triagerun.ts's. A run works keys oldest first as single-ticket triage jobs (`bulk: true`), one
// at a time, parks what needs a person and goes on, and ends at its ticket or spend limit saying which. It never writes
// Jira, changes a repo or calls a model of its own: only the triage jobs it adds run Claude, exactly as one from the box.

import { ownCostsOf } from './cost.js';
import { type Job, waitsOnYou } from './job.js';
import { type Confidence, type TriageVerdict, type Verdict, VERDICT_LABEL, isVerdict } from './triage.js';

/** Jira status names, compared without case. Checked against Jira by hand before they were relied on (docs/triage-run.md). */
export const STATUS_PEER_REVIEW = 'To Peer Review';
export const STATUS_BLOCKED = ['Blocked', 'Waiting on Customer Care'] as const;
/** A linked blocker in one of these is resolved. */
export const STATUS_RESOLVED = ['Done', 'Closed', 'Resolved', 'Cancelled', 'Canceled', "Won't Do"] as const;

/** The most keys one run takes, as Add a job's From Jira. */
export const RUN_KEYS_MAX = 50;
export const DEFAULT_MAX_TICKETS = 10;
export const DEFAULT_MAX_SPEND = 5;

const is = (status: string | null, names: readonly string[]): boolean => status !== null && names.some((n) => n.toLowerCase() === status.trim().toLowerCase());

/** `reading` (one twg read per key, before any job), `running` (jobs, one at a time) or `ended`. */
export type RunState = 'reading' | 'running' | 'ended';

export interface TriageRun {
  id: string;
  createdAt: string;
  maxTickets: number;
  /** API-equivalent dollars (core/cost.ts's `ownCostsOf`): never a price table. */
  maxSpend: number;
  state: RunState;
  /** Why it ended ("stopped: ticket limit (2)", "stopped: by you", "finished: every key worked"); null while it goes on. */
  endReason: string | null;
  endedAt: string | null;
}

/**
 * Where one key stands. `unread` and `queued` are before its turn; `not-started` is a key the run ended before reaching;
 * `skipped` has a job already; `review-chase` and `light` cost no model run; `running` and `done` are its triage job's;
 * `parked` needs a person (a read that failed, a question, a stop).
 */
export type ItemState = 'unread' | 'queued' | 'not-started' | 'skipped' | 'review-chase' | 'light' | 'running' | 'done' | 'parked';

export type LightResult = 'still-blocked' | 'blocker-resolved' | 'cannot-tell';

export interface RunItem {
  runId: string;
  key: string;
  /** Its place in the list as given, for the order of the rows once nothing is known. */
  position: number;
  state: ItemState;
  title: string | null;
  /** The Jira status it came in with. */
  status: string | null;
  /** Jira `created`, ISO. */
  created: string | null;
  assignee: string | null;
  /** The keys it is linked to as "is blocked by". */
  blockers: string[];
  reason: string | null;
  /** The triage job (or, for `skipped`, the job that was already there). */
  jobId: string | null;
  light: { result: LightResult; why: string } | null;
  /** Nick's decision on the row; null until he makes one. */
  review: 'approved' | 'skipped' | null;
  /** Nick's edit of the verdict, kept beside the original (which is on the job). */
  correction: { verdict?: Verdict; nextStep: string } | null;
  reviewedAt: string | null;
  /** The approval has been sent to the job, which drafts the verdict card. */
  drafted: boolean;
}

/** What one `twg jira workitem get` gave for a key. */
export interface TriageFacts {
  key: string;
  summary: string;
  status: string;
  created: string;
  assignee: string | null;
  /** Linked work items, with how they are linked ("is blocked by"). */
  links: { type: string; key: string }[];
}

export const newItem = (runId: string, key: string, position: number): RunItem => ({
  runId,
  key,
  position,
  state: 'unread',
  title: null,
  status: null,
  created: null,
  assignee: null,
  blockers: [],
  reason: null,
  jobId: null,
  light: null,
  review: null,
  correction: null,
  reviewedAt: null,
  drafted: false,
});

/** Whether a ticket key is one a run takes: ND or NT. */
export const isRunKey = (key: string): boolean => /^(ND|NT)-\d+$/.test(key);

/** The number in a key, for ties. */
export const keyNumber = (key: string): number => Number(/-(\d+)$/.exec(key)?.[1] ?? 0);

/** What a key becomes before any model run: `has-job`, `review-chase`, `light` (Blocked or waiting), or `triage`. */
export type Class = 'has-job' | 'review-chase' | 'light' | 'triage';

/**
 * An ND ticket in To Peer Review is a chase, not an investigation; an NT in that status is triaged like any other. Blocked and
 * Waiting on Customer Care get the light check, whatever the project. A key that already has a job is never run again.
 */
export function classify(key: string, status: string, hasJob: boolean): Class {
  if (hasJob) return 'has-job';
  if (key.toUpperCase().startsWith('ND-') && is(status, [STATUS_PEER_REVIEW])) return 'review-chase';
  if (is(status, STATUS_BLOCKED)) return 'light';
  return 'triage';
}

/** Oldest first by Jira `created`; ties (and a missing date, which sorts last) by key number. Never changes its input. */
export function orderItems<T extends Pick<RunItem, 'key' | 'created'>>(items: readonly T[]): T[] {
  const time = (i: T): number => {
    const t = i.created === null ? Number.NaN : Date.parse(i.created);
    return Number.isNaN(t) ? Number.POSITIVE_INFINITY : t;
  };
  return [...items].sort((a, b) => (time(a) === time(b) ? keyNumber(a.key) - keyNumber(b.key) : time(a) < time(b) ? -1 : 1));
}

/** The keys a ticket is linked to as "is blocked by". */
export function blockersOf(links: readonly { type: string; key: string }[]): string[] {
  return [...new Set(links.filter((l) => /blocked by/i.test(l.type)).map((l) => l.key))];
}

/**
 * The light check, with no model run: a ticket still in Blocked or Waiting on Customer Care whose linked blockers aren't all
 * resolved is `still-blocked`; every blocker resolved is `blocker-resolved`; no blocker links, a blocker that couldn't be read or
 * a status that has changed is `cannot-tell`. One line of why, with the latest comment's date.
 */
export function lightCheckOf(
  status: string,
  blockers: readonly { key: string; status: string | null }[],
  latestCommentAt: string | null,
): { result: LightResult; why: string } {
  const comment = latestCommentAt === null ? 'no comment date read' : `latest comment ${latestCommentAt.slice(0, 10)}`;
  if (!is(status, STATUS_BLOCKED)) return { result: 'cannot-tell', why: `now ${status}, no longer blocked; ${comment}` };
  if (blockers.length === 0) return { result: 'cannot-tell', why: `${status} but no blocker is linked; ${comment}` };
  const unknown = blockers.filter((b) => b.status === null);
  if (unknown.length > 0) return { result: 'cannot-tell', why: `couldn't read ${unknown.map((b) => b.key).join(', ')}; ${comment}` };
  const open = blockers.filter((b) => !is(b.status, STATUS_RESOLVED));
  if (open.length === 0) return { result: 'blocker-resolved', why: `${blockers.map((b) => `${b.key} is ${b.status}`).join(', ')}; ${comment}` };
  return { result: 'still-blocked', why: `${open.map((b) => `${b.key} is ${b.status}`).join(', ')}; ${comment}` };
}

/** What a triage job's state means for its item: a verdict is `done`; a card, a stop or a close is `parked` with why; else still `running`. */
export function itemAfterJob(job: Job | null): { state: 'running' | 'done' | 'parked'; reason: string | null } {
  if (job === null) return { state: 'running', reason: null };
  if (job.outcome?.kind === 'verdict') return { state: 'done', reason: null };
  if (job.closed !== null) return { state: 'parked', reason: `closed: ${job.closed.reason}` };
  if (job.stopped !== null) return { state: 'parked', reason: `stopped: ${job.stopped.reason}` };
  if (waitsOnYou(job)) {
    const w = job.waiting;
    return { state: 'parked', reason: w === null ? 'waiting on a card' : w.kind === 'question' ? `asked: ${w.text}` : `waiting: ${w.kind}` };
  }
  return { state: 'running', reason: null };
}

/** Whether the limits stop the next ticket from starting: the reason, or null. Checked only before a start, never mid-run. */
export function limitReached(run: Pick<TriageRun, 'maxTickets' | 'maxSpend'>, started: number, spent: number): string | null {
  if (started >= run.maxTickets) return `stopped: ticket limit (${run.maxTickets})`;
  if (spent >= run.maxSpend) return `stopped: spend limit ($${run.maxSpend.toFixed(2)})`;
  return null;
}

/** How many of a run's tickets got a triage job: the ticket limit's count. Skips, review chases and light checks don't. */
export const startedOf = (items: readonly RunItem[]): number => items.filter((i) => i.jobId !== null && i.state !== 'skipped').length;

/**
 * What the run's own jobs have cost so far, API-equivalent dollars (`ownCostsOf` over each job's runs: a resumed session's cost is
 * a running total, so its earlier figure is taken off). A run with no cost figure counts nothing. The skipped keys' jobs aren't the run's.
 */
export function spentOf(items: readonly RunItem[], runsFor: (jobId: string) => Parameters<typeof ownCostsOf>[0]): number {
  let total = 0;
  for (const i of items) {
    if (i.jobId === null || i.state === 'skipped') continue;
    for (const cost of ownCostsOf(runsFor(i.jobId)).values()) total += cost ?? 0;
  }
  return total;
}

/** What the run does next. */
export type Next = { do: 'start'; key: string } | { do: 'wait' } | { do: 'end'; reason: string };

/**
 * One job at a time: wait while one runs; else the first queued key, unless a limit stops it (the reason names which); else the
 * run is finished. Pure: `started` is how many items have a triage job, `spent` the API-equivalent dollars so far.
 */
export function nextAction(run: TriageRun, items: readonly RunItem[], spent: number): Next {
  if (run.state === 'ended') return { do: 'wait' };
  if (items.some((i) => i.state === 'running')) return { do: 'wait' };
  const next = orderItems(items.filter((i) => i.state === 'queued'))[0];
  if (next === undefined) return { do: 'end', reason: 'finished: every key worked' };
  const why = limitReached(run, startedOf(items), spent);
  return why === null ? { do: 'start', key: next.key } : { do: 'end', reason: why };
}

/** The keys a run starts from: ND or NT only, once each, at most `RUN_KEYS_MAX`; or why not. */
export function parseRunKeys(text: string): string[] | string {
  const words = text.split(/[\s,;]+/).map((w) => w.trim().toUpperCase()).filter(Boolean);
  if (words.length === 0) return 'Paste one or more ticket keys, ND or NT, like ND-123.';
  const keys: string[] = [];
  for (const w of words) {
    if (!isRunKey(w)) return `'${w}' isn't an ND or NT ticket key, like ND-123`;
    if (!keys.includes(w)) keys.push(w);
  }
  return keys.length > RUN_KEYS_MAX ? `That's ${keys.length} keys: ${RUN_KEYS_MAX} at most in a run.` : keys;
}

/** The most tickets a list found through Jira holds: past this the list is cut and says so (a mistaken filter can't page forever). */
export const RUN_LIST_MAX = 1000;

/**
 * The keys a run starts from when they were ticked in a list: each an ND or NT key, upper-cased, once, in the order given (the
 * list's, oldest first), at most `RUN_LIST_MAX`; or why not. Unlike `parseRunKeys` it has no 50 cap: the run's own ticket limit
 * decides how many are triaged.
 */
export function parseRunKeyList(keys: unknown): string[] | string {
  if (!Array.isArray(keys)) return 'No ticket keys were sent.';
  const out: string[] = [];
  for (const k of keys) {
    const key = typeof k === 'string' ? k.trim().toUpperCase() : '';
    if (!isRunKey(key)) return `'${typeof k === 'string' ? k : String(k)}' isn't an ND or NT ticket key, like ND-123`;
    if (!out.includes(key)) out.push(key);
  }
  if (out.length === 0) return 'Tick at least one ticket.';
  return out.length > RUN_LIST_MAX ? `That's ${out.length} keys: ${RUN_LIST_MAX} at most in a run.` : out;
}

/** The Jira projects a triage run's search can name. */
export type TriageProject = 'ND' | 'NT';

/**
 * A search that finds a run's keys. `mine`: the signed-in user's open tickets in one or both projects, optionally narrowed (ND by
 * `chapter`, NT by `tier`). `filter`: every open ticket of ONE project with its chapter or tier, whoever it is assigned to.
 */
export interface TriageSearch {
  source: 'mine' | 'filter';
  projects: TriageProject[];
  chapter?: string | null;
  tier?: string | null;
}

/** Chapter and Current Tier as JQL names their custom fields (their ids are in src/runner/jira.ts); the VALUES are always Jira's. */
export const CHAPTER_CF = 'cf[15392]';
export const TIER_CF = 'cf[12981]';

/** A search as the window sent it, checked for shape only (`triageSearchJql` checks that it makes sense); or why not. */
export function parseTriageSearch(v: unknown): TriageSearch | string {
  if (v === null || typeof v !== 'object') return 'No search was sent.';
  const o = v as Record<string, unknown>;
  if (o.source !== 'mine' && o.source !== 'filter') return 'Choose My tickets or By filter.';
  if (!Array.isArray(o.projects) || o.projects.length === 0) return 'Choose ND, NT or both.';
  const projects: TriageProject[] = [];
  for (const p of o.projects) {
    if (p !== 'ND' && p !== 'NT') return `'${String(p)}' isn't ND or NT.`;
    if (!projects.includes(p)) projects.push(p);
  }
  const text = (x: unknown): string | null | undefined => (x === undefined || x === null ? null : typeof x === 'string' ? x : undefined);
  const chapter = text(o.chapter);
  const tier = text(o.tier);
  if (chapter === undefined || tier === undefined) return 'The chapter and the tier are text.';
  return { source: o.source, projects, chapter, tier };
}

/** A value as a JQL string: in double quotes, with `\` and `"` escaped so it can't close the string and add a clause. */
export const jqlString = (value: string): string => `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;

/**
 * The JQL for a search: every open ticket (status category not Done), oldest first. My tickets add `assignee = currentUser()`.
 * By filter needs exactly one project and its value (Chapter for ND, Current Tier for NT) and, unlike Up next, adds NO Squad
 * clause. A chapter only goes with ND and a tier only with NT. Or why not (`refused`).
 */
export function triageSearchJql(s: TriageSearch): string | { refused: string } {
  const chapter = s.chapter?.trim() ?? '';
  const tier = s.tier?.trim() ?? '';
  const nd = s.projects.includes('ND');
  const nt = s.projects.includes('NT');
  if (!nd && !nt) return { refused: 'Choose ND, NT or both.' };
  if (/[\r\n]/.test(chapter + tier)) return { refused: 'A chapter or tier can only be one line.' };
  if (chapter !== '' && !(nd && !nt)) return { refused: 'A chapter goes with ND alone.' };
  if (tier !== '' && !(nt && !nd)) return { refused: 'A current tier goes with NT alone.' };
  if (s.source === 'filter') {
    if (nd && nt) return { refused: 'By filter takes one project: ND with a chapter, or NT with a current tier.' };
    if (nd && chapter === '') return { refused: 'Choose a chapter.' };
    if (nt && tier === '') return { refused: 'Choose a current tier.' };
  }
  const clauses = [nd && nt ? 'project in (ND, NT)' : nd ? 'project = ND' : 'project = NT'];
  if (s.source === 'mine') clauses.push('assignee = currentUser()');
  if (chapter !== '') clauses.push(`${CHAPTER_CF} = ${jqlString(chapter)}`);
  if (tier !== '') clauses.push(`${TIER_CF} = ${jqlString(tier)}`);
  clauses.push('statusCategory != Done');
  return `${clauses.join(' AND ')} ORDER BY created ASC`;
}

/** The two limits as typed, or why not: a whole number of tickets above 0 and a spend above 0. */
export function parseLimits(maxTickets: unknown, maxSpend: unknown): { maxTickets: number; maxSpend: number } | string {
  const t = typeof maxTickets === 'string' ? Number(maxTickets.trim()) : maxTickets;
  const s = typeof maxSpend === 'string' ? Number(maxSpend.trim().replace(/^\$/, '')) : maxSpend;
  if (typeof t !== 'number' || !Number.isInteger(t) || t < 1) return 'Max tickets is a whole number, 1 or more.';
  if (typeof s !== 'number' || !Number.isFinite(s) || s <= 0) return 'Max spend is a number of dollars above 0.';
  return { maxTickets: t, maxSpend: s };
}

/** The run in one line: "Running · 3 of 10 tickets · $1.42 of $5.00", or how it ended. */
export function runLine(run: TriageRun, started: number, spent: number): string {
  if (run.state === 'reading') return 'Reading the tickets…';
  const money = `$${spent.toFixed(2)} of $${run.maxSpend.toFixed(2)}`;
  if (run.state === 'ended') {
    const why = run.endReason ?? 'ended';
    const lead = why.charAt(0).toUpperCase() + why.slice(1);
    return `${lead} · ${started} of ${run.maxTickets} tickets · ${money}`;
  }
  return `Running · ${started} of ${run.maxTickets} tickets · ${money}`;
}

/** What a review row shows for its outcome. `verdict` is the job's, with Nick's correction applied when he made one. */
export interface ReviewOutcome {
  text: string;
  verdict: { verdict: Verdict; confidence: Confidence; nextStep: string; original: { verdict: Verdict; nextStep: string } | null } | null;
}

/** The words for one item's outcome, and the verdict behind them when it has one. */
export function reviewOutcomeOf(item: RunItem, job: Job | null): ReviewOutcome {
  const v: TriageVerdict | null = job?.outcome?.kind === 'verdict' ? job.outcome.verdict : null;
  if (item.state === 'done' && v !== null) {
    // After approval the job holds the corrected verdict; the original is on its review record. Before it, the correction is the item's.
    const original = job?.triageReview?.original ?? null;
    const shown = item.correction !== null && original === null ? { verdict: item.correction.verdict ?? v.verdict, nextStep: item.correction.nextStep } : { verdict: v.verdict, nextStep: v.nextStep };
    const from = original ?? (item.correction !== null ? { verdict: v.verdict, nextStep: v.nextStep } : null);
    return {
      text: `${VERDICT_LABEL[shown.verdict]} · ${v.confidence} confidence · ${shown.nextStep}`,
      verdict: { verdict: shown.verdict, confidence: v.confidence, nextStep: shown.nextStep, original: from },
    };
  }
  switch (item.state) {
    case 'unread':
      return { text: 'Reading…', verdict: null };
    case 'queued':
      return { text: 'Waiting its turn', verdict: null };
    case 'not-started':
      return { text: 'Not started', verdict: null };
    case 'skipped':
      return { text: item.reason ?? 'Skipped: has a job', verdict: null };
    case 'review-chase':
      return { text: 'Review chase (To Peer Review)', verdict: null };
    case 'light': {
      const l = item.light;
      const word = l?.result === 'still-blocked' ? 'Still blocked' : l?.result === 'blocker-resolved' ? 'Blocker resolved' : "Can't tell";
      return { text: l ? `${word}: ${l.why}` : word, verdict: null };
    }
    case 'running':
      return { text: 'Triage running', verdict: null };
    case 'parked':
      return { text: `Parked: ${item.reason ?? 'needs you'}`, verdict: null };
    case 'done':
      return { text: 'Triaged', verdict: null };
  }
}

/** Whether Nick's correction is a valid edit: a non-blank next step, and a verdict word only if it is one of the six. */
export function parseCorrection(nextStep: unknown, verdict: unknown): { verdict?: Verdict; nextStep: string } | string {
  const step = typeof nextStep === 'string' ? nextStep.replace(/\s+/g, ' ').trim() : '';
  if (step === '') return 'Type the next step the person should take.';
  if (verdict === undefined || verdict === null || verdict === '') return { nextStep: step.slice(0, 400) };
  if (!isVerdict(verdict)) return `'${String(verdict)}' isn't one of the six verdicts.`;
  return { verdict, nextStep: step.slice(0, 400) };
}

/** Whether an item can be approved, corrected or skipped now: its triage is done and Nick hasn't decided on it. */
export const reviewable = (item: RunItem): boolean => item.state === 'done' && item.review === null;
