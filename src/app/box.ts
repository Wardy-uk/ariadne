// The box's four modes (New job, New project, Open project, Add a repo) and what each sends. Pure, and imports types only, so the
// window bundles it and the tests run it without a DOM: the components call these and draw what they say.

import type { NewRepoSpec } from '../core/job.js';
import { type ProjectView, phaseLine } from '../core/project.js';
import type { StartResult, WorkLoopApi } from './api.js';
import { INVESTIGATE, TRIAGE } from './board.js';
import type { KnownRepo } from './request.js';

export const BOX_MODES = ['new-job', 'new-project', 'open-project', 'add-repo'] as const;
export type BoxMode = (typeof BOX_MODES)[number];

export const BOX_MODE_LABELS: Record<BoxMode, string> = {
  'new-job': 'New job',
  'new-project': 'New project',
  'open-project': 'Open project',
  'add-repo': 'Add a repo',
};

/** Where the window keeps the last mode used (its localStorage). */
export const BOX_MODE_KEY = 'work-loop:box-mode';

/** The saved mode if it is one, else New job. */
export function modeOf(saved: string | null | undefined): BoxMode {
  return (BOX_MODES as readonly string[]).includes(saved ?? '') ? (saved as BoxMode) : 'new-job';
}

export interface ModeStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

/** The last mode used. Getting the storage or reading it may throw (no storage, blocked): then New job. */
export function loadMode(storage: () => ModeStorage | null | undefined): BoxMode {
  try {
    return modeOf(storage()?.getItem(BOX_MODE_KEY));
  } catch {
    return 'new-job';
  }
}

/**
 * The tab the box opens on: Add a repo while there are no repos at all (a new engineer's first run, or a repos.json
 * that reads but lists none), whatever was saved, since nothing else can start; otherwise the saved one. A repos.json
 * that doesn't parse (`reposError`) isn't an empty list: the saved tab, with the error under the box.
 */
export function openingMode(saved: BoxMode, repoCount: number, reposError: string | null = null): BoxMode {
  return repoCount === 0 && reposError === null ? 'add-repo' : saved;
}

/** What a job started with no repos at all says (a new engineer's first run): where to add one. */
export const NO_REPOS_YET = 'No repos yet: add one on the Add a repo tab.';

/** Remembers the mode; a storage that throws only means it isn't remembered. */
export function saveMode(storage: () => ModeStorage | null | undefined, mode: BoxMode): void {
  try {
    storage()?.setItem(BOX_MODE_KEY, mode);
  } catch {
    // Not remembered: the box still works, and opens in New job next time.
  }
}

/** Where the window keeps the plan's Hide done choice (one for every project). */
export const HIDE_DONE_KEY = 'work-loop:hide-done';

/** Whether the plan hides its done jobs: only once Hide done was chosen; a storage missing or throwing shows them all. */
export function loadHideDone(storage: () => ModeStorage | null | undefined): boolean {
  try {
    return storage()?.getItem(HIDE_DONE_KEY) === '1';
  } catch {
    return false;
  }
}

/** Remembers Hide done; a storage that throws only means it isn't remembered. */
export function saveHideDone(storage: () => ModeStorage | null | undefined, hidden: boolean): void {
  try {
    storage()?.setItem(HIDE_DONE_KEY, hidden ? '1' : '0');
  } catch {
    // Not remembered: the button still works, and the plan shows everything next time.
  }
}

/** The plan's button: "Hide done" while the done jobs show, "Show done (n)" once hidden, n how many are done. */
export function hideDoneLabel(hidden: boolean, n: number): string {
  return hidden ? `Show done (${n})` : 'Hide done';
}

/** Where the window keeps the order Nick dragged the projects into (a JSON list of names; per laptop, not in a file). */
export const PROJECT_ORDER_KEY = 'work-loop:project-order';

/** The saved project order: a list of names. Nothing stored, malformed, not a list of strings, or a storage missing or throwing gives []. */
export function loadProjectOrder(storage: () => ModeStorage | null | undefined): string[] {
  try {
    const raw = storage()?.getItem(PROJECT_ORDER_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) && parsed.every((n) => typeof n === 'string') ? (parsed as string[]) : [];
  } catch {
    return [];
  }
}

/** Remembers the project order; a storage that throws only means it isn't remembered. */
export function saveProjectOrder(storage: () => ModeStorage | null | undefined, names: string[]): void {
  try {
    storage()?.setItem(PROJECT_ORDER_KEY, JSON.stringify(names));
  } catch {
    // Not remembered: the lines still move, and come back in file order next time.
  }
}

/**
 * The projects in the saved order: saved names first, in saved order (matched without regard to case), then every
 * project not saved in its given order. A saved name with no project is ignored; none is dropped or repeated.
 */
export function orderProjects<T extends { name: string }>(projects: readonly T[], saved: readonly string[]): T[] {
  const used = new Set<T>();
  const out: T[] = [];
  for (const name of saved) {
    const found = projects.find((p) => !used.has(p) && p.name.toLowerCase() === name.toLowerCase());
    if (found) {
      used.add(found);
      out.push(found);
    }
  }
  for (const p of projects) if (!used.has(p)) out.push(p);
  return out;
}

/**
 * Moves `from` to just before `before` (null: to the end). A drop on itself, or a name not in the list, returns the list
 * unchanged.
 */
export function reorderNames(names: readonly string[], from: string, before: string | null): string[] {
  if (from === before || !names.includes(from) || (before !== null && !names.includes(before))) return [...names];
  const rest = names.filter((n) => n !== from);
  const at = before === null ? rest.length : rest.indexOf(before);
  return [...rest.slice(0, at), from, ...rest.slice(at)];
}

/** What the Repo list sends for "New repo…". A repo's path always has a slash, so it can't be this. */
export const NEW_REPO = 'new-repo';

/** New job's Repo list: Named in the request, each repo, Not sure: investigate first (as Up next's card), Triage this ticket, then New repo…. */
export function repoOptions(repos: KnownRepo[]): { value: string; label: string }[] {
  return [
    { value: '', label: 'Named in the request' },
    ...repos.map((r) => ({ value: r.path, label: r.name })),
    { value: INVESTIGATE, label: 'Not sure: investigate first' },
    { value: TRIAGE, label: 'Triage this ticket (ND or NT key)' },
    { value: NEW_REPO, label: 'New repo…' },
  ];
}

/** A brief for a planning job: the file's full path, and an optional note to the planner. */
export interface BriefDraft {
  brief: string;
  note: string;
}

export const EMPTY_BRIEF: BriefDraft = { brief: '', note: '' };

export interface NewProjectDraft extends BriefDraft {
  name: string;
  goal: string;
}

export const EMPTY_PROJECT: NewProjectDraft = { name: '', goal: '', ...EMPTY_BRIEF };

const filled = (s: string): boolean => s.trim() !== '';

/** Plan the first phase is on once Name, Goal and Brief are filled (the note is optional). */
export function newProjectReady(d: NewProjectDraft): boolean {
  return filled(d.name) && filled(d.goal) && filled(d.brief);
}

/** Plan the next phase is on once the brief is filled. */
export function planNextReady(d: BriefDraft): boolean {
  return filled(d.brief);
}

/**
 * Plan the next phase's button: with something unfinished to say first (`lines`), the first click only arms it, and
 * it then reads "Plan another anyway". `go` is whether a click now plans.
 */
export function planNextButton(lines: string[], armed: boolean): { label: string; go: boolean } {
  if (lines.length === 0) return { label: 'Plan the next phase', go: true };
  return armed ? { label: 'Plan another anyway', go: true } : { label: 'Plan the next phase', go: false };
}

/** One row of Open project's list. */
export interface ProjectRow {
  name: string;
  goal: string;
  phase: string;
  keepGoing: string;
}

export function projectRowOf(view: ProjectView): ProjectRow {
  return { name: view.name, goal: view.goal, phase: phaseLine(view), keepGoing: view.keepGoing ? 'keep going on' : 'keep going off' };
}

/** New job's Start job: New repo… through startNewRepo (once its fields check), anything else through start, as always. */
export function sendNewJob(
  api: Pick<WorkLoopApi, 'start' | 'startNewRepo'>,
  job: { text: string; repo: string; spec: NewRepoSpec | null; ticket: string | null | undefined; hard?: boolean },
): Promise<StartResult> {
  const hard = job.hard === true;
  if (job.repo === NEW_REPO) return job.spec ? api.startNewRepo(job.text, job.spec, hard) : Promise.resolve('Fill in the new repo first.');
  return api.start(job.text, job.repo || null, job.ticket, hard);
}

/** New project's Plan the first phase. */
export function sendNewProject(api: Pick<WorkLoopApi, 'createProject'>, d: NewProjectDraft): Promise<string | null> {
  return api.createProject(d.name, d.goal, d.brief, d.note);
}

/** The project screen's Plan the next phase, for that project. */
export function sendPlanNext(api: Pick<WorkLoopApi, 'planNextPhase'>, project: string, d: BriefDraft): Promise<string | null> {
  return api.planNextPhase(project, d.brief, d.note);
}
