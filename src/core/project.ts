// Projects: a multi-phase build planned as many small jobs. Pure: the runner reads the project files and the jobs,
// this says what each planned job's state is, what is offered, and what keep going may start. Nothing here reads a
// file or the clock.
//
// A planned job's state comes only from the jobs linked to it (`job.project`), so nothing needs keeping in step:
//   no job: offered once every job it depends on has merged (and it isn't skipped), else waiting;
//   its newest job not in Done: running; in Done through PrMerged (`closed` null): merged; closed: ended.

import type { Job, Stage } from './job.js';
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
}

export const isAddRepo = (p: Pick<PlannedJob, 'kind'>): boolean => p.kind === 'add-repo';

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
}

export type { ProjectLink } from './job.js';

/**
 * - planned: no job, and not offered (skipped, or it has a problem);
 * - offered: no job, every dependency merged, not skipped;
 * - waiting: no job, a dependency hasn't merged;
 * - running: its job is not in Done; merged: its job merged; ended: its job was cancelled or stopped.
 */
export type PlannedState = 'planned' | 'offered' | 'waiting' | 'running' | 'merged' | 'ended';

export interface PhaseProgress {
  name: string;
  planned: number;
  running: number;
  merged: number;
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
  return job.closed === null ? 'merged' : 'ended';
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
  return job !== null && jobState(job) === 'merged';
}

/** The dependencies that haven't merged yet. */
export function unmergedDeps(project: ResolvedProject, planned: ResolvedPlanned, jobs: Job[]): string[] {
  return dependenciesOf(project, planned).filter((dep) => !isMerged(project, dep, jobs));
}

export function plannedState(project: ResolvedProject, planned: ResolvedPlanned, jobs: Job[], skipped: Set<string>): PlannedState {
  // Done outside the project, or a repo already added: merged, never offered.
  if (planned.done !== undefined || (isAddRepo(planned) && planned.repoPath !== null)) return 'merged';
  const job = jobFor(project.name, planned.id, jobs);
  if (job !== null) return jobState(job);
  if (planned.problem !== null) return 'planned';
  if (unmergedDeps(project, planned, jobs).length > 0) return 'waiting';
  return skipped.has(skipKey(project.name, planned.id)) ? 'planned' : 'offered';
}

/** Per phase: running and merged as they are; everything else (offered, waiting, skipped, ended) counts as planned. */
export function progressOf(project: ResolvedProject, jobs: Job[]): PhaseProgress[] {
  return project.phases.map((phase) => {
    const states = phase.jobs.map((j) => plannedState(project, j, jobs, new Set()));
    const running = states.filter((s) => s === 'running').length;
    const merged = states.filter((s) => s === 'merged').length;
    return { name: phase.name, planned: states.length - running - merged, running, merged };
  });
}

/** The planned jobs offered now, phase by phase. */
export function offersOf(project: ResolvedProject, jobs: Job[], skipped: Set<string>): ResolvedPlanned[] {
  return allPlanned(project).filter((j) => plannedState(project, j, jobs, skipped) === 'offered');
}

/**
 * Null if Nick may start the planned job now, or why not. `anyway` is Start anyway: it starts a job whose
 * dependencies haven't merged. An ended job may be started again; a skipped one may be started by hand.
 */
export function canStart(project: ResolvedProject, plannedId: string, jobs: Job[], anyway: boolean): string | null {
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
  const waits = unmergedDeps(project, planned, jobs);
  if (waits.length > 0 && !anyway) {
    return `${plannedId} waits on ${waits.join(', ')} to merge first: choose Start anyway to start it before then`;
  }
  return null;
}

/** A job's request: the planned request, a blank line, then its done-when. The card shows up to the blank line. */
export function plannedRequest(planned: Pick<PlannedJob, 'request' | 'doneWhen'>): string {
  return `${planned.request.trim()}\n\nDone when: ${planned.doneWhen.trim()}`;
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

/**
 * What keep going starts now: the offered jobs of projects with keep going on, oldest phase first, at most one per
 * repo. A repo is busy while any job on it is not in Done, whoever started it, or while a start on it is in flight.
 * `failed` holds planned jobs whose start failed since the app started: they wait for Nick.
 */
export function toAutoStart(
  projects: ResolvedProject[],
  jobs: Job[],
  skipped: Set<string>,
  keepGoing: (project: string) => boolean,
  inFlight: InFlight[],
  failed: Set<string> = new Set(),
): { project: ResolvedProject; planned: ResolvedPlanned }[] {
  const busy = new Set([
    ...jobs.filter((j) => j.stage !== 'done' && j.repoPath !== '').map((j) => repoKeyOf(j.repoPath)),
    ...inFlight.map((f) => repoKeyOf(f.repoPath)),
  ]);
  const flying = new Set(inFlight.map((f) => skipKey(f.project, f.plannedId)));
  const picks: { project: ResolvedProject; planned: ResolvedPlanned }[] = [];
  for (const project of projects) {
    if (!keepGoing(project.name)) continue;
    for (const planned of offersOf(project, jobs, skipped)) {
      const key = skipKey(project.name, planned.id);
      // Adding a repo (cloning, the trust tab) is Nick's: keep going never does it.
      if (isAddRepo(planned) || planned.repoPath === null || flying.has(key) || failed.has(key)) continue;
      const repo = repoKeyOf(planned.repoPath);
      if (busy.has(repo)) continue;
      busy.add(repo);
      picks.push({ project, planned });
    }
  }
  return picks;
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
  /** Why its job ended, when it did. */
  endedReason: string | null;
}

export interface ProjectView {
  name: string;
  goal: string;
  file: string;
  keepGoing: boolean;
  phases: { name: string; progress: PhaseProgress; jobs: PlannedView[] }[];
}

export function viewOf(
  project: ResolvedProject,
  jobs: Job[],
  skipped: Set<string>,
  keepGoing: boolean,
  errors: Map<string, string> = new Map(),
): ProjectView {
  const progress = progressOf(project, jobs);
  return {
    name: project.name,
    goal: project.goal,
    file: project.file,
    keepGoing,
    phases: project.phases.map((phase, i) => ({
      name: phase.name,
      progress: progress[i] ?? { name: phase.name, planned: 0, running: 0, merged: 0 },
      jobs: phase.jobs.map((planned) => {
        const job = jobFor(project.name, planned.id, jobs);
        const key = skipKey(project.name, planned.id);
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
          waitsOn: unmergedDeps(project, planned, jobs),
          skipped: skipped.has(key),
          problem: planned.problem,
          error: errors.get(key) ?? null,
          jobId: job?.id ?? null,
          jobStage: job?.stage ?? null,
          endedReason: job?.closed?.reason ?? null,
        };
      }),
    })),
  };
}

/** "0 planned · 1 running · 1 merged". */
export function progressLine(p: PhaseProgress): string {
  return `${p.planned} planned · ${p.running} running · ${p.merged} merged`;
}

/** The phase a project is on: numbered from 1, with its merged count of its planned jobs. */
export interface CurrentPhase {
  number: number;
  name: string;
  merged: number;
  total: number;
}

/** What the phase helpers read of a project's view: each phase's name and progress. */
export interface PhasesOf {
  phases: { name: string; progress: PhaseProgress }[];
}

/** The first phase with a planned job not merged, or the last phase once all are merged; null with no phases. */
export function currentPhase(view: PhasesOf): CurrentPhase | null {
  const at = (i: number): CurrentPhase | null => {
    const phase = view.phases[i];
    if (!phase) return null;
    const p = phase.progress;
    return { number: i + 1, name: phase.name, merged: p.merged, total: p.planned + p.running + p.merged };
  };
  for (let i = 0; i < view.phases.length; i++) {
    const phase = at(i);
    if (phase && phase.merged < phase.total) return phase;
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

/** Open project's line for a project: "Phase 2 · 4 of 9 merged", or "No phase planned yet". */
export function phaseLine(view: PhasesOf): string {
  const phase = currentPhase(view);
  return phase ? `Phase ${phase.number} · ${phase.merged} of ${phase.total} merged` : NO_PHASE_YET;
}

/**
 * What the project screen says before planning another phase: the current phase's jobs not merged yet, and each
 * planning job for this project (case ignored) not in Done. Empty: plan on the first click.
 */
export function beforePlanning(view: PhasesOf & { name: string }, jobs: Job[], titleOf: (job: Job) => string): string[] {
  const lines: string[] = [];
  const phase = currentPhase(view);
  if (phase && phase.merged < phase.total) {
    const left = phase.total - phase.merged;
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
        ...(j.done !== null ? [`done: ${j.done}`] : []),
        ...(j.questions.length > 0 ? [`asks first: ${j.questions.length}`] : []),
        ...(j.state === 'waiting' ? [`waits on ${j.waitsOn.join(', ')}`] : []),
        ...(j.skipped ? ['skipped'] : []),
        ...(j.problem ? [`problem: ${j.problem}`] : []),
        ...(j.endedReason ? [`ended: ${j.endedReason}`] : []),
        ...(j.error ? [`start failed: ${j.error}`] : []),
      ];
      lines.push(`  ${j.id}  ${j.state}  ${notes.join('  ')}  ${j.request.slice(0, 60)}`);
    }
  }
  lines.push(`keep going: ${view.keepGoing ? 'on' : 'off'}`);
  return lines.join('\n');
}
