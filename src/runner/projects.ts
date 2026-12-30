// Projects: the project files in <data>/projects/ (one JSON file per project), and keep going, which starts offered
// planned jobs by itself while Nick's switch for that project is on. The rules are pure, in src/core/project.ts.
//
//   { "name": "Projects in ARIADNE", "goal": "Run a multi-phase build as many small jobs",
//     "phases": [ { "name": "Engine", "jobs": [
//       { "id": "A", "request": "Add the project model", "repo": "work-loop", "dependsOn": [], "doneWhen": "..." } ] } ] }
//
// A planned job may also carry `questions`, `done`, `ticket` (a Jira work item: it then starts as a ticket job), or
// `"kind": "add-repo"` with `cloneUrl` (core/project.ts); a project may keep a Jira `search` ({ name, jql }). A
// planning job's plan.md is checked with the same phase rules (parsePhasePlan) and added on approve (addPhase); Add a
// job's drafts too (addPlanned).
//
// Keep going and Skips are kept in the store, never read from the file: writing a project file can't turn keep going
// on. Keep going only ever adds a job; the job then stops at every gate (plan, PR, merge, Jira, cards) as any job does.

import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, watch, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseBudget } from '../core/budget.js';
import { type DeliveryDecision, decisionLine, followUpOf, isDecided, isPartial, partialHeld } from '../core/delivery.js';
import { type Job, type NewJob, prNumberOf } from '../core/job.js';
import {
  type InFlight,
  type Moscow,
  type MoveTarget,
  type Phase,
  type PlannedJob,
  type ProjectMove,
  type ProjectView,
  type QueueEntryView,
  type QueuedStart,
  type ResolvedPlanned,
  type ResolvedProject,
  type SavedSearch,
  type ViewExtras,
  WORK_ITEM_KEY,
  bandEndIndex,
  busyRepoJob,
  canStart,
  findPlanned,
  inWorkingOrder,
  isAddRepo,
  isMoscow,
  moscowOf,
  moveOf,
  neuroTaskHome,
  neuroTaskLine,
  neuroTaskOf,
  nextPlannedId,
  partAsk,
  partLabel,
  ticketHome,
  ticketHomeLine,
  ticketPartIds,
  plannedQuestion,
  plannedRequest,
  queueEntryView,
  queueInsertIndex,
  queueKey,
  queuedToStart,
  repoKeyOf,
  skipKey,
  rateTarget,
  skippedKeys,
  startRefusal,
  stepTarget,
  takenName,
  toAutoStart,
  unmovable,
  viewOf,
} from '../core/project.js';
import { type GoalsView, goalsLines, goalsOf } from '../core/goals.js';
import { escapeHatchRefusal, splitWarning } from '../core/jobshape.js';
import { plannedIsLean } from '../core/lean.js';
import { plannedTitle, ticketTitle } from '../core/title.js';
import { skipUntil } from '../core/upnext.js';
import type { PlannedDraft } from '../core/workitem.js';
import { backupFile } from './backup.js';
import { goalsDirOf, readGoals } from './goals.js';
// Pure: the planning job the box made before projects could be created here, so both build it the same way.
import { planPhaseJobOf } from './planning.js';
import type { Store } from '../store/store.js';
import { knownRepos } from './repos.js';

export interface KnownRepoName {
  name: string;
  path: string;
}

/** A project file that couldn't be read, and why. */
export interface ProjectFileError {
  file: string;
  reason: string;
}

export interface ProjectsRead {
  projects: ResolvedProject[];
  errors: ProjectFileError[];
}

export function projectsDir(dataDir: string): string {
  return join(dataDir, 'projects');
}

/**
 * Every `*.json` in `<data>/projects/`, checked, with each planned job's repo found in repos.json. Never throws: a
 * file that can't be read, doesn't parse or has the wrong shape is an error with its reason, and the rest still load;
 * an unknown repo, an unknown dependency or a duplicate id is that planned job's `problem`.
 */
export function readProjects(dataDir: string, repos: KnownRepoName[]): ProjectsRead {
  const dir = projectsDir(dataDir);
  const out: ProjectsRead = { projects: [], errors: [] };
  if (!existsSync(dir)) return out;
  let files: string[];
  try {
    files = readdirSync(dir).filter((f) => f.toLowerCase().endsWith('.json')).sort();
  } catch (err) {
    return { projects: [], errors: [{ file: 'projects', reason: `the projects folder can't be read: ${message(err)}` }] };
  }
  for (const file of files) {
    let text: string;
    try {
      text = readFileSync(join(dir, file), 'utf8');
    } catch (err) {
      out.errors.push({ file, reason: `can't be read: ${message(err)}` });
      continue;
    }
    const parsed = parseProject(text, file, repos);
    if (typeof parsed === 'string') {
      out.errors.push({ file, reason: parsed });
      continue;
    }
    const same = out.projects.find((p) => p.name.toLowerCase() === parsed.name.toLowerCase());
    if (same) {
      out.errors.push({ file, reason: `${same.file} already has a project called ${parsed.name}` });
      continue;
    }
    out.projects.push(parsed);
  }
  return out;
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isText = (v: unknown): v is string => typeof v === 'string' && v.trim() !== '';

/** One project file's text, checked and resolved. Returns the project, or why the file can't be used. */
export function parseProject(text: string, file: string, repos: KnownRepoName[]): ResolvedProject | string {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (err) {
    return `doesn't parse: ${message(err)}`;
  }
  if (!isObject(raw)) return 'should be an object with a name, a goal and phases';
  if (!isText(raw.name)) return 'needs a "name"';
  if (!isText(raw.goal)) return 'needs a "goal"';
  // An empty list is a project made by New project whose first phase isn't approved yet; no list at all is a mistake.
  if (!Array.isArray(raw.phases)) return 'needs "phases": a list of { "name", "jobs" }';
  const phases: Phase[] = [];
  for (const [p, phase] of raw.phases.entries()) {
    const parsed = parsePhase(phase, `phase ${p + 1}`);
    if (typeof parsed === 'string') return parsed;
    phases.push(parsed);
  }
  const search = parseSearch(raw.search);
  if (typeof search === 'string') return search;
  if (raw.bypassHandoff !== undefined && typeof raw.bypassHandoff !== 'boolean') return '"bypassHandoff" is true or false';
  if (raw.lean !== undefined && typeof raw.lean !== 'boolean') return '"lean" is true or false';
  // A bad budget refuses the file, naming the field, as a bad bypassHandoff does.
  const budget = raw.budget === undefined ? null : parseBudget(raw.budget, 'the project');
  if (budget !== null && 'error' in budget) return budget.error;
  const project: ResolvedProject = { name: raw.name.trim(), goal: raw.goal.trim(), file, phases: resolvePhases(phases, repos) };
  // Only where the file has one, so a file without it reads back exactly as it did.
  if (search !== null) project.search = search;
  if (raw.bypassHandoff === true) project.bypassHandoff = true;
  if (raw.lean === true) project.lean = true;
  if (budget !== null) project.budget = budget.budget;
  return project;
}

/** A project's kept Jira search (`"search": { "name", "jql" }`), null with none, or why it can't be used. */
function parseSearch(v: unknown): SavedSearch | null | string {
  if (v === undefined) return null;
  if (!isObject(v) || !isText(v.name) || !isText(v.jql)) return '"search" should be { "name", "jql" }, both as text';
  return { name: v.name.trim(), jql: v.jql.trim() };
}

/**
 * One phase's shape: a name and its planned jobs, each checked. The project file and a planning job's plan.md are both
 * held to this. Returns the phase as written (optional fields only where given), or why it can't be used.
 */
export function parsePhase(phase: unknown, where: string): Phase | string {
  if (!isObject(phase) || !isText(phase.name)) return `${where} needs a "name"`;
  if (!Array.isArray(phase.jobs)) return `${where} (${phase.name}) needs "jobs": a list of planned jobs`;
  const jobs: PlannedJob[] = [];
  for (const [j, job] of phase.jobs.entries()) {
    const parsed = parsePlanned(job, `${where} (${phase.name}), job ${j + 1}`);
    if (typeof parsed === 'string') return parsed;
    jobs.push(parsed);
  }
  return { name: phase.name, jobs };
}

function parsePlanned(job: unknown, at: string): PlannedJob | string {
  if (!isObject(job)) return `${at} should be an object`;
  if (job.kind !== undefined && job.kind !== 'add-repo' && job.kind !== 'job') return `${at}: "kind" is "add-repo", or left out for a job`;
  const addRepo = job.kind === 'add-repo';
  // An add-repo step is Nick's Add a repo, not a job: its id and repo are all it needs.
  for (const field of addRepo ? (['id', 'repo'] as const) : (['id', 'request', 'repo', 'doneWhen'] as const)) {
    if (!isText(job[field])) return `${at} needs "${field}" as text`;
  }
  const deps = job.dependsOn ?? [];
  if (!Array.isArray(deps) || !deps.every(isText)) return `${at}: "dependsOn" should be a list of planned job ids`;
  const questions = job.questions ?? [];
  if (!Array.isArray(questions) || !questions.every(isText)) return `${at}: "questions" should be a list of questions, as text`;
  if (job.done !== undefined && !isText(job.done)) return `${at}: "done" should say why it is done, as text`;
  if (job.cloneUrl !== undefined && !isText(job.cloneUrl)) return `${at}: "cloneUrl" should be a clone URL, as text`;
  if (job.cloneUrl !== undefined && !addRepo) return `${at}: only an add-repo step has a "cloneUrl"`;
  if (job.moscow !== undefined && !isMoscow(job.moscow)) return `${at}: "moscow" is must, should, could or wont`;
  const ticket = typeof job.ticket === 'string' ? job.ticket.trim().toUpperCase() : null;
  if (job.ticket !== undefined && (ticket === null || !WORK_ITEM_KEY.test(ticket))) return `${at}: "ticket" should be a work item key, like ND-123`;
  if (job.ticket !== undefined && addRepo) return `${at}: an add-repo step has no "ticket"`;
  if (job.hard !== undefined && typeof job.hard !== 'boolean') return `${at}: "hard" is true or false`;
  if (job.lean !== undefined && typeof job.lean !== 'boolean') return `${at}: "lean" is true or false`;
  const neuroTask = job.neuroTask === undefined ? null : neuroTaskOf(job.neuroTask);
  if (typeof neuroTask === 'string') return `${at}: ${neuroTask}`;
  if (neuroTask !== null && addRepo) return `${at}: an add-repo step has no "neuroTask"`;
  const repo = String(job.repo).trim();
  const planned: PlannedJob = {
    id: String(job.id).trim(),
    request: isText(job.request) ? job.request : `Add ${repo} with Add a repo`,
    repo,
    dependsOn: deps.map((d) => String(d).trim()),
    doneWhen: isText(job.doneWhen) ? job.doneWhen : `${repo} is in repos.json`,
  };
  // Only where given, so a file written before these fields reads back exactly as it did.
  if (addRepo) planned.kind = 'add-repo';
  if (isText(job.cloneUrl)) planned.cloneUrl = job.cloneUrl.trim();
  if (questions.length > 0) planned.questions = questions.map((q) => String(q).trim());
  if (isText(job.done)) planned.done = job.done.trim();
  if (isMoscow(job.moscow)) planned.moscow = job.moscow;
  if (ticket !== null) planned.ticket = ticket;
  if (job.hard === true) planned.hard = true;
  if (typeof job.lean === 'boolean') planned.lean = job.lean;
  if (neuroTask !== null) planned.neuroTask = neuroTask;
  return planned;
}

/**
 * Each planned job's repo found in repos.json, or its problem: an unknown repo (unless the project has an add-repo
 * step for it, which the job then waits on), an unknown dependency, a self-dependency or a duplicate id.
 */
function resolvePhases(phases: Phase[], repos: KnownRepoName[]): { name: string; jobs: ResolvedPlanned[] }[] {
  const resolved = phases.map((p) => ({ name: p.name, jobs: p.jobs.map((j): ResolvedPlanned => ({ ...j, repoPath: null, problem: null })) }));
  const all = resolved.flatMap((p) => p.jobs);
  const count = new Map<string, number>();
  for (const j of all) count.set(j.id, (count.get(j.id) ?? 0) + 1);
  const addRepos = new Set(all.filter(isAddRepo).map((j) => j.repo.toLowerCase()));
  const folder = (path: string): string => (path.replace(/[\\/]+$/, '').split(/[\\/]/).pop() ?? '').toLowerCase();
  for (const j of all) {
    const problems: string[] = [];
    if ((count.get(j.id) ?? 0) > 1) problems.push(`the id ${j.id} is used more than once in this project`);
    const matches = repos.filter((r) => r.name.toLowerCase() === j.repo.toLowerCase() || folder(r.path) === j.repo.toLowerCase());
    const byName = matches.filter((r) => r.name.toLowerCase() === j.repo.toLowerCase());
    const hit = byName.length === 1 ? byName : matches;
    if (hit.length === 1 && hit[0]) j.repoPath = hit[0].path;
    // Not yet in repos.json is what an add-repo step is for, and its jobs wait on it.
    else if (hit.length === 0 && !addRepos.has(j.repo.toLowerCase())) problems.push(`no repo called ${j.repo} in repos.json`);
    else if (hit.length > 1) problems.push(`more than one repo in repos.json is called ${j.repo}`);
    for (const dep of j.dependsOn) {
      if (dep === j.id) problems.push('it depends on itself');
      else if (!count.has(dep)) problems.push(`it depends on ${dep}, which isn't in this project`);
    }
    j.problem = problems.length > 0 ? problems.join('; ') : null;
  }
  return resolved;
}

/** A planning job's plan.md, checked: the phase to add, and the goal it gives (needed for a new project). */
export interface PhasePlan {
  phase: Phase;
  goal: string | null;
}

/** The one fenced json block in plan.md, parsed as `{ "goal"?, "phase": { "name", "jobs" } }`, or why not. */
export function readPhasePlan(planMd: string): PhasePlan | string {
  const blocks = [...planMd.matchAll(/^[ \t]*```json[ \t]*\r?\n([\s\S]*?)^[ \t]*```[ \t]*$/gm)];
  if (blocks.length === 0) return 'plan.md has no ```json block with the phase';
  if (blocks.length > 1) return `plan.md has ${blocks.length} \`\`\`json blocks: keep exactly one, with the phase`;
  let raw: unknown;
  try {
    raw = JSON.parse(blocks[0]?.[1] ?? '');
  } catch (err) {
    return `the json block doesn't parse: ${message(err)}`;
  }
  if (!isObject(raw) || !isObject(raw.phase)) return 'the json block should be { "goal": …, "phase": { "name": …, "jobs": [ … ] } }';
  if (raw.goal !== undefined && !isText(raw.goal)) return '"goal" should be text';
  const phase = parsePhase(raw.phase, 'the phase');
  if (typeof phase === 'string') return phase;
  if (phase.jobs.length === 0) return 'the phase has no jobs';
  return { phase, goal: isText(raw.goal) ? raw.goal.trim() : null };
}

/**
 * plan.md checked against the project as it stands (`existing`, or null for a new project), with parseProject's rules
 * and more: no id the project already has, no phase name it already has, no dependency outside the project, no unknown
 * repo without an add-repo step, no loop, and a goal for a new project. Returns the plan, or why it can't be added.
 */
export function parsePhasePlan(planMd: string, existing: ResolvedProject | null, repos: KnownRepoName[]): PhasePlan | string {
  const plan = readPhasePlan(planMd);
  if (typeof plan === 'string') return plan;
  return checkPhasePlan(plan, existing, repos);
}

function checkPhasePlan(plan: PhasePlan, existing: ResolvedProject | null, repos: KnownRepoName[]): PhasePlan | string {
  if (existing === null && plan.goal === null) return 'a new project needs a "goal" beside the phase';
  const before = existing?.phases ?? [];
  if (before.some((p) => p.name.toLowerCase() === plan.phase.name.toLowerCase())) {
    return `${existing?.name} already has a phase called ${plan.phase.name}: give this one its own name`;
  }
  const taken = new Set(before.flatMap((p) => p.jobs.map((j) => j.id)));
  const clash = plan.phase.jobs.find((j) => taken.has(j.id));
  if (clash) return `${clash.id} is already a planned job in ${existing?.name}: give it a new id`;
  const resolved = resolvePhases([...before, plan.phase], repos);
  const mine = resolved[resolved.length - 1]?.jobs ?? [];
  const problem = mine.find((j) => j.problem !== null);
  if (problem) return `${problem.id}: ${problem.problem}`;
  const loop = findLoop(resolved.flatMap((p) => p.jobs));
  if (loop) return `the dependencies go round in a loop: ${loop.join(' → ')}`;
  return plan;
}

/** A dependency loop among the planned jobs, as the ids round it (first repeated last), or null. */
function findLoop(jobs: PlannedJob[]): string[] | null {
  const deps = new Map(jobs.map((j) => [j.id, j.dependsOn]));
  const done = new Set<string>();
  const visit = (id: string, path: string[]): string[] | null => {
    const at = path.indexOf(id);
    if (at !== -1) return [...path.slice(at), id];
    if (done.has(id)) return null;
    for (const dep of deps.get(id) ?? []) {
      const loop = visit(dep, [...path, id]);
      if (loop) return loop;
    }
    done.add(id);
    return null;
  };
  for (const j of jobs) {
    const loop = visit(j.id, []);
    if (loop) return loop;
  }
  return null;
}

/**
 * The project a plan is for, as it stands: found by name (case ignored), or null for a new one. But while any project
 * file doesn't load (Nick mid-edit, a trailing comma), a project not found may be in it: returns why, so the plan is
 * neither checked as a new project nor written to a second file for the same one.
 */
export function projectForPlan(dataDir: string, name: string, repos: KnownRepoName[]): ResolvedProject | null | string {
  const read = readProjects(dataDir, repos);
  const found = read.projects.find((p) => p.name.toLowerCase() === name.trim().toLowerCase());
  if (found) return found;
  if (read.errors.length === 0) return null;
  const what = read.errors.map((e) => `${e.file}: ${e.reason}`).join('; ');
  const one = read.errors.length === 1;
  return `${name.trim()} isn't among the projects, but ${one ? "a project file doesn't" : "some project files don't"} load (${what}): fix ${one ? 'it' : 'them'} first, as ${one ? 'it' : 'one'} may be ${name.trim()}`;
}

/** A project file's name for a new project: its name in lower case, letters and digits, dashes between. */
export function projectFileName(name: string): string {
  return `${name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'project'}.json`;
}

/**
 * Adds a planning job's approved phase to its project's file: the file whose name matches (case ignored), or a new
 * `<name>.json` with the plan's goal. The file is read and the plan checked again first, since it may have changed
 * since the gate; the new text goes to a temporary file in the folder, then over the old one, so nothing is ever
 * half-written. Run again once the phase is there (same name, same ids), it writes nothing. Throws with why.
 */
export function addPhase(dataDir: string, project: string, planMd: string, repos: KnownRepoName[]): { file: string; added: boolean } {
  const plan = readPhasePlan(planMd);
  if (typeof plan === 'string') throw new Error(plan);
  const dir = projectsDir(dataDir);
  mkdirSync(dir, { recursive: true });
  const found = findProjectFile(dir, project);
  if (found === null) {
    // Not found may only mean its file doesn't parse right now: never make a second file for the same project.
    const blocked = projectForPlan(dataDir, project, repos);
    if (typeof blocked === 'string') throw new Error(blocked);
    const file = projectFileName(project);
    if (existsSync(join(dir, file))) throw new Error(`${file} is already in the projects folder, for another project or one that doesn't load: rename one of them`);
    const checked = checkPhasePlan(plan, null, repos);
    if (typeof checked === 'string') throw new Error(checked);
    writeWhole(dir, file, { name: project.trim(), goal: checked.goal, phases: [toFilePhase(checked.phase)] }, repos);
    return { file, added: true };
  }
  const existing = parseProject(found.text, found.file, repos);
  if (typeof existing === 'string') throw new Error(`${found.file} doesn't load (${existing}): fix it first`);
  const same = existing.phases.find((p) => p.name.toLowerCase() === plan.phase.name.toLowerCase());
  if (same && sameIds(same.jobs, plan.phase.jobs)) return { file: found.file, added: false };
  const checked = checkPhasePlan(plan, existing, repos);
  if (typeof checked === 'string') throw new Error(checked);
  const raw = found.raw;
  writeWhole(dir, found.file, { ...raw, phases: [...(raw.phases as unknown[]), toFilePhase(checked.phase)] }, repos);
  return { file: found.file, added: true };
}

/**
 * New project: writes `<name>.json` as `{ name, goal, phases: [] }`, so the project exists before its first phase is
 * planned. Refuses a blank name or goal, a name a project already has (case ignored), any project file that doesn't
 * load (it may be that project), or a file name already taken. Written whole, as addPhase writes. Returns the file
 * name; throws with why.
 */
export function createProject(dataDir: string, name: string, goal: string, repos: KnownRepoName[]): string {
  const project = name.trim();
  const line = goal.replace(/\s+/g, ' ').trim();
  if (!project) throw new Error('Name the project.');
  if (!line) throw new Error('Give the project its goal, in one line.');
  const existing = projectForPlan(dataDir, project, repos);
  if (typeof existing === 'string') throw new Error(existing);
  if (existing !== null) throw new Error(takenName(existing.name));
  const dir = projectsDir(dataDir);
  mkdirSync(dir, { recursive: true });
  const file = projectFileName(project);
  if (existsSync(join(dir, file))) throw new Error(`${file} is already in the projects folder, for another project: give this one another name, or rename that file`);
  writeWhole(dir, file, { name: project, goal: line, phases: [] }, repos);
  return file;
}

/** What a move says back to the window: null once saved (or with nothing to do), why not, or a question to ask first. */
export type MoveAnswer = string | { ask: string } | null;

/**
 * A drag, Up or Down, or a rating change, saved to the project's file at once. The file is read afresh and the move
 * checked by `moveOf` against it and `jobs`; on a refusal or a question nothing is written. Once allowed, only the
 * moved job's object changes place in the raw JSON, and only its `moscow` is set, and only when its band changes, so
 * every other job, `dependsOn` and any field the app doesn't know stay as they were. Written whole, as addPhase writes.
 * Never starts a job.
 */
export function movePlanned(
  dataDir: string,
  project: string,
  plannedId: string,
  move: ProjectMove,
  jobs: Job[],
  confirmed: boolean,
  repos: KnownRepoName[],
): MoveAnswer {
  const dir = projectsDir(dataDir);
  const found = existsSync(dir) ? findProjectFile(dir, project) : null;
  if (!found) return `no project called ${project}`;
  const parsed = parseProject(found.text, found.file, repos);
  if (typeof parsed === 'string') return `${found.file} doesn't load (${parsed}): fix it first`;
  const planned = findPlanned(parsed, plannedId);
  if (!planned) return `${parsed.name} has no planned job ${plannedId}`;
  const why = unmovable(parsed, planned, jobs);
  if (why !== null) return why;
  const target: MoveTarget | null =
    'to' in move ? move.to : 'rate' in move ? rateTarget(parsed, plannedId, move.rate) : stepTarget(parsed, plannedId, move.step);
  // The rating it already has is nothing to do; a step past the very top or bottom says so.
  if (target === null) return 'step' in move ? `${plannedId} can't go further ${move.step}` : null;
  const outcome = moveOf(parsed, jobs, plannedId, target, confirmed);
  if ('refused' in outcome) return outcome.refused;
  if ('ask' in outcome) return { ask: outcome.ask };
  const { from, to, moscow } = outcome.ok;
  const phases = (found.raw.phases as Record<string, unknown>[]).map((p) => ({ ...p, jobs: [...(p.jobs as unknown[])] }));
  const [job] = phases[from.phase]?.jobs.splice(from.index, 1) ?? [];
  const changed = moscowOf(planned) !== moscow;
  phases[to.phase]?.jobs.splice(to.index, 0, changed ? { ...(job as object), moscow } : job);
  try {
    writeWhole(dir, found.file, { ...found.raw, phases }, repos);
  } catch (err) {
    return message(err);
  }
  return null;
}

/** An edit of one planned item: only the fields given change. Its rating is a move (`Projects.edit` sends `{ rate }`). */
export interface ItemEdit {
  request?: string;
  doneWhen?: string;
  dependsOn?: string[];
  moscow?: Moscow;
}

/**
 * An item's request, done when or dependencies changed in the project's file, as Add a job's checks hold a new one: the
 * file read afresh; refused, writing nothing, for an item that can't move (running, merged or done elsewhere, `unmovable`),
 * an add-repo step, a blank request or done when, or dependencies the project then resolves with a problem (unknown,
 * itself), a loop, or one placed after it in the working order (Won'ts aside). Only that item's three fields change;
 * every other job and field stays as written. Returns why not, or null once saved (`writeWhole` keeps a backup).
 */
export function editPlanned(
  dataDir: string,
  project: string,
  plannedId: string,
  edit: ItemEdit,
  jobs: Job[],
  repos: KnownRepoName[],
  confirmed = false,
): string | null {
  const dir = projectsDir(dataDir);
  const found = existsSync(dir) ? findProjectFile(dir, project) : null;
  if (!found) return `no project called ${project}`;
  const parsed = parseProject(found.text, found.file, repos);
  if (typeof parsed === 'string') return `${found.file} doesn't load (${parsed}): fix it first`;
  const planned = findPlanned(parsed, plannedId);
  if (!planned) return `${parsed.name} has no planned job ${plannedId}`;
  if (isAddRepo(planned)) return `${plannedId} is an Add a repo step: it has no request to edit`;
  const why = unmovable(parsed, planned, jobs);
  if (why !== null) return `${why}: it can't be edited`;
  const changes: Record<string, unknown> = {};
  if (edit.request !== undefined) {
    if (typeof edit.request !== 'string' || !edit.request.trim()) return `${plannedId}: write its request`;
    changes.request = edit.request.trim();
    const shape = requestShapeWhy(edit.request, confirmed);
    if (shape !== null) return `${plannedId}: ${shape}`;
  }
  if (edit.doneWhen !== undefined) {
    if (typeof edit.doneWhen !== 'string' || !edit.doneWhen.trim()) return `${plannedId}: write what done looks like`;
    changes.doneWhen = edit.doneWhen.trim();
  }
  if (edit.dependsOn !== undefined) {
    if (!Array.isArray(edit.dependsOn) || !edit.dependsOn.every((d) => typeof d === 'string')) return `${plannedId}: its dependencies are a list of item ids`;
    changes.dependsOn = [...new Set(edit.dependsOn.map((d) => d.trim()).filter(Boolean))];
  }
  if (Object.keys(changes).length === 0) return null;
  const phases = (found.raw.phases as Record<string, unknown>[]).map((p) => ({
    ...p,
    jobs: (p.jobs as Record<string, unknown>[]).map((j) => (j.id === plannedId ? { ...j, ...changes } : j)),
  }));
  const body = { ...found.raw, phases };
  const after = parseProject(`${JSON.stringify(body)}\n`, found.file, repos);
  if (typeof after === 'string') return after;
  const edited = findPlanned(after, plannedId);
  if (!edited) return `${parsed.name} has no planned job ${plannedId}`;
  if (edited.problem) return `${plannedId}: ${edited.problem}`;
  if (changes.dependsOn !== undefined) {
    const loop = loopThrough(after, plannedId);
    if (loop !== null) return `${plannedId} would depend on itself through ${loop}: that's a loop`;
    const order = inWorkingOrder(after.phases).map((j) => j.id);
    const later = edited.dependsOn.find((d) => {
      const dep = findPlanned(after, d);
      return dep !== null && moscowOf(dep) !== 'wont' && moscowOf(edited) !== 'wont' && order.indexOf(d) > order.indexOf(plannedId);
    });
    if (later !== undefined) return `${plannedId} would need ${later}, which comes after it in the plan: move one of them first`;
  }
  try {
    writeWhole(dir, found.file, body, repos);
  } catch (err) {
    return message(err);
  }
  return null;
}

/**
 * What the shape of a request says against adding or saving it: the escape-hatch wording with no follow-up (a refusal, always),
 * else a request naming several parts or asking for more than the size rule allows (a warning with the offer to split it,
 * which `confirmed` lets through). Null when it is fine. Only a request being added or edited is looked at, never a job.
 */
function requestShapeWhy(request: string, confirmed: boolean): string | null {
  return escapeHatchRefusal(request) ?? (confirmed ? null : splitWarning(request));
}

/** The first dependency through which `id` reaches itself again, or null. */
function loopThrough(project: ResolvedProject, id: string): string | null {
  const start = findPlanned(project, id);
  for (const first of start?.dependsOn ?? []) {
    const seen = new Set<string>();
    const stack = [first];
    while (stack.length > 0) {
      const at = stack.pop() ?? '';
      if (at === id) return first;
      if (seen.has(at)) continue;
      seen.add(at);
      stack.push(...(findPlanned(project, at)?.dependsOn ?? []));
    }
  }
  return null;
}

/**
 * Add a job (by hand, or ticked work items from Jira): the drafts saved into the project's file, into `phase` (an
 * existing phase by name, or a new one put last). The file and every project are read afresh, and nothing is written
 * unless every draft passes: a request, a repo and a done when; a ticket that is a key, in no project yet (case
 * ignored) and not twice in the batch, except as a further part (`part: true`) of a ticket this project already holds,
 * which is how one ticket is split across repos (a key already in this project is refused with "Add as part N?"); then the phase checks every planned job goes through (`parsePhase`), and as the
 * project resolves with them, no unknown repo (without an add-repo step) or dependency. Each takes the next free id
 * (`nextPlannedId`) and goes at its band's end in the phase (`bandEndIndex`), in the order given. Every other job and
 * field of the file stays as written; a draft's `ticket` is written only where it has one. Returns the new ids, or why
 * not. Never starts a job.
 */
export function addPlanned(
  dataDir: string,
  project: string,
  phase: string,
  drafts: PlannedDraft[],
  repos: KnownRepoName[],
  confirmed = false,
): { ids: string[] } | string {
  if (drafts.length === 0) return 'Nothing to add: tick a work item, or fill in the job.';
  const dir = projectsDir(dataDir);
  const found = existsSync(dir) ? findProjectFile(dir, project) : null;
  if (!found) return `no project called ${project}`;
  const parsed = parseProject(found.text, found.file, repos);
  if (typeof parsed === 'string') return `${found.file} doesn't load (${parsed}): fix it first`;
  const phaseName = phase.trim();
  if (!phaseName) return 'Pick the phase, or name a new one.';
  const atPhase = parsed.phases.findIndex((p) => p.name === phaseName);
  const sameButCase = parsed.phases.find((p) => p.name.toLowerCase() === phaseName.toLowerCase());
  if (atPhase === -1 && sameButCase) return `${parsed.name} already has a phase called ${sameButCase.name}: pick it`;

  const everywhere = readProjects(dataDir, repos).projects;
  const tickets: string[] = [];
  /** Tickets in this batch added as parts. */
  const partTickets = new Set<string>();
  /** NEURO task ids in this batch, lower case. */
  const neuroTasks = new Set<string>();
  const raws: Record<string, unknown>[] = [];
  const taken: string[] = [];
  for (const draft of drafts) {
    const ticket = typeof draft.ticket === 'string' ? draft.ticket.trim().toUpperCase() : null;
    const label = ticket ?? 'The job';
    if (ticket !== null) {
      if (!WORK_ITEM_KEY.test(ticket)) return `${draft.ticket} isn't a work item key, like ND-123`;
      const home = ticketHome(everywhere, ticket);
      const here = home !== null && home.project.toLowerCase() === parsed.name.toLowerCase();
      if (draft.part === true) {
        // A further part: only of a ticket this project already holds (its first part is added without `part`).
        if (home === null) return `${ticket} isn't in ${parsed.name} yet: add its first part without 'Add as part'`;
        if (!here) return ticketHomeLine(ticket, home);
        // Twice in one batch is allowed only as parts, both of them.
        if (tickets.includes(ticket) && !partTickets.has(ticket)) return `${ticket} is ticked twice`;
        partTickets.add(ticket);
      } else {
        if (home) {
          const held = everywhere.find((p) => p.name === home.project);
          return here && held ? partAsk(ticket, home, ticketPartIds(held, ticket).length + 1) : ticketHomeLine(ticket, home);
        }
        if (tickets.includes(ticket)) return `${ticket} is ticked twice`;
      }
      tickets.push(ticket);
    }
    // A job added from a NEURO task (the phone's add-job): a task already in any project, or twice in the batch, is refused.
    let neuroTask: { id: string; title: string } | null = null;
    if (draft.neuroTask !== undefined) {
      const task = neuroTaskOf(draft.neuroTask);
      if (typeof task === 'string') return task;
      const home = neuroTaskHome(everywhere, task.id);
      if (home) return neuroTaskLine(task.id, home);
      if (neuroTasks.has(task.id.toLowerCase())) return `NEURO task ${task.id} is added twice`;
      neuroTasks.add(task.id.toLowerCase());
      neuroTask = task;
    }
    if (typeof draft.request !== 'string' || !draft.request.trim()) return `${label}: write its request`;
    if (typeof draft.repo !== 'string' || !draft.repo.trim()) return `${label}: pick its repo`;
    if (typeof draft.doneWhen !== 'string' || !draft.doneWhen.trim()) {
      return ticket ? `${ticket} has no acceptance criteria: write what done looks like` : 'The job: write what done looks like';
    }
    if (!isMoscow(draft.moscow)) return `${label}: its rating is Must, Should, Could or Won't`;
    const shape = requestShapeWhy(draft.request, confirmed);
    if (shape !== null) return `${label}: ${shape}`;
    const deps = Array.isArray(draft.dependsOn) ? draft.dependsOn : [];
    const id = nextPlannedId(parsed, phaseName, taken);
    taken.push(id);
    raws.push({
      id,
      request: draft.request.trim(),
      repo: draft.repo.trim(),
      dependsOn: deps.map((d) => String(d).trim()),
      doneWhen: draft.doneWhen.trim(),
      moscow: draft.moscow,
      ...(ticket !== null ? { ticket } : {}),
      ...(neuroTask !== null ? { neuroTask } : {}),
    });
  }
  // The same shape checks as a planned phase's, before anything is placed.
  const shape = parsePhase({ name: phaseName, jobs: raws }, `the new ${raws.length === 1 ? 'job' : 'jobs'}`);
  if (typeof shape === 'string') return shape;

  const phases: Record<string, unknown>[] = (found.raw.phases as Record<string, unknown>[]).map((p) => ({ ...p, jobs: [...(p.jobs as unknown[])] }));
  let list: unknown[];
  if (atPhase === -1) {
    list = [];
    phases.push({ name: phaseName, jobs: list });
  } else {
    list = (phases[atPhase]?.jobs as unknown[] | undefined) ?? [];
  }
  for (const raw of raws) list.splice(bandEndIndex(list as { moscow?: Moscow }[], raw.moscow as Moscow), 0, raw);
  const body = { ...found.raw, phases };

  // As the project resolves with them: a new job's unknown repo or dependency is refused, named by its key or id.
  const after = parseProject(`${JSON.stringify(body)}\n`, found.file, repos);
  if (typeof after === 'string') return after;
  for (const raw of raws) {
    const planned = findPlanned(after, String(raw.id));
    if (planned?.problem) return `${String(raw.ticket ?? raw.id)}: ${planned.problem}`;
  }
  try {
    writeWhole(dir, found.file, body, repos);
  } catch (err) {
    return message(err);
  }
  return { ids: taken };
}

/**
 * Keeps a Jira search for the project (`"search": { "name", "jql" }` in its file), or with null drops it. Every other
 * part of the file stays as written. Returns why not, or null.
 */
export function setSearch(dataDir: string, project: string, search: SavedSearch | null, repos: KnownRepoName[]): string | null {
  const dir = projectsDir(dataDir);
  const found = existsSync(dir) ? findProjectFile(dir, project) : null;
  if (!found) return `no project called ${project}`;
  const parsed = parseProject(found.text, found.file, repos);
  if (typeof parsed === 'string') return `${found.file} doesn't load (${parsed}): fix it first`;
  if (search === null) {
    if (!('search' in found.raw)) return null;
    const rest = { ...found.raw };
    delete rest.search;
    return tryWrite(dir, found.file, rest, repos);
  }
  if (!isText(search.name) || !isText(search.jql)) return 'A kept search needs a name and its JQL.';
  return tryWrite(dir, found.file, { ...found.raw, search: { name: search.name.trim(), jql: search.jql.trim() } }, repos);
}

function tryWrite(dir: string, file: string, body: object, repos: KnownRepoName[]): string | null {
  try {
    writeWhole(dir, file, body, repos);
    return null;
  } catch (err) {
    return message(err);
  }
}

function sameIds(a: PlannedJob[], b: PlannedJob[]): boolean {
  const ids = (l: PlannedJob[]): string => l.map((j) => j.id).sort().join('\n');
  return ids(a) === ids(b);
}

/** The project file whose `name` is `project` (case ignored), with its text and JSON, or null. */
function findProjectFile(dir: string, project: string): { file: string; text: string; raw: Record<string, unknown> } | null {
  const want = project.trim().toLowerCase();
  for (const file of readdirSync(dir).filter((f) => f.toLowerCase().endsWith('.json')).sort()) {
    const text = readFileSync(join(dir, file), 'utf8');
    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch {
      continue;
    }
    if (isObject(raw) && typeof raw.name === 'string' && raw.name.trim().toLowerCase() === want) return { file, text, raw };
  }
  return null;
}

/** A phase as the file has it: the optional fields only where set. */
function toFilePhase(phase: Phase): Phase {
  return { name: phase.name, jobs: phase.jobs.map((j) => ({ ...j })) };
}

/**
 * Writes the project file whole: checked as the app will read it, the old one copied to <data>/backups/projects/
 * first (`backupFile`), then to a temporary file, then over the old one.
 */
function writeWhole(dir: string, file: string, body: object, repos: KnownRepoName[]): void {
  const text = `${JSON.stringify(body, null, 2)}\n`;
  const check = parseProject(text, file, repos);
  if (typeof check === 'string') throw new Error(`the new ${file} wouldn't load: ${check}`);
  backupFile(join(dir, file), join(dir, '..', 'backups', 'projects'));
  // Not .json, so a read meanwhile never takes it for a project.
  const tmp = join(dir, `.${file}.${randomBytes(4).toString('hex')}.tmp`);
  writeFileSync(tmp, text);
  try {
    renameSync(tmp, join(dir, file));
  } catch (err) {
    rmSync(tmp, { force: true });
    throw err;
  }
}

/**
 * Calls `onChange` whenever a file in `<data>/projects/` is written, added or removed. Makes the folder if it isn't
 * there, so there is something to watch. If the watch can't start or fails later it stops quietly: the window also
 * rereads on focus. Returns a function that closes the watch.
 */
export function watchProjects(dataDir: string, onChange: () => void): () => void {
  let closed = false;
  let watcher: ReturnType<typeof watch>;
  try {
    mkdirSync(projectsDir(dataDir), { recursive: true });
    watcher = watch(projectsDir(dataDir), { persistent: true }, () => {
      if (!closed) onChange();
    });
  } catch {
    return () => {};
  }
  const close = (): void => {
    if (closed) return;
    closed = true;
    watcher.close();
  };
  watcher.on('error', close);
  return close;
}

/** What the window and `ctl project` show. */
export interface ProjectsView {
  projects: ProjectView[];
  errors: ProjectFileError[];
}

/** A new job for a planned job: a build job in its repo, its request with its done-when, linked to it. */
export type AddJob = (input: Omit<NewJob, 'baseBranch'>) => Promise<Job>;

export interface ProjectsOptions {
  dataDir: string;
  store: Store;
  /** The runner's `add`. The only thing keep going does: it never answers a gate. */
  add: AddJob;
  /** The repos in repos.json. Default: read it, with none while it doesn't parse. */
  repos?: () => KnownRepoName[];
  now?: () => Date;
  onChange?: () => void;
  newId?: () => string;
  /**
   * A restart holds the queue (the runner's `restartHeld`): keep going adds nothing meanwhile, and looks again once the
   * hold ends (the runner's `onHoldEnded`). Nick's own Start still adds its job, queued until the restart.
   */
  held?: () => boolean;
  /** Where a queued start that was dropped is logged (the app's relaunch log). Default: nowhere. */
  log?: (line: string) => void;
}

/** What Start did: refused (a true refusal), queued behind a busy repo, or started (its job is added). */
export type StartAnswer = { refused: string } | { queued: true; behind: string } | { started: true };

/** Where Up or Down, a drag, or a place moves a queued start. A key is another queued start. */
export type QueueMove = 'up' | 'down' | { before: { project: string; plannedId: string } } | { index: number };

/** A queue move as the window sent it, checked: 'up', 'down', `{ before: { project, plannedId } }` or `{ index }`; null if it isn't one. */
export function parseQueueMove(move: unknown): QueueMove | null {
  if (move === 'up' || move === 'down') return move;
  if (typeof move !== 'object' || move === null) return null;
  const m = move as { before?: { project?: unknown; plannedId?: unknown }; index?: unknown };
  if (m.before && typeof m.before.project === 'string' && typeof m.before.plannedId === 'string') {
    return { before: { project: m.before.project, plannedId: m.before.plannedId } };
  }
  return typeof m.index === 'number' && Number.isFinite(m.index) ? { index: m.index } : null;
}

export class Projects {
  /** Starts called and not yet saved, by hand or by keep going: none of these starts again, nor another on its repo. */
  private readonly inFlight: InFlight[] = [];
  /** Why keep going's start of a planned job failed, by skipKey. Keep going doesn't try it again until Nick does. */
  private readonly errors = new Map<string, string>();
  /** Why a queued start was dropped, by skipKey, kept (in memory only) until Nick starts or queues that job again. */
  private readonly queueNotes = new Map<string, string>();
  /** Partial jobs whose Add follow-up is being made: a second press meanwhile adds nothing. */
  private readonly following = new Set<string>();
  private pending: Promise<void> | null = null;
  private stopped = false;

  constructor(private readonly opts: ProjectsOptions) {}

  private now(): Date {
    return this.opts.now?.() ?? new Date();
  }

  /** The repos in repos.json, or none while it doesn't parse. */
  private repos(): KnownRepoName[] {
    try {
      return this.opts.repos?.() ?? knownRepos(this.opts.dataDir);
    } catch {
      return [];
    }
  }

  private read(): ProjectsRead {
    return readProjects(this.opts.dataDir, this.repos());
  }

  private skipped(): Set<string> {
    return skippedKeys(this.opts.store.dismissals(), this.now());
  }

  private find(name: string, read = this.read()): ResolvedProject | null {
    return read.projects.find((p) => p.name === name) ?? read.projects.find((p) => p.name.toLowerCase() === name.trim().toLowerCase()) ?? null;
  }

  views(): ProjectsView {
    const read = this.read();
    const jobs = this.opts.store.allJobs();
    const skipped = this.skipped();
    const extras = this.extras();
    return {
      projects: read.projects.map((p) => viewOf(p, jobs, skipped, this.opts.store.keepGoing(p.name), this.errors, extras)),
      errors: read.errors,
    };
  }

  /** The queue, its notes and the starts in flight, for the views. */
  private extras(): ViewExtras {
    return { queue: this.opts.store.queuedStarts(), notes: this.queueNotes, inFlight: this.inFlight };
  }

  /**
   * `ctl goals`: one line per goal in rank order, from the notes, the projects and the jobs as they are now. It only
   * reads: it writes nothing and adds no job.
   */
  goalsText(): string {
    const { view, dir, note } = this.goalsView();
    return [goalsLines(view, dir), ...(note !== null ? [`note: ${note}`] : [])].join('\n');
  }

  /** The goals as they stand now (notes read fresh, the projects and jobs as they are), for `ctl goals` and the Goals screens. Reads only. */
  goalsView(jobs: Job[] = this.opts.store.allJobs()): { view: GoalsView; dir: string; note: string | null } {
    const { dir, note } = goalsDirOf(this.opts.dataDir);
    return { view: goalsOf(readGoals(dir), this.read().projects, jobs, this.skipped()), dir, note };
  }

  /** One project's view, by its name (case ignored), or null. */
  view(name: string): ProjectView | null {
    const project = this.find(name);
    if (!project) return null;
    return viewOf(project, this.opts.store.allJobs(), this.skipped(), this.opts.store.keepGoing(project.name), this.errors, this.extras());
  }

  /**
   * Nick's Start (or Start anyway, or Start again): the one path the window, Up next, the phone and `ctl start` share.
   * It refuses only for what waiting can't cure (`startRefusal`: no such job, done elsewhere, Add a repo, no repo, a
   * problem, running, merged, already starting). A busy repo (a job not in Done on it, or a start in flight) queues the
   * start: a stored request that runs when the repo frees, whatever keep going's switch says, and holds nothing itself.
   * Otherwise the dependency check and the add, as ever.
   */
  async startRequest(name: string, plannedId: string, anyway: boolean): Promise<StartAnswer> {
    const project = this.find(name);
    if (!project) return { refused: `no project called ${name}` };
    if (this.inFlight.some((f) => f.project === project.name && f.plannedId === plannedId)) return { refused: `${plannedId} is already starting` };
    const jobs = this.opts.store.allJobs();
    const refused = startRefusal(project, plannedId, jobs);
    if (refused !== null) return { refused };
    const planned = findPlanned(project, plannedId);
    if (!planned || planned.repoPath === null) return { refused: `${project.name} has no planned job ${plannedId}` };
    const key = skipKey(project.name, plannedId);
    const behind = busyRepoJob(jobs, planned.repoPath, this.inFlight);
    if (behind !== null) {
      const queue = this.opts.store.queuedStarts();
      const was = queue.some((e) => queueKey(e) === key);
      this.opts.store.queueStart({ project: project.name, plannedId, anyway, at: this.now().toISOString(), wont: moscowOf(planned) === 'wont' });
      // A new entry goes where the working order puts it among its project's entries; one already queued keeps its place.
      if (!was) {
        const order = queue.map((e) => ({ project: e.project, plannedId: e.plannedId }));
        order.splice(queueInsertIndex(queue, project, plannedId), 0, { project: project.name, plannedId });
        this.opts.store.setQueueOrder(order);
      }
      this.queueNotes.delete(key);
      this.opts.onChange?.();
      return { queued: true, behind };
    }
    const why = canStart(project, plannedId, jobs, anyway, this.inFlight);
    if (why !== null) return { refused: why };
    // Started now: a stale queued entry for it (queued, then its repo freed while it waited on a dependency) is spent.
    this.opts.store.unqueueStart(project.name, plannedId);
    this.queueNotes.delete(key);
    const failed = await this.launch(project, planned);
    return failed === null ? { started: true } : { refused: failed };
  }

  /** `startRequest` as the window's and the phone's calls take it: why not, or null (started or queued). */
  async start(name: string, plannedId: string, anyway: boolean): Promise<string | null> {
    const said = await this.startRequest(name, plannedId, anyway);
    return 'refused' in said ? said.refused : null;
  }

  /** Take it off the queue. Returns why not, or null once it is off. */
  unqueue(name: string, plannedId: string): string | null {
    const project = this.find(name);
    // A queued start whose project is gone can still be taken off, by the name it was queued under.
    if (!this.opts.store.unqueueStart(project?.name ?? name, plannedId)) return project ? `${plannedId} is not queued` : `no project called ${name}`;
    this.opts.onChange?.();
    return null;
  }

  /**
   * Moves a queued start: Up or Down past the nearest queued start on the same repo (only the order on one repo changes
   * which runs first; with none, one place along the queue), before another queued start (a drag), or to a place.
   * Returns why not, or null.
   */
  moveQueued(name: string, plannedId: string, to: QueueMove): string | null {
    const project = this.find(name)?.name ?? name;
    const queue = this.opts.store.queuedStarts();
    const at = queue.findIndex((e) => e.project === project && e.plannedId === plannedId);
    if (at === -1) return `${plannedId} is not queued`;
    const read = this.read();
    const repoOf = (e: QueuedStart): string | null => {
      const owner = read.projects.find((p) => p.name === e.project);
      const planned = owner ? findPlanned(owner, e.plannedId) : null;
      return planned?.repoPath ? repoKeyOf(planned.repoPath) : null;
    };
    const keys = queue.map((e) => ({ project: e.project, plannedId: e.plannedId }));
    const [moved] = keys.splice(at, 1);
    if (!moved) return `${plannedId} is not queued`;
    let place: number;
    if (to === 'up' || to === 'down') {
      const step = to === 'up' ? -1 : 1;
      const mine = repoOf(queue[at]!);
      let next = at + step;
      for (let i = at + step; i >= 0 && i < queue.length; i += step) {
        if (mine !== null && repoOf(queue[i]!) === mine) {
          next = i;
          break;
        }
      }
      if (next < 0 || next >= queue.length) return null; // already first (or last)
      place = next;
    } else if ('before' in to) {
      const target = keys.findIndex((k) => k.project === to.before.project && k.plannedId === to.before.plannedId);
      if (target === -1) return `${to.before.plannedId} is not queued`;
      place = target;
    } else {
      place = Math.max(0, Math.min(keys.length, Math.trunc(to.index)));
    }
    keys.splice(place, 0, moved);
    this.opts.store.setQueueOrder(keys);
    this.opts.onChange?.();
    return null;
  }

  /**
   * The queued starts in the order they will run, each with its planned job's title, repo and what holds it. For
   * `ctl queue`, the Up next area and the board's To do. It only reads.
   */
  queueView(): QueueEntryView[] {
    const read = this.read();
    const jobs = this.opts.store.allJobs();
    return this.opts.store.queuedStarts().flatMap((e, i) => {
      const project = read.projects.find((p) => p.name === e.project) ?? null;
      const view = queueEntryView(project, e, jobs, this.inFlight, i + 1, (planned) => {
        const parts = planned.ticket !== undefined && project ? ticketPartIds(project, planned.ticket) : [];
        return plannedTitle({
          request: planned.request,
          repo: planned.repo,
          kind: isAddRepo(planned) ? 'add-repo' : 'job',
          ticket: planned.ticket,
          part: parts.length >= 2 ? { n: parts.indexOf(planned.id) + 1, of: parts.length } : undefined,
        });
      });
      return view ? [view] : [];
    });
  }

  /** Hides an offer for 24 hours, as Up next's Skip does. Keep going doesn't start it meanwhile. */
  skip(name: string, plannedId: string): string | null {
    const project = this.find(name);
    if (!project) return `no project called ${name}`;
    if (!findPlanned(project, plannedId)) return `${project.name} has no planned job ${plannedId}`;
    const now = this.now();
    this.opts.store.dismiss({ key: skipKey(project.name, plannedId), kind: 'skip', until: skipUntil(now) }, now.toISOString());
    this.opts.onChange?.();
    return null;
  }

  /**
   * A drag, Up or Down, or a rating change on the project screen, saved to the file at once (`movePlanned`). Returns
   * null once saved, why not, or `{ ask }` for Nick's yes, sent again `confirmed`. It never adds a job itself: keep
   * going's usual pass after a change may start what the new order offers, as after any edit of the file.
   */
  move(name: string, plannedId: string, move: ProjectMove, confirmed: boolean): MoveAnswer {
    const project = this.find(name);
    if (!project) return `no project called ${name}`;
    let said: MoveAnswer;
    try {
      said = movePlanned(this.opts.dataDir, project.name, plannedId, move, this.opts.store.allJobs(), confirmed, this.repos());
    } catch (err) {
      return message(err);
    }
    if (said === null) this.opts.onChange?.();
    return said;
  }

  /**
   * Edit an item (`editPlanned`): its request, done when and dependencies, then its rating as the rating button moves it
   * (`move` with `{ rate }`, so a rating change asks and refuses exactly as the window's does). Returns null once saved,
   * why not, or `{ ask }` for the rating, sent again `confirmed`. Never starts a job.
   */
  edit(name: string, plannedId: string, edit: ItemEdit, confirmed: boolean): MoveAnswer {
    const project = this.find(name);
    if (!project) return `no project called ${name}`;
    if (edit.moscow !== undefined && !isMoscow(edit.moscow)) return 'its rating is must, should, could or wont';
    let said: string | null;
    try {
      said = editPlanned(this.opts.dataDir, project.name, plannedId, edit, this.opts.store.allJobs(), this.repos(), confirmed);
    } catch (err) {
      return message(err);
    }
    if (said !== null) return said;
    this.opts.onChange?.();
    return edit.moscow === undefined ? null : this.move(project.name, plannedId, { rate: edit.moscow }, confirmed);
  }

  /**
   * Add a job, by hand or from Jira: the drafts saved into `phase` of the project's file (`addPlanned`). Returns why
   * not, or null once saved. It never starts a job itself: keep going's usual pass after a change may offer or start
   * it, as after any edit of the file. `onAdded` is given the new planned ids once saved (the phone's add-job wants its id).
   */
  add(name: string, phase: string, drafts: PlannedDraft[], onAdded?: (ids: string[]) => void, confirmed = false): string | null {
    const project = this.find(name);
    if (!project) return `no project called ${name}`;
    let said: { ids: string[] } | string;
    try {
      said = addPlanned(this.opts.dataDir, project.name, phase, drafts, this.repos(), confirmed);
    } catch (err) {
      return message(err);
    }
    if (typeof said === 'string') return said;
    onAdded?.(said.ids);
    this.opts.onChange?.();
    return null;
  }

  /**
   * Add follow-up on a Partial job: ONE planned item in the same project and phase for what the job left undone. Repo and band are
   * the job's planned item's; the request quotes the unmet Done-when items and the PR number; it depends on the Partial job; and it
   * is only added, so it is offered and never started here (keep going's usual pass may offer it, as after any edit of the file).
   * Refused for a job that is not Partial, already decided, or in no project. The caller records the decision on the job
   * (`FollowUpAdded`) from the id returned, so a second press finds it decided and adds nothing.
   */
  addFollowUp(jobId: string): { id: string; project: string } | { refused: string } {
    const job = this.opts.store.getJob(jobId);
    if (!job) return { refused: `no job ${jobId}` };
    const d = job.delivery ?? null;
    if (d === null || !isPartial(d)) return { refused: `${jobId} is not Partial: it delivered everything its Done-when asked for` };
    if (isDecided(d)) return { refused: `${jobId} was already decided: ${decisionLine(d.decision as DeliveryDecision)}` };
    if (!partialHeld(job)) return { refused: `${jobId} is not at its PR or merged, so there is nothing to follow up yet` };
    if (!job.project) return { refused: `${jobId} is in no project, so there is nowhere to add a follow-up: accept it as complete, or start the rest as a new job` };
    if (this.following.has(jobId)) return { refused: `a follow-up for ${jobId} is already being added` };
    const view = this.view(job.project.project);
    const phase = view?.phases.find((p) => p.jobs.some((j) => j.id === job.project?.plannedId));
    const planned = phase?.jobs.find((j) => j.id === job.project?.plannedId);
    if (!view || !phase || !planned) return { refused: `${job.project.project} has no planned job ${job.project.plannedId} any more` };
    this.following.add(jobId);
    try {
      const { request, doneWhen } = followUpOf({ plannedId: planned.id, jobId, prNumber: job.prUrl === null ? null : prNumberOf(job.prUrl) }, d);
      let id: string | undefined;
      const said = this.add(view.name, phase.name, [{ request, repo: planned.repo, doneWhen, moscow: planned.moscow, dependsOn: [planned.id] }], (ids) => (id = ids[0]), true);
      if (said !== null) return { refused: said };
      return id === undefined ? { refused: `${view.name}: the follow-up was not added` } : { id, project: view.name };
    } finally {
      this.following.delete(jobId);
    }
  }

  /** Keeps a Jira search for the project, or with null drops it (`setSearch`). Returns why not, or null. */
  setSearch(name: string, search: SavedSearch | null): string | null {
    const project = this.find(name);
    if (!project) return `no project called ${name}`;
    let said: string | null;
    try {
      said = setSearch(this.opts.dataDir, project.name, search, this.repos());
    } catch (err) {
      return message(err);
    }
    if (said === null) this.opts.onChange?.();
    return said;
  }

  /** Nick's keep going switch, from the window or his tap on the phone (both `windowActions`). Turning it on starts what is offered at once. */
  setKeepGoing(name: string, on: boolean): string | null {
    const project = this.find(name);
    if (!project) return `no project called ${name}`;
    this.opts.store.setKeepGoing(project.name, on, this.now().toISOString());
    this.opts.onChange?.();
    if (on) void this.tick();
    return null;
  }

  /**
   * New project's Plan the first phase: checks the brief (`isFile`) before writing anything, then writes the project
   * file with no phases and sets its keep going off (an old project of that name may have left it on), then adds the
   * planning job. If the add fails the
   * project stays, to be planned from Open project, and why is returned. Returns why not, or null.
   */
  async createAndPlan(name: string, goal: string, brief: string, note: string, isFile: (path: string) => boolean): Promise<string | null> {
    const input = planPhaseJobOf(name, brief, note, this.opts.newId);
    if (typeof input === 'string') return input;
    if (!goal.trim()) return 'Give the project its goal, in one line.';
    if (!isFile(input.planning.brief)) return noBrief(input.planning.brief);
    try {
      createProject(this.opts.dataDir, input.planning.project, goal, this.repos());
    } catch (err) {
      return message(err);
    }
    // The switch is kept by name and outlives a removed project file: a new project with an old name starts off all
    // the same. Only once the file is written, so a refused name never turns off an existing project's switch.
    this.opts.store.setKeepGoing(input.planning.project, false, this.now().toISOString());
    this.opts.onChange?.();
    try {
      await this.opts.add(input);
      return null;
    } catch (err) {
      return `${input.planning.project} is made, but its planning job didn't start: ${message(err)}. Plan it from Open project.`;
    }
  }

  /** Open project's Plan the next phase: a planning job for a project that exists. Writes no file. Returns why not, or null. */
  async planNext(name: string, brief: string, note: string, isFile: (path: string) => boolean): Promise<string | null> {
    const project = this.find(name);
    if (!project) return `no project called ${name}`;
    const input = planPhaseJobOf(project.name, brief, note, this.opts.newId);
    if (typeof input === 'string') return input;
    if (!isFile(input.planning.brief)) return noBrief(input.planning.brief);
    try {
      await this.opts.add(input);
      return null;
    } catch (err) {
      return message(err);
    }
  }

  /** Ends keep going: nothing more is started (the app is quitting). */
  stop(): void {
    this.stopped = true;
  }

  /**
   * Keep going's pass: starts the offered jobs of projects whose switch is on, at most one per repo. Deferred, so it
   * never runs inside the runner's dispatch; calls made before it runs share it. Resolves once its starts settle.
   */
  tick(): Promise<void> {
    if (this.stopped) return Promise.resolve();
    this.pending ??= new Promise<void>((resolve) => setImmediate(resolve)).then(() => {
      this.pending = null;
      return this.pass();
    });
    return this.pending;
  }

  /**
   * The queued starts that begin this pass, after keep going's own picks (which take their repos first). Dropped
   * entries leave the queue with a note and a log line; an entry keep going started itself leaves it quietly. It leaves
   * the queue nothing to do while repos.json or a project file doesn't read: a half-saved file must not empty it.
   */
  private queuedPicks(read: ProjectsRead, jobs: Job[], picks: { project: ResolvedProject; planned: ResolvedPlanned }[]): { project: ResolvedProject; planned: ResolvedPlanned }[] {
    const store = this.opts.store;
    const queue = store.queuedStarts();
    if (queue.length === 0) return [];
    try {
      // `repos()` hides a repos.json that doesn't parse as no repos: that would read as every repo gone.
      if (this.opts.repos === undefined) knownRepos(this.opts.dataDir);
      else this.opts.repos();
    } catch {
      return [];
    }
    const flying = new Set(picks.map((p) => skipKey(p.project.name, p.planned.id)));
    const settled = queue.filter((e) => {
      if (flying.has(queueKey(e))) {
        store.unqueueStart(e.project, e.plannedId);
        return false;
      }
      return read.errors.length === 0 || read.projects.some((p) => p.name === e.project);
    });
    const taken = new Set(picks.flatMap((p) => (p.planned.repoPath !== null ? [repoKeyOf(p.planned.repoPath)] : [])));
    const { start, drop } = queuedToStart(settled, read.projects, jobs, this.inFlight, taken);
    for (const { entry, why } of drop) {
      store.unqueueStart(entry.project, entry.plannedId);
      this.queueNotes.set(queueKey(entry), `Taken off the queue: ${why}`);
      this.opts.log?.(`${this.now().toISOString()}  queued start ${entry.project}/${entry.plannedId} taken off the queue: ${why}`);
    }
    if (drop.length > 0) this.opts.onChange?.();
    return start.flatMap((entry) => {
      const project = read.projects.find((p) => p.name === entry.project);
      const planned = project ? findPlanned(project, entry.plannedId) : null;
      if (!project || !planned) return [];
      // Out of the queue before its job is added, so a pass that runs meanwhile can't start it twice.
      store.unqueueStart(entry.project, entry.plannedId);
      this.queueNotes.delete(queueKey(entry));
      return [{ project, planned }];
    });
  }

  private async pass(): Promise<void> {
    if (this.stopped) return;
    let picks: { project: ResolvedProject; planned: ResolvedPlanned }[];
    try {
      // "No queued job starts meanwhile" holds for keep going too: it starts nothing until after the restart.
      if (this.opts.held?.() === true) return;
      const read = this.read();
      const jobs = this.opts.store.allJobs();
      const skipped = this.skipped();
      // Goal rank first: the goals are read fresh on each pass, and a folder that won't read means no ranking, never a failed pass.
      let goalRank: ((project: string, plannedId: string) => number) | undefined;
      try {
        goalRank = goalsOf(readGoals(goalsDirOf(this.opts.dataDir).dir), read.projects, jobs, skipped).goalRank;
      } catch {
        goalRank = undefined;
      }
      picks = toAutoStart(
        read.projects,
        jobs,
        skipped,
        (name) => this.opts.store.keepGoing(name),
        this.inFlight,
        new Set(this.errors.keys()),
        goalRank,
      );
      // Nick's queued starts go whatever keep going's switch says, after keep going's picks (which took their repos).
      picks = [...picks, ...this.queuedPicks(read, jobs, picks)];
    } catch {
      return; // the store closed under it (quitting): nothing to start
    }
    // Every pick is marked in flight before the first add is awaited, so a pass that starts meanwhile skips them.
    await Promise.all(picks.map(({ project, planned }) => this.launch(project, planned)));
  }

  /** Adds the planned job's job, marked in flight until it is saved. Returns why it failed, or null. */
  private async launch(project: ResolvedProject, planned: ResolvedPlanned): Promise<string | null> {
    const key = skipKey(project.name, planned.id);
    if (isAddRepo(planned)) return `${planned.id} is Add a repo: it is Nick's, never started as a job`;
    if (planned.repoPath === null) return `${planned.id} has no repo`;
    const flight: InFlight = { project: project.name, plannedId: planned.id, repoPath: planned.repoPath };
    this.inFlight.push(flight);
    // Its questions are asked now it is reached, never before: the job waits on them, so nothing runs until answered.
    const question = plannedQuestion(planned);
    // A planned job with a ticket is a ticket job on it, as one started from the box: the machine proposes its Jira
    // writes (claim, PR, merged) from `ticketKey`, each on its own card. Titled as a box ticket job is.
    const ticket = planned.ticket ?? null;
    const firstLine = planned.request.split(/\r?\n/).find((l) => l.trim() !== '') ?? '';
    // One of a ticket's parts is titled "ND-123, part 1 of 2 · <first line>", so its cards say which part it is.
    const parts = ticket !== null ? ticketPartIds(project, ticket) : [];
    const label = ticket !== null && parts.length >= 2 ? partLabel(ticket, { n: parts.indexOf(planned.id) + 1, of: parts.length }) : ticket;
    try {
      await this.opts.add({
        id: this.opts.newId?.() ?? `job-${randomBytes(3).toString('hex')}`,
        request: plannedRequest(planned),
        kind: ticket !== null ? 'ticket' : 'build',
        ticketKey: ticket,
        ...(label !== null ? { title: ticketTitle(label, firstLine) } : {}),
        repoPath: planned.repoPath,
        project: { project: project.name, plannedId: planned.id },
        ...(planned.hard === true ? { hard: true } : {}),
        ...(project.bypassHandoff === true ? { sizeBypass: true } : {}),
        ...(plannedIsLean(planned, project) ? { lean: true } : {}),
        ...(question !== null ? { waiting: { kind: 'question' as const, text: question } } : {}),
      });
      this.errors.delete(key);
      return null;
    } catch (err) {
      this.errors.set(key, message(err));
      return message(err);
    } finally {
      this.inFlight.splice(this.inFlight.indexOf(flight), 1);
      this.opts.onChange?.();
    }
  }
}

/** The brief path names no file. */
export function noBrief(path: string): string {
  return `There's no file at ${path}.`;
}

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
