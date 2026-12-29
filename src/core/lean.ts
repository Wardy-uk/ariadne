// The lean lane (D58), pure. A lean job is one whose request is already written in full (a project's planned job, in
// Nick's own projects), so ARIADNE skips the steps that only re-do what the request says: understand (the app writes
// the brief itself), plan (no plan card) and recheck (after fix the job goes to the PR). It keeps build, one review on
// its own, cheaper Options row, and fix. docs/pilot.md has the whole of it.

import type { Job } from './job.js';
import { shortTitle } from './title.js';

/** The marker `plannedRequest` puts between a planned job's request and its done-when. */
const DONE_WHEN = '\n\nDone when:';

type LeanFields = { lean?: boolean | undefined; hard?: boolean | undefined; kind?: Job['kind'] | undefined; ticketKey?: string | null | undefined; extras?: readonly unknown[] | undefined };

/** Why a job can never be lean, in a few words; null when it can. Only a plain build job can: the rest need understand. */
export function leanWhyNot(job: LeanFields): string | null {
  if (job.kind === 'triage') return 'a triage is understand';
  if (job.kind === 'ticket' || (job.ticketKey ?? null) !== null) return 'a ticket job needs understand to read its ticket';
  if (job.kind === 'investigate') return 'an investigation is understand';
  if (job.kind === 'plan-phase') return 'a planning job is its own plan step';
  if (job.hard === true) return 'a hard job runs the full process';
  if (Array.isArray(job.extras) && job.extras.length > 0) return 'a job across several repos always plans (D41)';
  return null;
}

/** Whether the job runs the lean lane: it was marked, and it is a job that can be. */
export function leanOf(job: LeanFields): boolean {
  return job.lean === true && leanWhyNot(job) === null;
}

/**
 * Whether a planned job starts lean: its own `"lean"` wins over its project's, and a job that can't be lean (hard, or on a
 * ticket) is started full. `lean` is only ever written onto a job that is.
 */
export function plannedIsLean(
  planned: { lean?: boolean | undefined; hard?: boolean | undefined; ticket?: string | undefined },
  project: { lean?: boolean | undefined },
): boolean {
  const wanted = planned.lean ?? project.lean ?? false;
  return wanted && leanWhyNot({ hard: planned.hard, ticketKey: planned.ticket ?? null }) === null;
}

export interface LeanBrief {
  /** `.work-loop/brief.md`: what understand would have written, without the reading. */
  brief: string;
  /** `.work-loop/done-when.md`: the request's own done-when, which the reviewer sees. */
  doneWhen: string;
  title: string;
  summary: string;
}

/**
 * What the app writes in understand's place, from the job's request. A planned job's request ends "Done when: ..."
 * (`plannedRequest`); the last such marker is the done-when, and a request with none is its own done-when.
 */
export function leanBrief(request: string): LeanBrief {
  const text = request.trim();
  const at = text.lastIndexOf(DONE_WHEN);
  const doneWhen = at < 0 ? text : text.slice(at + DONE_WHEN.length).trim();
  const body = at < 0 ? text : text.slice(0, at).trim();
  const first = (body.split(/\r?\n/).find((l) => l.trim() !== '') ?? text).replace(/\s+/g, ' ').trim();
  const brief = [
    `Title: ${shortTitle(first)}`,
    `Summary: ${first}`,
    'Outcome: change',
    'Why: a lean job. Its request was written in full beforehand, so ARIADNE did not run understand: it wrote this brief from the request.',
    '',
    body,
    '',
    '## Files',
    '',
    "Not listed: a lean job has no understand step to list them. The size limits are held to the build's real diff.",
    '',
    'Visible change: not assessed (a lean job)',
    '',
  ].join('\n');
  return { brief, doneWhen, title: shortTitle(first), summary: first };
}
