// The main screen's project line: one compact row per project, above Waiting on you. The full plan (every phase and
// planned job) lives on the project screen and the Plans screen; the line says only where the project is, what is
// running, how much waits on Nick, and the next job to start. Pure: the window bundles it and the tests run it
// without a DOM.

import { type Job, waitsOnYou } from '../core/job.js';
import { FEEDBACK_SEARCH, NO_PHASE_YET, type ProjectView, currentPhase, inWorkingOrder, mergedOf } from '../core/project.js';
import { plannedTitle } from '../core/title.js';

/** How many project lines the main screen shows before "n more". */
export const PROJECT_LINES_MAX = 3;

export interface ProjectLine {
  name: string;
  /** "Projects · 4 of 9 merged": the current phase's name and progress, or `NO_PHASE_YET`. */
  phase: string;
  /** The planned jobs running now, by id, in phase order. */
  running: string[];
  /** How many of the project's jobs wait on Nick: its planned jobs' and its planning jobs'. */
  waiting: number;
  /**
   * The first offered planned job in working order (phase, then Must, Should, Could, then list position; never a
   * Won't), or null. An Add a repo step has no Start: it is done on the project screen.
   */
  next: { id: string; title: string; addRepo: boolean } | null;
  keepGoing: boolean;
  /** How many of its jobs merged but delivered only part of their Done-when and wait on Nick's decision. Present only when above 0. */
  partial?: number;
  /**
   * Its kept search's new matches (in no project yet): "3 new feedback items", and their keys for the From Jira tab it
   * opens. Null with none, or no kept search. Nothing is added until Nick ticks one there.
   */
  newItems: { label: string; keys: string[] } | null;
}

/** What a project's kept search found, as SavedSearches' view gives it: its name and its new matches. */
export interface NewItems {
  name: string;
  keys: string[];
}

/** "3 new feedback items" for the saved search Feedback for me, else "1 new item from <its name>". Empty with none. */
export function newItemsLabel(found: NewItems | undefined): string {
  const n = found?.keys.length ?? 0;
  if (!found || n === 0) return '';
  const items = n === 1 ? 'item' : 'items';
  return found.name === FEEDBACK_SEARCH.name ? `${n} new feedback ${items}` : `${n} new ${items} from ${found.name}`;
}

/** The project row's new items, or null with none. */
export function newItemsOf(found: NewItems | undefined): ProjectLine['newItems'] {
  const label = newItemsLabel(found);
  return label && found ? { label, keys: found.keys } : null;
}

/** A job belongs to the project if it is one of its planned jobs, or plans a phase of it (the name's case ignored). */
export function isProjectJob(name: string, job: Job): boolean {
  if (job.project?.project === name) return true;
  return job.kind === 'plan-phase' && (job.planning?.project ?? '').trim().toLowerCase() === name.trim().toLowerCase();
}

export function projectLineOf(view: ProjectView, jobs: Job[], found?: NewItems): ProjectLine {
  const phase = currentPhase(view);
  const planned = view.phases.flatMap((p) => p.jobs);
  // The next job is keep going's next: in working order (phase, band, list position), never a Won't.
  const next = inWorkingOrder(view.phases).find((j) => j.state === 'offered' && j.moscow !== 'wont') ?? null;
  const partial = planned.filter((j) => j.state === 'partial').length;
  return {
    name: view.name,
    phase: phase ? `${phase.name} · ${mergedOf(phase)}` : NO_PHASE_YET,
    running: planned.filter((j) => j.state === 'running').map((j) => j.id),
    waiting: jobs.filter((j) => isProjectJob(view.name, j) && waitsOnYou(j)).length,
    next: next && { id: next.id, title: plannedTitle(next), addRepo: next.kind === 'add-repo' },
    keepGoing: view.keepGoing,
    ...(partial > 0 ? { partial } : {}),
    newItems: newItemsOf(found),
  };
}

/** The lines the main screen shows (at most `max`), and how many projects are left for Open project. */
export function projectLinesOf(
  projects: ProjectView[],
  jobs: Job[],
  max = PROJECT_LINES_MAX,
  found: Record<string, NewItems> = {},
): { lines: ProjectLine[]; more: number } {
  return { lines: projects.slice(0, max).map((p) => projectLineOf(p, jobs, found[p.name])), more: Math.max(0, projects.length - max) };
}

/** "1 more", "2 more". */
export function moreLabel(n: number): string {
  return `${n} more`;
}

/** "running B3", "running B3, B5"; empty with nothing running. */
export function runningLabel(ids: string[]): string {
  return ids.length === 0 ? '' : `running ${ids.join(', ')}`;
}

/** "1 waiting on you"; empty with none. */
export function waitingLabel(n: number): string {
  return n === 0 ? '' : `${n} waiting on you`;
}
