// The Triage runs screen's view, pure: runs, items and jobs in, the rows and their buttons out. Nothing here reads or writes
// anything; the calls are the window's API (`triageRunStart`, `triageRunStop`, `triageRunReview`).

import type { Job } from '../core/job.js';
import type { Verdict } from '../core/triage.js';
import {
  DEFAULT_MAX_SPEND,
  DEFAULT_MAX_TICKETS,
  type ItemState,
  type RunItem,
  type TriageProject,
  type TriageRun,
  type TriageSearch,
  orderItems,
  reviewOutcomeOf,
  reviewable,
  runLine,
  spentOf,
  startedOf,
  triageSearchJql,
} from '../core/triagerun.js';

export interface RunRowView {
  key: string;
  title: string;
  /** The Jira status it came in with, or ''. */
  status: string;
  state: ItemState;
  /** What happened to it, in words (a verdict's own line included). */
  outcome: string;
  /** Set for a triaged ticket: the verdict as shown (Nick's correction applied) and the original beside it when corrected. */
  verdict: { verdict: Verdict; confidence: string; nextStep: string; original: { verdict: Verdict; nextStep: string } | null } | null;
  /** The job to open: the triage job, a parked one, or the job a skipped key already had. */
  jobId: string | null;
  canApprove: boolean;
  canSkip: boolean;
  /** What Nick has done with the row, in words ("Approved", "Approved with correction", "Skipped by you"), or ''. */
  decided: string;
  /** "Draft follows when the run ends": approved while the run goes. */
  note: string;
}

export interface RunView {
  id: string;
  /** "Running · 3 of 10 tickets · $1.42 of $5.00", or how it ended. */
  line: string;
  active: boolean;
  rows: RunRowView[];
}

export interface TriageRunsPanel {
  /** Newest first, at most `RUNS_SHOWN`. */
  runs: RunView[];
  /** A run is going: Start is off, Stop is on. */
  active: boolean;
  /** Why a run can't start now (twg's account isn't confirmed), or null. */
  hold: string | null;
  defaults: { maxTickets: number; maxSpend: number };
}

const RUNS_SHOWN = 3;

function rowOf(item: RunItem, run: TriageRun, job: Job | null): RunRowView {
  const outcome = reviewOutcomeOf(item, job);
  const decided = item.review === 'skipped' ? 'Skipped by you' : item.review === 'approved' ? (item.correction !== null ? 'Approved with correction' : 'Approved') : '';
  return {
    key: item.key,
    title: item.title ?? '',
    status: item.status ?? '',
    state: item.state,
    outcome: outcome.text,
    verdict: outcome.verdict === null ? null : { ...outcome.verdict },
    jobId: item.jobId,
    canApprove: reviewable(item),
    canSkip: item.review === null && !['unread', 'queued', 'running'].includes(item.state),
    decided,
    note: item.review === 'approved' && !item.drafted && run.state !== 'ended' ? 'Draft follows when the run ends' : item.drafted && item.reason !== null ? item.reason : '',
  };
}

/** The panel from what the store holds. `runsFor` gives a job's step runs, for the spend. */
export function triageRunsPanelOf(
  runs: readonly TriageRun[],
  itemsOf: (runId: string) => RunItem[],
  jobs: readonly Job[],
  runsFor: Parameters<typeof spentOf>[1],
  hold: string | null,
): TriageRunsPanel {
  const jobById = new Map(jobs.map((j) => [j.id, j]));
  const views = [...runs].reverse().slice(0, RUNS_SHOWN).map((run): RunView => {
    const items = itemsOf(run.id);
    return {
      id: run.id,
      line: runLine(run, startedOf(items), spentOf(items, runsFor)),
      active: run.state !== 'ended',
      rows: orderItems(items).map((i) => rowOf(i, run, i.jobId === null ? null : (jobById.get(i.jobId) ?? null))),
    };
  });
  return { runs: views, active: runs.some((r) => r.state !== 'ended'), hold, defaults: { maxTickets: DEFAULT_MAX_TICKETS, maxSpend: DEFAULT_MAX_SPEND } };
}

// ---- Starting from Jira: My tickets and By filter (the lists the window shows before anything runs)

/** How a run's keys are found: pasted, the signed-in user's open tickets, or every open match of a Chapter or Current Tier. */
export type StartSource = 'paste' | 'mine' | 'filter';

/** The window's choices for a search: the project (`both` only for My tickets) and the one dropdown that applies ('' is any). */
export interface SearchChoices {
  source: 'mine' | 'filter';
  project: TriageProject | 'both';
  /** The Chapter (ND) or Current Tier (NT) picked; ignored for both projects. '' is "any" (My tickets) or not chosen yet (By filter). */
  value: string;
}

/** The search these choices make: a chapter with ND, a tier with NT, neither with both. */
export function searchOf(c: SearchChoices): TriageSearch {
  const projects: TriageProject[] = c.project === 'both' ? ['ND', 'NT'] : [c.project];
  const value = c.value.trim() === '' ? null : c.value;
  return { source: c.source, projects, chapter: c.project === 'ND' ? value : null, tier: c.project === 'NT' ? value : null };
}

/** Whether Find is on: the search makes sense (By filter has its project and value). */
export const searchReady = (c: SearchChoices): boolean => typeof triageSearchJql(searchOf(c)) === 'string';

/** Identifies a search: the window clears its list whenever this changes, so a list that no longer matches the choices can't be started. */
export const searchKey = (c: SearchChoices): string => JSON.stringify([c.source, c.project, c.project === 'both' ? '' : c.value]);

/**
 * Whether the Chapter and Current Tier values should be read from Jira now: a list form is open and they are not read, not being read,
 * and not already held. A failed read (`{ why }`) is read again when the window re-runs this (the Jira account hold lifting), never in a loop.
 */
export const choicesNeedRead = (listed: boolean, choices: 'reading' | object | null): boolean => listed && choices !== 'reading' && (choices === null || 'why' in choices);

/** The list's heading: "37 tickets, oldest first", and, when it was cut, that there are more. */
export function countLine(count: number, truncated: boolean): string {
  const n = `${count} ${count === 1 ? 'ticket' : 'tickets'}`;
  return truncated ? `First ${n}, oldest first: there are more, narrow the search to see them` : `${n}, oldest first`;
}

/** The keys to start: the list's keys, in its order, less the unticked ones. */
export const tickedKeys = (rows: readonly { key: string }[], unticked: ReadonlySet<string>): string[] => rows.filter((r) => !unticked.has(r.key)).map((r) => r.key);

/** Said beside the list once it is long: the run reads each ticket once up front, as one started from pasted keys does. */
export const READ_FIRST_NOTE = 'Each ticket is read once from Jira before the first one starts; the ticket limit then decides how many are triaged.';
export const READ_FIRST_FROM = 20;
export const readFirstNote = (ticked: number): string => (ticked > READ_FIRST_FROM ? READ_FIRST_NOTE : '');
