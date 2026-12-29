// The Triage runs screen's view, pure: runs, items and jobs in, the rows and their buttons out. Nothing here reads or writes
// anything; the calls are the window's API (`triageRunStart`, `triageRunStop`, `triageRunReview`).

import type { Job } from '../core/job.js';
import type { Verdict } from '../core/triage.js';
import {
  DEFAULT_MAX_SPEND,
  DEFAULT_MAX_TICKETS,
  type ItemState,
  type RunItem,
  type TriageRun,
  orderItems,
  reviewOutcomeOf,
  reviewable,
  runLine,
  spentOf,
  startedOf,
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
