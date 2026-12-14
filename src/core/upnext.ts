// Up next: one suggestion at a time from the ND queue, with its reason. Pure: the runner reads Jira, this picks.
// It only suggests. Nothing starts until Nick presses Start.

import type { Job } from './job.js';
import { type TicketHolder, projectTicketKeys } from './project.js';

/** Where a ticket came from, best first: Nick's own, then nobody's, then the rest of his Chapter's. */
export type Tier = 'mine' | 'unassigned' | 'chapter';

export const TIERS: Tier[] = ['mine', 'unassigned', 'chapter'];

export interface Candidate {
  key: string;
  summary: string;
  status: string;
  priority: string | null;
  created: string;
  tier: Tier;
  /** Its place in its tier's JQL order (ND's Rank: sprint and backlog order). */
  order: number;
  /** A linked NT whose customer is overdue an update, if any. */
  overdueNt: string | null;
}

/** Skip hides a ticket for 24 hours; Not mine hides it for good. */
export interface Dismissal {
  key: string;
  kind: 'skip' | 'not-mine';
  until: string | null;
}

export interface Suggestion {
  candidate: Candidate;
  reason: string;
}

export const SKIP_HOURS = 24;

/** Unset counts as Normal. Jira here has no Highest or High. */
const PRIORITY_RANK: Record<string, number> = { Blocker: 0, Critical: 1, Major: 2, Normal: 3, Minor: 4 };
const priorityRank = (p: string | null): number => PRIORITY_RANK[p ?? 'Normal'] ?? 3;

const TIER_TEXT: Record<Tier, string> = { mine: 'Yours', unassigned: 'Unassigned', chapter: "In your Chapter, someone else's" };

export interface UpNextPick {
  suggestion: Suggestion | null;
  /**
   * How many open tickets not assigned to Nick are held back until he says yes to them: more than 0 only when none
   * of his own is open and he hasn't said yes. Then Up next asks instead of suggesting.
   */
  othersWaiting: number;
}

/**
 * The next ticket to suggest: by tier, then priority, then a linked NT overdue an update, then ND's own order.
 * Leaves out what Nick skipped (for 24 hours) or said isn't his, and tickets a job is already on.
 * Nick's own always come first. With none of his open, a ticket not assigned to him is suggested only once he has
 * said yes to them (`othersAllowed`); until then the pick says how many are waiting, so Up next can ask.
 */
export function pickNext(candidates: Candidate[], dismissals: Dismissal[], busyKeys: Set<string>, now: Date, othersAllowed: boolean): UpNextPick {
  const ranked = rank(candidates, dismissals, busyKeys, now);
  const best = ranked[0];
  if (!best) return { suggestion: null, othersWaiting: 0 };
  if (best.tier !== 'mine' && !othersAllowed) return { suggestion: null, othersWaiting: ranked.length };
  return { suggestion: { candidate: best, reason: reasonFor(best, now) }, othersWaiting: 0 };
}

/** The open tickets, best first. */
function rank(candidates: Candidate[], dismissals: Dismissal[], busyKeys: Set<string>, now: Date): Candidate[] {
  const hidden = new Set(
    dismissals.filter((d) => d.kind === 'not-mine' || (d.until !== null && Date.parse(d.until) > now.getTime())).map((d) => d.key),
  );
  const seen = new Set<string>();
  const open = candidates.filter((c) => {
    if (hidden.has(c.key) || busyKeys.has(c.key) || seen.has(c.key)) return false;
    seen.add(c.key);
    return true;
  });
  return open.sort(
    (a, b) =>
      TIERS.indexOf(a.tier) - TIERS.indexOf(b.tier) ||
      priorityRank(a.priority) - priorityRank(b.priority) ||
      Number(b.overdueNt !== null) - Number(a.overdueNt !== null) ||
      a.order - b.order,
  );
}

function reasonFor(c: Candidate, now: Date): string {
  const parts = [TIER_TEXT[c.tier], c.priority ?? 'no priority set', c.status];
  if (c.overdueNt) parts.push(`${c.overdueNt} is overdue an update`);
  const days = Math.floor((now.getTime() - Date.parse(c.created)) / 86_400_000);
  if (Number.isFinite(days)) parts.push(days === 0 ? 'opened today' : `open ${days} day${days === 1 ? '' : 's'}`);
  return parts.join(' · ');
}

/**
 * Tickets a job is on until it reaches Done (merged, cancelled or stopped by understand), and tickets that are a
 * project's planned job (added by Add to project or Add a job): upper case, so Jira's keys match whatever case was saved.
 */
export function busyKeys(jobs: Job[], projects: TicketHolder[] = []): Set<string> {
  const onJob = jobs.flatMap((j) => (j.ticketKey !== null && j.stage !== 'done' ? [j.ticketKey] : []));
  return new Set([...onJob, ...projectTicketKeys(projects)]);
}

/** What a job started from Up next asks for. Its first line is the ask; the summary is for the card. */
export function ticketRequest(c: Pick<Candidate, 'key' | 'summary'>): string {
  return `Read ${c.key}, find the problem and fix it. (${c.summary})`;
}

export function skipUntil(now: Date): string {
  return new Date(now.getTime() + SKIP_HOURS * 3_600_000).toISOString();
}
