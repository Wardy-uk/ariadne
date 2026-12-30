// Projects: a multi-phase build planned as many small jobs. Pure: the runner reads the project files and the jobs,
// this says what each planned job's state is, what is offered, and what keep going may start. Nothing here reads a
// file or the clock.
//
// A planned job's state comes only from the jobs linked to it (`job.project`), so nothing needs keeping in step:
//   no job: offered once every job it depends on has merged (and it isn't skipped), else waiting;
//   its newest job not in Done: running; in Done through PrMerged (`closed` null): merged; closed: ended.

import type { Budget } from './budget.js';
import { decisionLine, partialHeld, partialOf, unmetOf, unverifiedOf } from './delivery.js';
import { type Job, type Stage, isApprovedAnswer } from './job.js';
import { STOP_FOR_SIZE_LINE, hasEscapeHatch, oversizeLine } from './jobshape.js';
import { decidedOf } from './questions.js';
import { maskSecrets } from './secrets.js';
import type { Dismissal } from './upnext.js';

/**
 * One planned job, as the project file gives it. The last four fields came with "Plan a phase" and are optional, so a
 * file written before them loads exactly as it did: absent, a planned job is an ordinary job, with no questions, not
 * done elsewhere.
 */
export interface PlannedJob {
  /** Unique within its project, e.g. "A". */
  id: string;
  request: string;
  /** The repo, named as in repos.json: its `name` or its folder name. */
  repo: string;
  /** Ids of planned jobs in the same project (any phase) that must merge first. */
  dependsOn: string[];
  doneWhen: string;
  /**
   * `add-repo`: not a job but Nick's Add a repo, for a repo not in repos.json yet. It counts as merged once repos.json
   * has the repo; until then the jobs on that repo wait on it. Offered to Nick, never started by the app.
   */
  kind?: 'add-repo';
  /** An add-repo step's clone URL, when the brief gives one: Add a repo opens with it filled in. */
  cloneUrl?: string;
  /** Decisions the brief leaves to Nick, asked on one card when the job is started, before anything runs. */
  questions?: string[];
  /** Done outside the project (by hand, before it was planned), and why the planner says so: counts as merged. */
  done?: string;
  /** Its MoSCoW band. Missing reads as should (`moscowOf`), and a load never writes it back. */
  moscow?: Moscow;
  /**
   * The Jira work item it is (a key, upper case), when it came from Jira or names one: started, it is a ticket job on
   * that key, with the Jira write cards a ticket job proposes. Kept only where given.
   */
  ticket?: string;
  /** `"hard": true`: its job runs build and fix on Opus, high (src/core/models.ts). Kept only where true. */
  hard?: boolean;
  /** `"lean": true|false`: the lean lane for this job (src/core/lean.ts), over its project's setting. Kept where given. */
  lean?: boolean;
  /** The NEURO task it was added from (the phone's add-job): kept only where given, so a file without it reads as it did. */
  neuroTask?: NeuroTask;
}

/** A NEURO task a planned job came from: its id (`neuroTaskOf`'s rule) and its title, cut and scrubbed. */
export interface NeuroTask {
  id: string;
  title: string;
}

/**
 * A project's kept Jira search: its matches not yet a planned job's `ticket` in any project are offered on the project
 * row. It never adds anything by itself.
 */
export interface SavedSearch {
  name: string;
  jql: string;
}

/** The saved search "Feedback for me": open feedback work items (D12) assigned to Nick. */
export const FEEDBACK_SEARCH: SavedSearch = {
  name: 'Feedback for me',
  jql: 'labels = "ariadne-feedback" AND assignee = currentUser() AND statusCategory != Done ORDER BY created DESC',
};

/** A work item key, as a planned job's `ticket` holds it once upper-cased: ND-123. */
export const WORK_ITEM_KEY = /^[A-Z][A-Z0-9]*-\d+$/;

export const isAddRepo = (p: Pick<PlannedJob, 'kind'>): boolean => p.kind === 'add-repo';

/**
 * A planned job's MoSCoW band. The project's working order is phase, then band (Must, Should, Could, Won't), then the
 * job's place in its phase's list. Keep going never starts a Won't; Nick still may, by hand.
 */
export type Moscow = 'must' | 'should' | 'could' | 'wont';
export const MOSCOW_ORDER: readonly Moscow[] = ['must', 'should', 'could', 'wont'];
export const MOSCOW_LABEL: Record<Moscow, string> = { must: 'Must', should: 'Should', could: 'Could', wont: "Won't" };

export const isMoscow = (v: unknown): v is Moscow => typeof v === 'string' && (MOSCOW_ORDER as readonly string[]).includes(v);

/** A planned job's band: should when the file gives none. */
export function moscowOf(p: { moscow?: Moscow | undefined }): Moscow {
  return p.moscow ?? 'should';
}

const rankOf = (p: { moscow?: Moscow | undefined }): number => MOSCOW_ORDER.indexOf(moscowOf(p));

/** The jobs in working order: phase by phase, each phase by band, then by its list's order (a stable sort). */
export function inWorkingOrder<T extends { moscow?: Moscow | undefined }>(phases: { jobs: T[] }[]): T[] {
  return phases.flatMap((p) => [...p.jobs].sort((a, b) => rankOf(a) - rankOf(b)));
}

export interface Phase {
  name: string;
  jobs: PlannedJob[];
}

export interface Project {
  name: string;
  goal: string;
  phases: Phase[];
}

/** A planned job with its repo found in repos.json, or why it can't run. */
export interface ResolvedPlanned extends PlannedJob {
  repoPath: string | null;
  /** An unknown repo, an unknown dependency or a duplicate id: never offered, started or auto-started. */
  problem: string | null;
}

export interface ResolvedProject {
  name: string;
  goal: string;
  /** The file it was read from, for messages. */
  file: string;
  phases: { name: string; jobs: ResolvedPlanned[] }[];
  /** Its kept Jira search, only when the file has one. */
  search?: SavedSearch;
  /** `"bypassHandoff": true` in the file: its jobs never raise the "Too big for ARIADNE?" card. Only where true. */
  bypassHandoff?: boolean;
  /** `"lean": true` in the file: its jobs run the lean lane (src/core/lean.ts) unless a planned job says `"lean": false`. Only where true. */
  lean?: boolean;
  /** `"budget": { ... }` in the file: this project's limits (src/core/budget.ts), over the repo's and Options'. Only where given. */
  budget?: Budget;
}

export type { ProjectLink } from './job.js';

/**
 * - planned: no job, and not offered (skipped, or it has a problem);
 * - offered: no job, every dependency merged, not skipped;
 * - waiting: no job, a dependency hasn't merged;
 * - running: its job is not in Done; merged: its job merged; ended: its job was cancelled or stopped;
 * - partial: its job merged but delivered less than its Done-when asked for and Nick hasn't decided (src/core/delivery.ts):
 *   not done, and what depends on it waits.
 */
export type PlannedState = 'planned' | 'offered' | 'waiting' | 'running' | 'merged' | 'ended' | 'partial';

export interface PhaseProgress {
  name: string;
  planned: number;
  running: number;
  merged: number;
  /** Of `merged`, the planned jobs that are an answer Nick approved, not a merge: the line then says "merged or approved". Missing or 0 with none. */
  approved?: number;
  /** Won'ts neither running nor merged: counted apart from planned, and a phase is finished without them. */
  wont: number;
  /** Merged jobs that delivered only part of their Done-when and wait on Nick's decision: not merged-complete. Missing with none. */
  partial?: number;
}

/** The key a project Skip is saved under in `dismissals`. Can't clash with a ticket key. */
export function skipKey(project: string, plannedId: string): string {
  return `project:${project}/${plannedId}`;
}

/** The project Skips in force at `now`. */
export function skippedKeys(dismissals: Dismissal[], now: Date): Set<string> {
  return new Set(
    dismissals.filter((d) => d.key.startsWith('project:') && d.until !== null && Date.parse(d.until) > now.getTime()).map((d) => d.key),
  );
}

function allPlanned(project: ResolvedProject): ResolvedPlanned[] {
  return project.phases.flatMap((p) => p.jobs);
}

export function findPlanned(project: ResolvedProject, plannedId: string): ResolvedPlanned | null {
  return allPlanned(project).find((j) => j.id === plannedId) ?? null;
}

/** The newest job linked to a planned job, or null. */
export function jobFor(project: string, plannedId: string, jobs: Job[]): Job | null {
  const mine = jobs.filter((j) => j.project?.project === project && j.project.plannedId === plannedId);
  return mine.sort((a, b) => a.createdAt.localeCompare(b.createdAt)).pop() ?? null;
}

function jobState(job: Job): 'running' | 'merged' | 'ended' {
  if (job.stage !== 'done') return 'running';
  // An Answer or a Hand off is in Done with `closed` null too, but nothing merged: it ended, so the planned job isn't done.
  // An answer Nick approved (he answered every question its finding asked) is what a design item is for: it counts as done,
  // as a merge does. An ordinary answer, or one he left with Not now, still ends.
  return job.closed === null && ((job.outcome ?? null) === null || isApprovedAnswer(job)) ? 'merged' : 'ended';
}

/** The project's add-repo step for a repo name (case ignored), or null. */
export function addRepoStepFor(project: ResolvedProject, repo: string): ResolvedPlanned | null {
  return allPlanned(project).find((p) => isAddRepo(p) && p.repo.toLowerCase() === repo.toLowerCase()) ?? null;
}

/**
 * What a planned job waits on: its own dependencies, and for a job whose repo isn't in repos.json yet, the add-repo
 * step for that repo, so it waits rather than being a problem.
 */
export function dependenciesOf(project: ResolvedProject, planned: ResolvedPlanned): string[] {
  const deps = [...planned.dependsOn];
  if (!isAddRepo(planned) && planned.repoPath === null) {
    const step = addRepoStepFor(project, planned.repo);
    if (step && step.id !== planned.id && !deps.includes(step.id)) deps.push(step.id);
  }
  return deps;
}

/** Merged, for the jobs that depend on it: its job merged, it was done outside the project, or its repo is added. */
function isMerged(project: ResolvedProject, id: string, jobs: Job[]): boolean {
  const planned = findPlanned(project, id);
  if (planned?.done !== undefined) return true;
  if (planned && isAddRepo(planned)) return planned.repoPath !== null;
  const job = jobFor(project.name, id, jobs);
  // A Partial job hasn't delivered what it was asked for: its dependants wait until Nick adds a follow-up or accepts the gap.
  return job !== null && jobState(job) === 'merged' && !partialHeld(job);
}

/** The dependencies that haven't merged yet. */
export function unmergedDeps(project: ResolvedProject, planned: ResolvedPlanned, jobs: Job[]): string[] {
  return dependenciesOf(project, planned).filter((dep) => !isMerged(project, dep, jobs));
}

export function plannedState(project: ResolvedProject, planned: ResolvedPlanned, jobs: Job[], skipped: Set<string>): PlannedState {
  // Done outside the project, or a repo already added: merged, never offered.
  if (planned.done !== undefined || (isAddRepo(planned) && planned.repoPath !== null)) return 'merged';
  const job = jobFor(project.name, planned.id, jobs);
  if (job !== null) return jobState(job) === 'merged' && partialHeld(job) ? 'partial' : jobState(job);
  if (planned.problem !== null) return 'planned';
  if (unmergedDeps(project, planned, jobs).length > 0) return 'waiting';
  return skipped.has(skipKey(project.name, planned.id)) ? 'planned' : 'offered';
}

/**
 * Per phase: running and merged as they are; a Won't that is neither counts as won't; everything else (offered,
 * waiting, skipped, ended) counts as planned.
 */
export function progressOf(project: ResolvedProject, jobs: Job[]): PhaseProgress[] {
  return project.phases.map((phase) => {
    const states = phase.jobs.map((j) => ({ state: plannedState(project, j, jobs, new Set()), wont: moscowOf(j) === 'wont' }));
    const running = states.filter((s) => s.state === 'running').length;
    const merged = states.filter((s) => s.state === 'merged').length;
    const partial = states.filter((s) => s.state === 'partial').length;
    const wont = states.filter((s) => s.wont && s.state !== 'running' && s.state !== 'merged' && s.state !== 'partial').length;
    const approved = phase.jobs.filter((j) => approvedJob(project, j, jobs)).length;
    return { name: phase.name, planned: states.length - running - merged - wont - partial, running, merged, wont, ...(approved > 0 ? { approved } : {}), ...(partial > 0 ? { partial } : {}) };
  });
}

/** The planned job's newest job is an answer Nick approved (and so counts as merged): never one done outside the project. */
function approvedJob(project: ResolvedProject, planned: ResolvedPlanned, jobs: Job[]): boolean {
  if (planned.done !== undefined || isAddRepo(planned)) return false;
  const job = jobFor(project.name, planned.id, jobs);
  return job !== null && job.stage === 'done' && job.closed === null && isApprovedAnswer(job);
}

/**
 * The planned jobs keep going and the main screen offer now, in working order: phase, then band, then list position.
 * A Won't is never among them; it is still `offered` by its state, so Nick can start it by hand.
 */
export function offersOf(project: ResolvedProject, jobs: Job[], skipped: Set<string>): ResolvedPlanned[] {
  return inWorkingOrder(project.phases).filter((j) => moscowOf(j) !== 'wont' && plannedState(project, j, jobs, skipped) === 'offered');
}

/**
 * Null if Nick may start the planned job now, or why not. `anyway` is Start anyway: it starts a job whose
 * dependencies haven't merged. An ended job may be started again; a skipped one may be started by hand.
 */
export function canStart(
  project: ResolvedProject,
  plannedId: string,
  jobs: Job[],
  anyway: boolean,
  inFlight: InFlight[] = [],
): string | null {
  const refusal = startRefusal(project, plannedId, jobs);
  if (refusal !== null) return refusal;
  const planned = findPlanned(project, plannedId);
  if (!planned || planned.repoPath === null) return `${project.name} has no planned job ${plannedId}`;
  // Start anyway overrides a dependency wait, never a busy repo: one job at a time on a repo, as keep going keeps it.
  const busy = busyRepoJob(jobs, planned.repoPath, inFlight);
  if (busy !== null) {
    return `${plannedId} can't start: ${planned.repo} already has a job on it (${busy}): start it once that job is done`;
  }
  const waits = unmergedDeps(project, planned, jobs);
  if (waits.length > 0 && !anyway) {
    return `${plannedId} waits on ${waits.join(', ')} to merge first: choose Start anyway to start it before then`;
  }
  return null;
}

/**
 * The true refusals of a Start, which no waiting can cure: no such planned job, done outside the project, an Add a repo
 * step, a repo not added or unknown, a problem, already running, already merged. A busy repo and an unmerged dependency
 * are not here: Start on a busy repo is queued (`Projects.startRequest`), and the dependency check follows.
 */
export function startRefusal(project: ResolvedProject, plannedId: string, jobs: Job[]): string | null {
  const planned = findPlanned(project, plannedId);
  if (!planned) return `${project.name} has no planned job ${plannedId}`;
  if (planned.done !== undefined) return `${plannedId} was done outside the project: ${planned.done}`;
  if (isAddRepo(planned)) {
    return planned.repoPath !== null ? `${planned.repo} is already added` : `${plannedId} is Add a repo: add ${planned.repo} with Add a repo, then its jobs are offered`;
  }
  if (planned.problem === null && planned.repoPath === null && addRepoStepFor(project, planned.repo)) {
    return `${plannedId} can't start until ${planned.repo} is added: use the Add a repo step`;
  }
  if (planned.problem !== null || planned.repoPath === null) return `${plannedId} can't start: ${planned.problem ?? 'its repo is unknown'}`;
  const job = jobFor(project.name, plannedId, jobs);
  if (job !== null && jobState(job) === 'running') return `${plannedId} is already running as ${job.id}`;
  if (job !== null && jobState(job) === 'merged') return `${plannedId} has already merged (${job.id})`;
  return null;
}

/** A job's request: the planned request, a blank line, then its done-when. The card shows up to the blank line. */
export function plannedRequest(planned: Pick<PlannedJob, 'request' | 'doneWhen'>): string {
  const request = planned.request.trim();
  // A request that allows stopping for size is told what to end with, so the remainder is never a silent gap.
  const stop = hasEscapeHatch(request) ? `\n\n${STOP_FOR_SIZE_LINE}` : '';
  return `${request}${stop}\n\nDone when: ${planned.doneWhen.trim()}`;
}

/** The one card a planned job's questions make when it is started: all of them, numbered. Null with none. */
export function plannedQuestion(planned: Pick<PlannedJob, 'id' | 'questions'>): string | null {
  const questions = (planned.questions ?? []).map((q) => q.trim()).filter(Boolean);
  if (questions.length === 0) return null;
  const lines = questions.length === 1 ? questions : questions.map((q, i) => `${i + 1}. ${q}`);
  return [`Before ${planned.id} starts, the plan leaves this to you:`, ...lines, 'Your answer goes into its request.'].join('\n');
}

/** A repo path for comparing: slashes one way, no trailing slash, case ignored. */
export function repoKeyOf(path: string): string {
  return path.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
}

/** A start keep going has begun and not yet seen saved. */
export interface InFlight {
  project: string;
  plannedId: string;
  repoPath: string;
}

/** A job holds its repo until it is in Done. */
function holdsRepo(job: Job): boolean {
  return job.stage !== 'done' && job.repoPath !== '';
}

/**
 * The job (or in-flight start, as `<project>/<id>`) that holds a repo, or null when it is free. A repo is busy while any
 * job on it is not in Done, whoever started it, or while a start on it is in flight. The one rule behind keep going's
 * `toAutoStart` and `canStart`.
 */
export function busyRepoJob(jobs: Job[], repoPath: string, inFlight: InFlight[] = []): string | null {
  const key = repoKeyOf(repoPath);
  const job = jobs.find((j) => holdsRepo(j) && repoKeyOf(j.repoPath) === key);
  if (job) return job.id;
  const flying = inFlight.find((f) => repoKeyOf(f.repoPath) === key);
  return flying ? `${flying.project}/${flying.plannedId}, starting` : null;
}

/**
 * What keep going starts now: the offered jobs of projects with keep going on, in working order (oldest phase first,
 * then Must, Should, Could, then list position; never a Won't), at most one per repo. A repo is busy while any job on it is not in Done, whoever started it, or while a start on it is in flight.
 * By band, strictly, per project: a Should or a Could is not started while a higher band has a job waiting in the same
 * phase or an earlier one (a later phase's Must never holds back an earlier phase's job, the phase order stands).
 * Waiting is an offered job keep going could start but did not (its repo is busy, or another job took it). An Add a repo
 * step, a job whose start failed, one in flight, a skipped one and one that waits on an unmerged dependency are not
 * waiting (a Must needing a Should must not hold that Should back). A job with no band counts as a Should.
 * `failed` holds planned jobs whose start failed since the app started: they wait for Nick.
 * `goalRank` (src/core/goals.ts), when given, puts the offered jobs of every project in goal order first (a stable
 * sort: within one goal rank the order above stands), so the better-ranked goal's job takes a contested repo.
 */
export function toAutoStart(
  projects: ResolvedProject[],
  jobs: Job[],
  skipped: Set<string>,
  keepGoing: (project: string) => boolean,
  inFlight: InFlight[],
  failed: Set<string> = new Set(),
  goalRank?: (project: string, plannedId: string) => number,
): { project: ResolvedProject; planned: ResolvedPlanned }[] {
  const busyAtStart = [...jobs.filter(holdsRepo).map((j) => repoKeyOf(j.repoPath)), ...inFlight.map((f) => repoKeyOf(f.repoPath))];
  const flying = new Set(inFlight.map((f) => skipKey(f.project, f.plannedId)));
  let offered = projects.filter((p) => keepGoing(p.name)).flatMap((project) => offersOf(project, jobs, skipped).map((planned) => ({ project, planned })));
  if (goalRank) {
    const ranked = offered.map((o) => ({ o, rank: goalRank(o.project.name, o.planned.id) }));
    offered = ranked.sort((a, b) => a.rank - b.rank).map((r) => r.o);
  }
  type Offer = { project: ResolvedProject; planned: ResolvedPlanned };
  /** The jobs keep going takes from `list`, one per free repo, in its order. */
  const select = (list: Offer[]): Offer[] => {
    const busy = new Set(busyAtStart);
    const picks: Offer[] = [];
    for (const { project, planned } of list) {
      const key = skipKey(project.name, planned.id);
      // Adding a repo (cloning, the trust tab) is Nick's: keep going never does it.
      // A job planned from NEURO (the phone's add-job) is Nick's to start on the laptop: keep going never starts it.
      if (isAddRepo(planned) || planned.neuroTask !== undefined || planned.repoPath === null || flying.has(key) || failed.has(key)) continue;
      const repo = repoKeyOf(planned.repoPath);
      if (busy.has(repo)) continue;
      busy.add(repo);
      picks.push({ project, planned });
    }
    return picks;
  };
  const BANDS = ['must', 'should', 'could'];
  const bandOf = (o: Offer): number => BANDS.indexOf(moscowOf(o.planned));
  const phaseOf = (o: Offer): number => o.project.phases.findIndex((ph) => ph.jobs.some((j) => j.id === o.planned.id));
  const couldStart = (o: Offer): boolean => {
    const key = skipKey(o.project.name, o.planned.id);
    return !isAddRepo(o.planned) && o.planned.neuroTask === undefined && o.planned.repoPath !== null && !flying.has(key) && !failed.has(key);
  };
  let candidates = offered;
  for (;;) {
    const picks = select(candidates);
    const taken = new Set(picks.map((o) => o.planned));
    const waiting = offered.filter((o) => couldStart(o) && !taken.has(o.planned));
    const held = new Set(picks.filter((o) => waiting.some((w) => w.project === o.project && bandOf(w) < bandOf(o) && phaseOf(w) <= phaseOf(o))).map((o) => o.planned));
    if (held.size === 0) return picks;
    // A held job takes no repo: the job that lost its repo to it gets another go.
    candidates = candidates.filter((o) => !held.has(o.planned));
  }
}

/**
 * A queued start: Nick pressed Start on a planned job whose repo was busy. It is a stored request, never a job: it holds
 * no repo, runs nothing and costs nothing, so one-job-per-repo (`busyRepoJob`) is untouched. `anyway` is whether it was
 * Start anyway (a dependency wait is overridden when it runs), `at` when Nick first pressed Start, `wont` whether the
 * planned job was a Won't then (a Won't is Nick's to start by hand, so only a later change to Won't drops it), and
 * `position` its place in the queue's order.
 */
export interface QueuedStart {
  project: string;
  plannedId: string;
  anyway: boolean;
  at: string;
  wont: boolean;
  position: number;
}

/** A queued start as the window and `ctl queue` show it, in the order the queue runs. */
export interface QueueEntryView {
  project: string;
  plannedId: string;
  /** The planned job's short title. */
  title: string;
  repo: string;
  /** The job (or in-flight start) holding the repo, or null once the repo is free. */
  behind: string | null;
  anyway: boolean;
  /** The dependencies not merged yet (they hold it unless `anyway`). */
  waitsOn: string[];
  at: string;
  /** Its place in the whole queue, from 1. */
  place: number;
  /** The row's words, `queuedLine`. */
  line: string;
}

/** The key a queued start goes by, as `skipKey` makes it. */
export const queueKey = (e: { project: string; plannedId: string }): string => skipKey(e.project, e.plannedId);

/**
 * Why a queued start can no longer run, or null. It is dropped, with this as its note, never started silently: the
 * planned job was removed, is now a Won't (it wasn't when queued), was done outside the project, became an Add a repo
 * step, has a problem, has no repo added, or was started some other way (running or merged).
 */
export function queueDropWhy(project: ResolvedProject | null, entry: QueuedStart, jobs: Job[]): string | null {
  const id = entry.plannedId;
  if (project === null) return `${id}'s project ${entry.project} is gone`;
  const planned = findPlanned(project, id);
  if (!planned) return `${id} was removed from ${project.name}`;
  if (planned.done !== undefined) return `${id} was done outside the project: ${planned.done}`;
  if (isAddRepo(planned)) return `${id} is now an Add a repo step`;
  if (moscowOf(planned) === 'wont' && !entry.wont) return `${id} was made Won't`;
  if (planned.problem !== null) return `${id} has a problem: ${planned.problem}`;
  if (planned.repoPath === null) return `${planned.repo} is not added`;
  const job = jobFor(project.name, id, jobs);
  if (job !== null && jobState(job) === 'running') return `${id} is already running as ${job.id}`;
  if (job !== null && jobState(job) === 'merged') return `${id} has already merged (${job.id})`;
  return null;
}

/**
 * Where a new queued start goes by default: before the first queued entry of the same project that comes later in
 * the project's working order (phase, then Must, Should, Could, then list position), else at the end. `queue` is in
 * run order. Nick's own moves override it.
 */
export function queueInsertIndex(queue: Pick<QueuedStart, 'project' | 'plannedId'>[], project: ResolvedProject, plannedId: string): number {
  const order = inWorkingOrder(project.phases).map((j) => j.id);
  const mine = order.indexOf(plannedId);
  const at = queue.findIndex((e) => e.project === project.name && order.indexOf(e.plannedId) > mine);
  return at === -1 ? queue.length : at;
}

/**
 * What the queue does this pass. It walks `queue` in order (the order Nick sees). An entry that `queueDropWhy` rejects
 * is dropped. Otherwise it waits while its repo is held by a job not in Done, by a start in flight, by a pick keep going
 * made this pass (`taken`, repo keys) or by an earlier queued entry starting now: a queued start never overtakes
 * another start. It also waits, without holding the repo for those behind it, on an unmerged dependency unless it was
 * queued with Start anyway. Everything else starts. Pure: it starts nothing itself, and never reads keep going's switch.
 */
export function queuedToStart(
  queue: QueuedStart[],
  projects: ResolvedProject[],
  jobs: Job[],
  inFlight: InFlight[],
  taken: Set<string> = new Set(),
): { start: QueuedStart[]; drop: { entry: QueuedStart; why: string }[] } {
  const busy = new Set([...jobs.filter(holdsRepo).map((j) => repoKeyOf(j.repoPath)), ...inFlight.map((f) => repoKeyOf(f.repoPath)), ...taken]);
  const start: QueuedStart[] = [];
  const drop: { entry: QueuedStart; why: string }[] = [];
  for (const entry of queue) {
    const project = projects.find((p) => p.name === entry.project) ?? null;
    const why = queueDropWhy(project, entry, jobs);
    if (why !== null) {
      drop.push({ entry, why });
      continue;
    }
    const planned = project ? findPlanned(project, entry.plannedId) : null;
    if (!project || !planned || planned.repoPath === null) continue;
    const repo = repoKeyOf(planned.repoPath);
    if (busy.has(repo)) continue;
    if (!entry.anyway && unmergedDeps(project, planned, jobs).length > 0) continue;
    busy.add(repo);
    start.push(entry);
  }
  return { start, drop };
}

/**
 * The row's words for a queued start. A busy repo: "Waiting for ariadne (behind job-abc123)", plus " · Start anyway" when
 * it was. A free repo but an unmerged dependency (not Start anyway): what it waits on. Otherwise it starts in a moment.
 */
export function queuedLine(v: { repo: string; behind: string | null; anyway: boolean; waitsOn: string[] }): string {
  if (v.behind !== null) return `Waiting for ${v.repo} (behind ${v.behind})${v.anyway ? ' · Start anyway' : ''}`;
  if (!v.anyway && v.waitsOn.length > 0) return `Queued: starts once ${v.waitsOn.join(', ')} merge${v.waitsOn.length === 1 ? 's' : ''} (or choose Start anyway)`;
  return 'Queued: starting…';
}

/**
 * A queued start's view, or null if its planned job isn't there to show. `place` is from 1; `title` is the planned job's
 * short title (`plannedTitle`, src/core/title.ts, which imports this file, so the caller makes it).
 */
export function queueEntryView(
  project: ResolvedProject | null,
  entry: QueuedStart,
  jobs: Job[],
  inFlight: InFlight[],
  place: number,
  title: (planned: ResolvedPlanned) => string,
): QueueEntryView | null {
  const planned = project ? findPlanned(project, entry.plannedId) : null;
  if (!project || !planned) return null;
  const behind = planned.repoPath === null ? null : busyRepoJob(jobs, planned.repoPath, inFlight);
  const waitsOn = unmergedDeps(project, planned, jobs);
  const words = { repo: planned.repo, behind, anyway: entry.anyway, waitsOn };
  return { project: project.name, plannedId: entry.plannedId, title: title(planned), ...words, at: entry.at, place, line: queuedLine(words) };
}

/** A queued planned job in a project's view: its place, what holds it, and whether it was Start anyway. */
export interface QueuedMark {
  behind: string | null;
  anyway: boolean;
  /** Its place in the whole queue, from 1. */
  place: number;
  /** `queuedLine`. */
  line: string;
}

/** What `viewOf` is given besides the jobs: the queue in run order, the notes of dropped entries, and starts in flight. */
export interface ViewExtras {
  queue?: QueuedStart[];
  /** A dropped queued start's note, by skipKey: "D44 was made Won't". */
  notes?: Map<string, string>;
  inFlight?: InFlight[];
}

/** A planned job as the window and `ctl project` show it. */
export interface PlannedView {
  id: string;
  request: string;
  repo: string;
  doneWhen: string;
  dependsOn: string[];
  /** A job, or an Add a repo step. */
  kind: 'job' | 'add-repo';
  /** An add-repo step's clone URL, or null. */
  cloneUrl: string | null;
  /** What it asks Nick when it is started. */
  questions: string[];
  /** Why it counts as done outside the project, or null. */
  done: string | null;
  state: PlannedState;
  /** The dependencies not merged yet. */
  waitsOn: string[];
  /** Hidden by Skip (for 24 hours). */
  skipped: boolean;
  problem: string | null;
  /** Why keep going's last start of it failed, if it did. */
  error: string | null;
  /** Its newest job, if any. */
  jobId: string | null;
  jobStage: Stage | null;
  /** Why its job ended, when it did. Null for a job that is done as an approved answer: it didn't end, it was approved. */
  endedReason: string | null;
  /** Only when its job is an answer Nick approved: the row says "approved", and counts as done like a merge. */
  approved?: true;
  /** Only when its job's finding asked Nick questions: what he has decided so far, in order (the project row shows it). */
  decided?: { question: string; answer: string; taken: boolean }[];
  /**
   * Only when its job's Done-when report says it delivered less than it was asked for: the items not met, the claims that didn't
   * check out, and Nick's decision (null until he adds a follow-up or accepts the gap). A fully met job's view has none of it.
   */
  partial?: { unmet: string[]; unverified: string[]; decision: string | null };
  /** Only when it waits on a Partial job: those dependencies, so the row says what it is waiting for. */
  waitsOnPartial?: string[];
  /** Only when its job went to review over the size rule: one line saying so (carried on past the limit). */
  oversize?: string;
  /** Its band; should when the file gives none. */
  moscow: Moscow;
  /** Whether it may be dragged or re-rated: not running, merged or done elsewhere (`unmovable`). */
  movable: boolean;
  /** Its Jira work item, only when it has one: a file without tickets gives the view it always did. */
  ticket?: string;
  /** Which part of its ticket it is, only when the project has two or more planned jobs with that ticket. */
  part?: PartOf;
  /** Only while Nick's Start is queued behind a busy repo (or a dependency): a view without a queue is as it always was. */
  queued?: QueuedMark;
  /** Only after a queued start was dropped: why ("D44 was made Won't"), kept until Nick starts or queues it again. */
  queueNote?: string;
}

export interface ProjectView {
  name: string;
  goal: string;
  file: string;
  keepGoing: boolean;
  phases: { name: string; progress: PhaseProgress; jobs: PlannedView[] }[];
  /** Its kept Jira search, only when the file has one. */
  search?: SavedSearch;
  /** Its own budget limits, only when the file has them: the project screen shows them (the file is where they are edited). */
  budget?: Budget;
}

export function viewOf(
  project: ResolvedProject,
  jobs: Job[],
  skipped: Set<string>,
  keepGoing: boolean,
  errors: Map<string, string> = new Map(),
  extras: ViewExtras = {},
): ProjectView {
  const progress = progressOf(project, jobs);
  const queue = extras.queue ?? [];
  const partOf = (planned: ResolvedPlanned): PartOf | null => {
    if (planned.ticket === undefined) return null;
    const ids = ticketPartIds(project, planned.ticket);
    return ids.length >= 2 ? { n: ids.indexOf(planned.id) + 1, of: ids.length } : null;
  };
  return {
    name: project.name,
    goal: project.goal,
    file: project.file,
    keepGoing,
    ...(project.search ? { search: project.search } : {}),
    ...(project.budget ? { budget: project.budget } : {}),
    phases: project.phases.map((phase, i) => ({
      name: phase.name,
      progress: progress[i] ?? { name: phase.name, planned: 0, running: 0, merged: 0, wont: 0 },
      jobs: phase.jobs.map((planned): PlannedView => {
        const job = jobFor(project.name, planned.id, jobs);
        const key = skipKey(project.name, planned.id);
        const part = partOf(planned);
        const at = queue.findIndex((e) => e.project === project.name && e.plannedId === planned.id);
        const waitsOn = unmergedDeps(project, planned, jobs);
        const queuedMark = (): QueuedMark => {
          const entry = queue[at]!;
          const behind = planned.repoPath === null ? null : busyRepoJob(jobs, planned.repoPath, extras.inFlight ?? []);
          const words = { repo: planned.repo, behind, anyway: entry.anyway, waitsOn };
          return { behind, anyway: entry.anyway, place: at + 1, line: queuedLine(words) };
        };
        const note = extras.notes?.get(key);
        const decisions = job ? decidedOf(job.questions ?? []) : [];
        const partial = job ? partialOf(job) : null;
        const onPartial = waitsOn.filter((dep) => {
          const depJob = jobFor(project.name, dep, jobs);
          return depJob !== null && partialHeld(depJob);
        });
        return {
          id: planned.id,
          request: planned.request,
          repo: planned.repo,
          doneWhen: planned.doneWhen,
          dependsOn: planned.dependsOn,
          kind: isAddRepo(planned) ? 'add-repo' : 'job',
          cloneUrl: planned.cloneUrl ?? null,
          questions: planned.questions ?? [],
          done: planned.done ?? null,
          state: plannedState(project, planned, jobs, skipped),
          waitsOn,
          skipped: skipped.has(key),
          problem: planned.problem,
          error: errors.get(key) ?? null,
          jobId: job?.id ?? null,
          jobStage: job?.stage ?? null,
          endedReason: job?.closed?.reason ?? (job?.outcome && !isApprovedAnswer(job) ? endedLine(job, job.outcome) : null),
          ...(approvedJob(project, planned, jobs) ? { approved: true as const } : {}),
          ...(decisions.length > 0 ? { decided: decisions } : {}),
          ...(partial !== null ? { partial: { unmet: unmetOf(partial), unverified: unverifiedOf(partial), decision: partial.decision ? decisionLine(partial.decision) : null } } : {}),
          ...(onPartial.length > 0 ? { waitsOnPartial: onPartial } : {}),
          ...(job && oversizeLine(job) !== null ? { oversize: oversizeLine(job) as string } : {}),
          moscow: moscowOf(planned),
          movable: unmovable(project, planned, jobs) === null,
          ...(planned.ticket !== undefined ? { ticket: planned.ticket } : {}),
          ...(part !== null ? { part } : {}),
          ...(at !== -1 ? { queued: queuedMark() } : {}),
          ...(note !== undefined ? { queueNote: note } : {}),
        };
      }),
    })),
  };
}

/** An ended answer or hand off in a line: "answered: <summary>", with how many of its questions are still open. */
function endedLine(job: Job, outcome: NonNullable<Job['outcome']>): string {
  if (outcome.kind === 'handoff') return `handed off: ${outcome.summary}`;
  if (outcome.kind === 'verdict') return `triaged: ${outcome.summary}`;
  const open = (job.questions ?? []).filter((q) => q.answer === null).length;
  return `answered: ${outcome.summary}${open > 0 ? ` (${open} ${open === 1 ? 'question is' : 'questions are'} still open: Ask me these on its job screen)` : ''}`;
}

/**
 * "0 planned · 1 running · 1 merged", then " · 2 won't" when the phase has Won'ts not started. A phase with an approved
 * answer among its done jobs says "merged or approved" (an approved design item is done, though nothing merged).
 */
export function progressLine(p: PhaseProgress): string {
  return `${p.planned} planned · ${p.running} running · ${p.merged} ${doneWord(p.approved)}${p.wont > 0 ? ` · ${p.wont} won't` : ''}${(p.partial ?? 0) > 0 ? ` · ${p.partial} partial` : ''}`;
}

const doneWord = (approved: number | undefined): string => ((approved ?? 0) > 0 ? 'merged or approved' : 'merged');

/** How many of a project's planned jobs are done: merged, done outside the project, or an Add a repo step whose repo is added. */
export function doneCount(view: ProjectView): number {
  return view.phases.reduce((n, phase) => n + phase.jobs.filter((j) => j.state === 'merged').length, 0);
}

/**
 * The plan with its done jobs left out, for Hide done: each phase keeps its name and its `progress` as they were (the
 * progress line still counts the hidden ones), only its `jobs` lose the merged rows. An ended job (closed without
 * merging) isn't done: it offers Start again, so it stays.
 */
export function hideDone(view: ProjectView): ProjectView {
  return { ...view, phases: view.phases.map((phase) => ({ ...phase, jobs: phase.jobs.filter((j) => j.state !== 'merged') })) };
}

/** The phase a project is on: numbered from 1, with its merged count of its planned jobs and its Won'ts not started. */
export interface CurrentPhase {
  number: number;
  name: string;
  merged: number;
  /** Of `merged`, how many are approved answers (see `PhaseProgress.approved`); missing with none. */
  approved?: number;
  total: number;
  wont: number;
}

/** "4 of 9 merged", or "8 of 10 merged, 2 won't"; "4 of 9 merged or approved" once an approved answer is among them. */
export function mergedOf(phase: Pick<CurrentPhase, 'merged' | 'total' | 'wont' | 'approved'>): string {
  return `${phase.merged} of ${phase.total} ${doneWord(phase.approved)}${phase.wont > 0 ? `, ${phase.wont} won't` : ''}`;
}

/** Whether a phase is finished: everything but its Won'ts not started has merged. */
const finished = (phase: CurrentPhase): boolean => phase.merged + phase.wont >= phase.total;

/** What the phase helpers read of a project's view: each phase's name and progress. */
export interface PhasesOf {
  phases: { name: string; progress: PhaseProgress }[];
}

/**
 * The first phase with a planned job not merged (Won'ts not started set aside, or a phase with one would stay current
 * for ever), or the last phase once all are merged; null with no phases.
 */
export function currentPhase(view: PhasesOf): CurrentPhase | null {
  const at = (i: number): CurrentPhase | null => {
    const phase = view.phases[i];
    if (!phase) return null;
    const p = phase.progress;
    const approved = p.approved ?? 0;
    return {
      number: i + 1,
      name: phase.name,
      merged: p.merged,
      ...(approved > 0 ? { approved } : {}),
      total: p.planned + p.running + p.merged + p.wont + (p.partial ?? 0),
      wont: p.wont,
    };
  };
  for (let i = 0; i < view.phases.length; i++) {
    const phase = at(i);
    if (phase && !finished(phase)) return phase;
  }
  return at(view.phases.length - 1);
}

export const NO_PHASE_YET = 'No phase planned yet';

/** What New project says for a name a project already has. */
export function takenName(name: string): string {
  return `There's already a project called ${name}: open it from Open project.`;
}

/** The project already called `name` (case ignored, trimmed), as it is named, or null. */
export function projectNamed(name: string, names: string[]): string | null {
  const want = name.trim().toLowerCase();
  if (!want) return null;
  return names.find((n) => n.trim().toLowerCase() === want) ?? null;
}

/** Open project's line for a project: "Phase 2 · 4 of 9 merged" (", 2 won't" when it has any), or "No phase planned yet". */
export function phaseLine(view: PhasesOf): string {
  const phase = currentPhase(view);
  return phase ? `Phase ${phase.number} · ${mergedOf(phase)}` : NO_PHASE_YET;
}

/**
 * What the project screen says before planning another phase: the current phase's jobs not merged yet, and each
 * planning job for this project (case ignored) not in Done. Empty: plan on the first click.
 */
export function beforePlanning(view: PhasesOf & { name: string }, jobs: Job[], titleOf: (job: Job) => string): string[] {
  const lines: string[] = [];
  const phase = currentPhase(view);
  if (phase && !finished(phase)) {
    const left = phase.total - phase.merged - phase.wont;
    lines.push(`Phase ${phase.number} (${phase.name}) has ${left} ${left === 1 ? 'job' : 'jobs'} not merged yet.`);
  }
  const name = view.name.trim().toLowerCase();
  for (const job of jobs) {
    if (job.kind !== 'plan-phase' || job.stage === 'done') continue;
    if (job.planning?.project.trim().toLowerCase() !== name) continue;
    lines.push(`A planning job for this project is still open: ${titleOf(job)}.`);
  }
  return lines;
}

// Moving planned jobs: a drag, Up or Down, or a new rating from the tag. All three go through `moveOf`, so they share
// one set of rules. A move changes only the job's place in the lists and its band: never `dependsOn`, never a start.

/** Where a moved job goes: a phase (by name), a band, and the job of that band it goes before, or null for the band's end. */
export interface MoveTarget {
  phase: string;
  moscow: Moscow;
  before: string | null;
}

/** What the window sends: a drop, one step of Up or Down, or a new rating from the tag. */
export type ProjectMove = { to: MoveTarget } | { step: 'up' | 'down' } | { rate: Moscow };

/** A place in the project file: the phase's index and the job's index in that phase's list. */
export interface Place {
  phase: number;
  index: number;
}

export interface Moved {
  /** The phases after the move: the job taken out, put at `to`, with its band set. Nothing else changes. */
  phases: { name: string; jobs: ResolvedPlanned[] }[];
  /** Where the job was. */
  from: Place;
  /** Where it goes, as an index into the target phase's list once the job is taken out of its old place. */
  to: Place;
  moscow: Moscow;
}

/** A move done (`ok`), refused with why (shown on the row), or a question to ask first (Yes sends it `confirmed`). */
export type MoveOutcome = { ok: Moved } | { refused: string } | { ask: string };

/** Why a planned job can't be moved or re-rated (running, merged, done elsewhere or a repo already added), or null. */
export function unmovable(project: ResolvedProject, planned: ResolvedPlanned, jobs: Job[]): string | null {
  if (planned.done !== undefined) return `${planned.id} was done outside the project`;
  const state = plannedState(project, planned, jobs, new Set());
  if (state === 'running') return `${planned.id} is running`;
  if (state === 'merged') return isAddRepo(planned) ? `${planned.repo} is already added` : `${planned.id} has merged`;
  if (state === 'partial') return `${planned.id} has merged, as Partial`;
  return null;
}

/**
 * `needer` needs `needed` first, and sits before it in this working order. Won'ts are set aside (never broken), except
 * the one named `counted`.
 */
function breaks(order: ResolvedPlanned[], needer: string, needed: string, counted: string | null = null): boolean {
  const a = order.findIndex((j) => j.id === needer);
  const b = order.findIndex((j) => j.id === needed);
  if (a === -1 || b === -1) return false;
  const apart = (j: ResolvedPlanned | undefined): boolean => j !== undefined && j.id !== counted && moscowOf(j) === 'wont';
  if (apart(order[a]) || apart(order[b])) return false;
  return a < b;
}

/**
 * The move of `plannedId` to `target`, or why not, or what to ask first. Refused: an unknown job, phase or place, a job
 * that can't move (`unmovable`), or a place that newly puts it before a job it depends on ("D9 needs D2 first") or after
 * one that depends on it ("D11 needs D10 first"), by the working order. A dependency already merged doesn't count, and
 * nor does an order already broken before the move. Won'ts sit apart from the order rule: making a job Won't while a
 * Must or Should depends on it asks first, naming them, and goes ahead only `confirmed`.
 */
export function moveOf(project: ResolvedProject, jobs: Job[], plannedId: string, target: MoveTarget, confirmed: boolean): MoveOutcome {
  const fromPhase = project.phases.findIndex((p) => p.jobs.some((j) => j.id === plannedId));
  const fromList = project.phases[fromPhase]?.jobs ?? [];
  const fromIndex = fromList.findIndex((j) => j.id === plannedId);
  const planned = fromList[fromIndex];
  if (!planned) return { refused: `${project.name} has no planned job ${plannedId}` };
  const why = unmovable(project, planned, jobs);
  if (why !== null) return { refused: why };
  if (!isMoscow(target.moscow)) return { refused: `${String(target.moscow)} isn't a rating: must, should, could or wont` };
  const toPhase = project.phases.findIndex((p) => p.name === target.phase);
  if (toPhase === -1) return { refused: `${project.name} has no phase called ${target.phase}` };
  if (target.before === plannedId) return { refused: `${plannedId} can't go before itself` };

  const phases = project.phases.map((p) => ({ name: p.name, jobs: p.jobs.filter((j) => j.id !== plannedId) }));
  const list = phases[toPhase]?.jobs ?? [];
  let index: number;
  if (target.before !== null) {
    index = list.findIndex((j) => j.id === target.before);
    const at = list[index];
    if (!at || moscowOf(at) !== target.moscow) {
      return { refused: `${target.before} isn't a ${MOSCOW_LABEL[target.moscow]} in ${target.phase}: the plan has changed, try again` };
    }
  } else {
    index = bandEndIndex(list, target.moscow);
  }
  list.splice(index, 0, { ...planned, moscow: target.moscow });

  const before = inWorkingOrder(project.phases);
  const after = inWorkingOrder(phases);
  const merged = (id: string): boolean => isMerged(project, id, jobs);
  // A Won't sits last, so every job that needs it is above it already: taking it out of Won't (a confirmed Won't put
  // back) leaves those as they stood, while placing it above one of its own dependencies is still refused.
  const wasWont = moscowOf(planned) === 'wont' ? plannedId : null;
  const newlyBroken = (needer: string, needed: string): boolean =>
    !merged(needed) && breaks(after, needer, needed) && !breaks(before, needer, needed, wasWont);
  for (const dep of dependenciesOf(project, planned)) {
    if (newlyBroken(plannedId, dep)) return { refused: `${plannedId} needs ${dep} first` };
  }
  const dependants = allPlanned(project).filter((j) => j.id !== plannedId && dependenciesOf(project, j).includes(plannedId));
  for (const d of dependants) {
    if (newlyBroken(d.id, plannedId)) return { refused: `${d.id} needs ${plannedId} first` };
  }

  if (target.moscow === 'wont' && moscowOf(planned) !== 'wont' && !confirmed) {
    const needing = dependants.filter((d) => ['must', 'should'].includes(moscowOf(d)) && !merged(d.id));
    if (needing.length > 0) {
      const names = needing.map((d) => `${d.id} (${MOSCOW_LABEL[moscowOf(d)]})`);
      const named = names.length === 1 ? names[0] : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
      return { ask: `${named} ${needing.length === 1 ? 'depends' : 'depend'} on ${plannedId}. Make ${plannedId} Won't anyway?` };
    }
  }
  return { ok: { phases, from: { phase: fromPhase, index: fromIndex }, to: { phase: toPhase, index }, moscow: target.moscow } };
}

/** What `stepTarget` reads of a project: its phases and each job's id and band. Views fit it too. */
export interface PlanShape {
  phases: { name: string; jobs: { id: string; moscow?: Moscow | undefined }[] }[];
}

/**
 * The drop that Up or Down means: one place along the plan, as a drag there would. The places are, phase by phase and
 * band by band, before each of the band's jobs and at its end, so at a band's edge a step crosses into the next band
 * (changing the rating), and at a phase's edge into the next phase. The Won't band counts only for a job already Won't:
 * making a job Won't is the tag's or a drag's, never a step past it. Null at the very top or bottom.
 */
export function stepTarget(plan: PlanShape, plannedId: string, dir: 'up' | 'down'): MoveTarget | null {
  const phase = plan.phases.find((p) => p.jobs.some((j) => j.id === plannedId));
  const job = phase?.jobs.find((j) => j.id === plannedId);
  if (!phase || !job) return null;
  const mine = moscowOf(job);
  const places: MoveTarget[] = [];
  let here = -1;
  for (const p of plan.phases) {
    for (const band of MOSCOW_ORDER) {
      if (band === 'wont' && mine !== 'wont') continue;
      const inBand = p.jobs.filter((j) => moscowOf(j) === band);
      const at = inBand.findIndex((j) => j.id === plannedId);
      const rows = inBand.filter((j) => j.id !== plannedId);
      // The job's own place: before the job after it in its band, or the band's end.
      if (at !== -1) here = places.length + at;
      for (const r of rows) places.push({ phase: p.name, moscow: band, before: r.id });
      places.push({ phase: p.name, moscow: band, before: null });
    }
  }
  return places[dir === 'up' ? here - 1 : here + 1] ?? null;
}

/**
 * What ▲ / ▼ sends from the plan as drawn (`shown`). With nothing hidden, a step, which the main process works out on
 * the file as now. With rows hidden (Hide done), the drop worked out on the rows shown, since a step worked out on the
 * file would land beside a hidden row and look like nothing happened. Null where `stepTarget` is (the button is off).
 */
export function stepMove(shown: PlanShape, plannedId: string, dir: 'up' | 'down', hidden: boolean): ProjectMove | null {
  const to = stepTarget(shown, plannedId, dir);
  if (to === null) return null;
  return hidden ? { to } : { step: dir };
}

/**
 * The drop a new rating means, in the job's own phase: just before the first job of that band that needs it, so the
 * band keeps its dependants' order, else the band's end. A tag click names no place, so it takes the one the order
 * allows. A job needs it as `moveOf` counts it (`dependenciesOf`), a job waiting on its Add a repo step included.
 * Null for the rating it already has.
 */
export function rateTarget(project: ResolvedProject, plannedId: string, moscow: Moscow): MoveTarget | null {
  const phase = project.phases.find((p) => p.jobs.some((j) => j.id === plannedId));
  const job = phase?.jobs.find((j) => j.id === plannedId);
  if (!phase || !job || moscowOf(job) === moscow) return null;
  const dependant = phase.jobs.find((j) => j.id !== plannedId && moscowOf(j) === moscow && dependenciesOf(project, j).includes(plannedId));
  return { phase: phase.name, moscow, before: dependant?.id ?? null };
}

/** A move sent by the window, checked: one of the three shapes with the right types, or null. */
export function parseMove(v: unknown): ProjectMove | null {
  if (typeof v !== 'object' || v === null) return null;
  const m = v as Record<string, unknown>;
  if (m.step === 'up' || m.step === 'down') return { step: m.step };
  if (isMoscow(m.rate)) return { rate: m.rate };
  const to = m.to;
  if (typeof to !== 'object' || to === null) return null;
  const t = to as Record<string, unknown>;
  if (typeof t.phase !== 'string' || !isMoscow(t.moscow) || (t.before !== null && typeof t.before !== 'string')) return null;
  return { to: { phase: t.phase, moscow: t.moscow, before: t.before } };
}

// Adding planned jobs (Add a job, by hand or from Jira). The file side is projects.ts's `addPlanned`; these are its rules.

/**
 * Where a job of band `moscow` goes at its band's end in a phase's list: after the last job of this band or an earlier
 * one, so the file still reads in working order. A move to a band's end and a new job both use it.
 */
export function bandEndIndex(list: { moscow?: Moscow | undefined }[], moscow: Moscow): number {
  const rank = MOSCOW_ORDER.indexOf(moscow);
  return list.reduce((last, j, i) => (rankOf(j) <= rank ? i + 1 : last), 0);
}

const FAMILY = /^([A-Za-z]+)(\d+)$/;

/**
 * The id a new planned job in `phaseName` takes. Ids come in letter families (N1, D20, H9): the family most used in
 * that phase (a tie goes to its last such job's), numbered one past that family's highest anywhere in the project,
 * stepping over any id already taken (in the project, or in `taken`: ids given out to a batch). With nothing to go by
 * (a new or empty phase, or no family ids in it), J1, J2…
 */
export function nextPlannedId(plan: PlanShape, phaseName: string, taken: Iterable<string> = []): string {
  const all = plan.phases.flatMap((p) => p.jobs.map((j) => j.id));
  const used = new Set([...all, ...taken].map((id) => id.toLowerCase()));
  const phase = plan.phases.find((p) => p.name === phaseName) ?? plan.phases.find((p) => p.name.toLowerCase() === phaseName.trim().toLowerCase());
  const families = (phase?.jobs ?? []).map((j) => FAMILY.exec(j.id)?.[1]).filter((p): p is string => p !== undefined);
  const counts = new Map<string, number>();
  for (const p of families) counts.set(p, (counts.get(p) ?? 0) + 1);
  const most = Math.max(0, ...counts.values());
  // The last family job in the phase whose family is among the most used.
  const prefix = [...families].reverse().find((p) => counts.get(p) === most) ?? 'J';
  let n = Math.max(0, ...[...all, ...taken].map((id) => FAMILY.exec(id)).filter((m) => m?.[1] === prefix).map((m) => Number(m?.[2]))) + 1;
  while (used.has(`${prefix}${n}`.toLowerCase())) n++;
  return `${prefix}${n}`;
}

/** What `ticketHome` reads of a project: a resolved project or a view both fit. */
export interface TicketHolder {
  name: string;
  phases: { jobs: { id: string; ticket?: string | undefined }[] }[];
}

/** Where a work item already is: the project and planned id whose `ticket` it is (case ignored), or null. */
export function ticketHome(projects: TicketHolder[], key: string): { project: string; id: string } | null {
  const want = key.trim().toUpperCase();
  for (const p of projects) {
    for (const j of p.phases.flatMap((ph) => ph.jobs)) {
      if (j.ticket !== undefined && j.ticket.toUpperCase() === want) return { project: p.name, id: j.id };
    }
  }
  return null;
}

/** "ND-1234 is already in Ariadne as D22". */
export function ticketHomeLine(key: string, home: { project: string; id: string }): string {
  return `${key.trim().toUpperCase()} is already in ${home.project} as ${home.id}`;
}

/** A NEURO task id: 1 to 60 plain characters (letters, digits, `_ . : -`). */
export const NEURO_TASK_ID = /^[\w.:-]{1,60}$/;
export const NEURO_TITLE_MAX = 120;

/**
 * A NEURO task as the phone's add-job or a project file gives it (`{ id, title }`), checked and cleaned: the id must
 * match `NEURO_TASK_ID`; the title is one line, scrubbed of anything that looks like a secret and cut to
 * `NEURO_TITLE_MAX` (`NEURO task <id>` when none is given). Returns the task, or why not, naming the field.
 */
export function neuroTaskOf(raw: unknown): NeuroTask | string {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return 'neuroTask should be { "id": …, "title": … }';
  const { id, title } = raw as Record<string, unknown>;
  if (typeof id !== 'string' || !NEURO_TASK_ID.test(id.trim())) return 'neuroTask.id should be 1 to 60 letters, digits or _ . : -';
  if (title !== undefined && title !== null && typeof title !== 'string') return 'neuroTask.title should be text';
  const whole = maskSecrets(typeof title === 'string' ? title : '', '[hidden]').text.replace(/\s+/g, ' ').trim();
  // Cut at a word where there is one (title.ts does the same, but imports this file).
  const room = whole.slice(0, NEURO_TITLE_MAX - 1);
  const line = whole.length <= NEURO_TITLE_MAX ? whole : `${room.includes(' ') ? room.slice(0, room.lastIndexOf(' ')) : room}…`;
  return { id: id.trim(), title: line || `NEURO task ${id.trim()}` };
}

/** What `neuroTaskHome` reads of a project: a resolved project or a view both fit. */
export interface NeuroHolder {
  name: string;
  phases: { jobs: { id: string; neuroTask?: { id: string } | undefined }[] }[];
}

/** Where a NEURO task already is: the project and planned id whose `neuroTask` it is (case ignored), or null. */
export function neuroTaskHome(projects: NeuroHolder[], id: string): { project: string; id: string } | null {
  const want = id.trim().toLowerCase();
  for (const p of projects) {
    for (const j of p.phases.flatMap((ph) => ph.jobs)) {
      if (j.neuroTask !== undefined && j.neuroTask.id.toLowerCase() === want) return { project: p.name, id: j.id };
    }
  }
  return null;
}

/** "NEURO task 41 is already in Ariadne as D22". */
export function neuroTaskLine(id: string, home: { project: string; id: string }): string {
  return `NEURO task ${id.trim()} is already in ${home.project} as ${home.id}`;
}

// A ticket split across repos: several planned jobs of one project with the same `ticket`. Each is a "part", ordered by
// the project's ordinary `dependsOn`; n and m come from list order, so nothing more is stored in the file.

/** Which part of its ticket a planned job is: n of m, where m is the project's planned jobs with that ticket. */
export interface PartOf {
  n: number;
  of: number;
}

/** The planned ids in the project with this ticket (case ignored), in the order the plan reads. */
export function ticketPartIds(project: TicketHolder, key: string): string[] {
  const want = key.trim().toUpperCase();
  return project.phases.flatMap((ph) => ph.jobs.filter((j) => j.ticket !== undefined && j.ticket.toUpperCase() === want).map((j) => j.id));
}

/** "ND-123, part 1 of 2". */
export function partLabel(key: string, part: PartOf): string {
  return `${key.trim().toUpperCase()}, part ${part.n} of ${part.of}`;
}

/** "ND-12 is already in Ariadne as D22. Add as part 2?": the refusal's words where the key is in the same project. */
export function partAsk(key: string, home: { project: string; id: string }, n: number): string {
  return `${ticketHomeLine(key, home)}. Add as part ${n}?`;
}

/** The other parts of a job's ticket as the Jira writes see them: its planned id, its newest job (if any) and state. */
export interface TicketPart {
  plannedId: string;
  jobId: string | null;
  state: PlannedState;
}

/**
 * Which Jira moments a part drafts, from the project's OTHER parts of its ticket (none: an ordinary ticket job, both
 * true). The claim is the first part started's: it is made only while no other part has a job. The resolve is the last
 * part merged's: only when every other part has merged, so a planned, skipped, offered, waiting, running or ended part
 * holds it back.
 */
export function partsPlan(others: TicketPart[]): { claim: boolean; resolve: boolean } {
  return { claim: others.every((p) => p.jobId === null), resolve: others.every((p) => p.state === 'merged') };
}

/**
 * The OTHER parts of a job's ticket, for the runner's `ticketParts` port: the planned jobs with the same ticket in the
 * job's project, minus its own. Empty for a job with no project link, a planned job with no ticket, or a ticket with no
 * other part (an ordinary ticket job). A part whose job was added later than this one (`createdAt` gives a job's, or
 * null) is given with no job, so when two parts are started together only the earlier claims (a tie in time goes to
 * the part earlier in the plan).
 */
export function otherPartsOf(
  views: ProjectView[],
  job: { project?: { project: string; plannedId: string } | null; createdAt: string },
  createdAt: (jobId: string) => string | null,
): TicketPart[] {
  if (!job.project) return [];
  const link = job.project;
  const view = views.find((v) => v.name === link.project);
  const all = view ? view.phases.flatMap((ph) => ph.jobs) : [];
  const mine = all.find((j) => j.id === link.plannedId);
  if (!mine || mine.ticket === undefined) return [];
  const key = mine.ticket.toUpperCase();
  return all
    .filter((j) => j.id !== mine.id && j.ticket !== undefined && j.ticket.toUpperCase() === key)
    .map((j): TicketPart => {
      const made = j.jobId === null ? null : createdAt(j.jobId);
      // Jobs added in the same millisecond: plan order decides, so exactly one of two parts started together claims.
      const later = made !== null && (made > job.createdAt || (made === job.createdAt && all.indexOf(j) > all.indexOf(mine)));
      return { plannedId: j.id, jobId: later ? null : j.jobId, state: j.state };
    });
}

/** Every planned job's ticket across the projects, upper case: Up next leaves these out, as it does a ticket a job is on. */
export function projectTicketKeys(projects: TicketHolder[]): Set<string> {
  const keys = projects.flatMap((p) => p.phases.flatMap((ph) => ph.jobs.flatMap((j) => (j.ticket !== undefined ? [j.ticket.toUpperCase()] : []))));
  return new Set(keys);
}

/**
 * The projects a work item may be added to: those with no planned jobs yet, or any planned job neither merged nor done
 * elsewhere (a done-elsewhere job counts as merged). A project everything of which has merged is finished, so left out.
 */
export function openProjectsOf(views: ProjectView[]): ProjectView[] {
  return views.filter((p) => {
    const jobs = p.phases.flatMap((ph) => ph.jobs);
    return jobs.length === 0 || jobs.some((j) => j.state !== 'merged');
  });
}

/**
 * What Up next's Add to project does on a click, from the open projects: nothing with none (the button is greyed,
 * "No open project"), straight to the project when there is one, else ask which first.
 */
export type AddToProjectStep = { step: 'none' } | { step: 'open'; project: string } | { step: 'choose' };

export function addToProjectStep(open: { name: string }[]): AddToProjectStep {
  const only = open[0];
  if (!only) return { step: 'none' };
  return open.length === 1 ? { step: 'open', project: only.name } : { step: 'choose' };
}

/**
 * Which found work items come ticked: with `ticking` (Up next's Add to project) every one no project has yet, else none
 * (a kept search's new items are listed and left for Nick to tick).
 */
export function keysToTick(keys: string[], projects: TicketHolder[], ticking: boolean): string[] {
  return ticking ? newMatches(keys, projects) : [];
}

/** The keys not yet a planned job's ticket in any project: what a saved search offers. */
export function newMatches(keys: string[], projects: TicketHolder[]): string[] {
  return keys.filter((k) => ticketHome(projects, k) === null);
}

/** A work item's starting band, from its Jira priority: Blocker or Critical Must, Minor Could, anything else Should. */
export function moscowFromPriority(priority: string | null | undefined): Moscow {
  const p = (priority ?? '').trim().toLowerCase();
  if (p === 'blocker' || p === 'critical') return 'must';
  if (p === 'minor') return 'could';
  return 'should';
}

/** `ctl project <name>`: the planned jobs by phase, each with its state and job id, then the progress and the switch. */
export function describeProject(view: ProjectView): string {
  const lines = [`${view.name}: ${view.goal}`];
  for (const phase of view.phases) {
    lines.push(`${phase.name}: ${progressLine(phase.progress)}`);
    for (const j of phase.jobs) {
      const notes = [
        j.jobId ?? 'no job',
        j.repo,
        ...(j.kind === 'add-repo' ? ['add-repo'] : []),
        ...(j.ticket !== undefined ? [`ticket ${j.ticket}`] : []),
        ...(j.part ? [`part ${j.part.n} of ${j.part.of}`] : []),
        ...(j.done !== null ? [`done: ${j.done}`] : []),
        ...(j.questions.length > 0 ? [`asks first: ${j.questions.length}`] : []),
        ...(j.state === 'waiting' ? [`waits on ${j.waitsOn.join(', ')}${j.waitsOnPartial ? ` (${j.waitsOnPartial.join(', ')} is Partial: add its follow-up or accept it first)` : ''}`] : []),
        ...(j.partial ? [`PARTIAL: ${j.partial.unmet.join(' | ')}`, ...(j.partial.unverified.length > 0 ? [`unverified: ${j.partial.unverified.join(' | ')}`] : []), ...(j.partial.decision ? [`decision: ${j.partial.decision}`] : [])] : []),
        ...(j.oversize ? [j.oversize] : []),
        ...(j.skipped ? ['skipped'] : []),
        ...(j.queued ? [j.queued.behind !== null ? `queued behind ${j.queued.behind}` : 'queued', ...(j.queued.anyway ? ['anyway'] : [])] : []),
        ...(j.queueNote ? [`taken off the queue: ${j.queueNote}`] : []),
        ...(j.problem ? [`problem: ${j.problem}`] : []),
        ...(j.endedReason ? [`ended: ${j.endedReason}`] : []),
        ...(j.approved ? ['approved'] : []),
        ...(j.decided ? [`decided: ${j.decided.length}`] : []),
        ...(j.error ? [`start failed: ${j.error}`] : []),
        MOSCOW_LABEL[j.moscow],
      ];
      lines.push(`  ${j.id}  ${j.state}  ${notes.join('  ')}  ${j.request.slice(0, 60)}`);
    }
  }
  lines.push(`keep going: ${view.keepGoing ? 'on' : 'off'}`);
  return lines.join('\n');
}
