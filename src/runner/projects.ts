// Projects: the project files in <data>/projects/ (one JSON file per project), and keep going, which starts offered
// planned jobs by itself while Nick's switch for that project is on. The rules are pure, in src/core/project.ts.
//
//   { "name": "Projects in ARIADNE", "goal": "Run a multi-phase build as many small jobs",
//     "phases": [ { "name": "Engine", "jobs": [
//       { "id": "A", "request": "Add the project model", "repo": "work-loop", "dependsOn": [], "doneWhen": "..." } ] } ] }
//
// Keep going and Skips are kept in the store, never read from the file: writing a project file can't turn keep going
// on. Keep going only ever adds a job; the job then stops at every gate (plan, PR, merge, Jira, cards) as any job does.

import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, watch } from 'node:fs';
import { join } from 'node:path';
import type { Job, NewJob } from '../core/job.js';
import {
  type InFlight,
  type ProjectView,
  type ResolvedPlanned,
  type ResolvedProject,
  canStart,
  findPlanned,
  plannedRequest,
  skipKey,
  skippedKeys,
  toAutoStart,
  viewOf,
} from '../core/project.js';
import { skipUntil } from '../core/upnext.js';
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
  if (!Array.isArray(raw.phases) || raw.phases.length === 0) return 'needs "phases": a list of { "name", "jobs" }';
  const phases: { name: string; jobs: ResolvedPlanned[] }[] = [];
  for (const [p, phase] of raw.phases.entries()) {
    const where = `phase ${p + 1}`;
    if (!isObject(phase) || !isText(phase.name)) return `${where} needs a "name"`;
    if (!Array.isArray(phase.jobs)) return `${where} (${phase.name}) needs "jobs": a list of planned jobs`;
    const jobs: ResolvedPlanned[] = [];
    for (const [j, job] of phase.jobs.entries()) {
      const at = `${where} (${phase.name}), job ${j + 1}`;
      if (!isObject(job)) return `${at} should be an object`;
      for (const field of ['id', 'request', 'repo', 'doneWhen'] as const) {
        if (!isText(job[field])) return `${at} needs "${field}" as text`;
      }
      const deps = job.dependsOn ?? [];
      if (!Array.isArray(deps) || !deps.every(isText)) return `${at}: "dependsOn" should be a list of planned job ids`;
      jobs.push({
        id: String(job.id).trim(),
        request: String(job.request),
        repo: String(job.repo).trim(),
        doneWhen: String(job.doneWhen),
        dependsOn: deps.map((d) => String(d).trim()),
        repoPath: null,
        problem: null,
      });
    }
    phases.push({ name: phase.name, jobs });
  }
  const all = phases.flatMap((p) => p.jobs);
  const count = new Map<string, number>();
  for (const j of all) count.set(j.id, (count.get(j.id) ?? 0) + 1);
  const folder = (path: string): string => (path.replace(/[\\/]+$/, '').split(/[\\/]/).pop() ?? '').toLowerCase();
  for (const j of all) {
    const problems: string[] = [];
    if ((count.get(j.id) ?? 0) > 1) problems.push(`the id ${j.id} is used more than once in this project`);
    const matches = repos.filter((r) => r.name.toLowerCase() === j.repo.toLowerCase() || folder(r.path) === j.repo.toLowerCase());
    const byName = matches.filter((r) => r.name.toLowerCase() === j.repo.toLowerCase());
    const hit = byName.length === 1 ? byName : matches;
    if (hit.length === 1 && hit[0]) j.repoPath = hit[0].path;
    else if (hit.length === 0) problems.push(`no repo called ${j.repo} in repos.json`);
    else problems.push(`more than one repo in repos.json is called ${j.repo}`);
    for (const dep of j.dependsOn) {
      if (dep === j.id) problems.push('it depends on itself');
      else if (!count.has(dep)) problems.push(`it depends on ${dep}, which isn't in this project`);
    }
    j.problem = problems.length > 0 ? problems.join('; ') : null;
  }
  return { name: raw.name.trim(), goal: raw.goal.trim(), file, phases };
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
}

export class Projects {
  /** Starts called and not yet saved, by hand or by keep going: none of these starts again, nor another on its repo. */
  private readonly inFlight: InFlight[] = [];
  /** Why keep going's start of a planned job failed, by skipKey. Keep going doesn't try it again until Nick does. */
  private readonly errors = new Map<string, string>();
  private pending: Promise<void> | null = null;
  private stopped = false;

  constructor(private readonly opts: ProjectsOptions) {}

  private now(): Date {
    return this.opts.now?.() ?? new Date();
  }

  private read(): ProjectsRead {
    let repos: KnownRepoName[];
    try {
      repos = this.opts.repos?.() ?? knownRepos(this.opts.dataDir);
    } catch {
      repos = [];
    }
    return readProjects(this.opts.dataDir, repos);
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
    return {
      projects: read.projects.map((p) => viewOf(p, jobs, skipped, this.opts.store.keepGoing(p.name), this.errors)),
      errors: read.errors,
    };
  }

  /** One project's view, by its name (case ignored), or null. */
  view(name: string): ProjectView | null {
    const project = this.find(name);
    if (!project) return null;
    return viewOf(project, this.opts.store.allJobs(), this.skipped(), this.opts.store.keepGoing(project.name), this.errors);
  }

  /** Nick's Start (or Start anyway, or Start again). Returns why not, or null once the job is added. */
  async start(name: string, plannedId: string, anyway: boolean): Promise<string | null> {
    const project = this.find(name);
    if (!project) return `no project called ${name}`;
    if (this.inFlight.some((f) => f.project === project.name && f.plannedId === plannedId)) return `${plannedId} is already starting`;
    const why = canStart(project, plannedId, this.opts.store.allJobs(), anyway);
    if (why !== null) return why;
    const planned = findPlanned(project, plannedId);
    if (!planned) return `${project.name} has no planned job ${plannedId}`;
    return this.launch(project, planned);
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

  /** Nick's keep going switch, from the window only. Turning it on starts what is offered at once. */
  setKeepGoing(name: string, on: boolean): string | null {
    const project = this.find(name);
    if (!project) return `no project called ${name}`;
    this.opts.store.setKeepGoing(project.name, on, this.now().toISOString());
    this.opts.onChange?.();
    if (on) void this.tick();
    return null;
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

  private async pass(): Promise<void> {
    if (this.stopped) return;
    let picks: { project: ResolvedProject; planned: ResolvedPlanned }[];
    try {
      const read = this.read();
      picks = toAutoStart(
        read.projects,
        this.opts.store.allJobs(),
        this.skipped(),
        (name) => this.opts.store.keepGoing(name),
        this.inFlight,
        new Set(this.errors.keys()),
      );
    } catch {
      return; // the store closed under it (quitting): nothing to start
    }
    // Every pick is marked in flight before the first add is awaited, so a pass that starts meanwhile skips them.
    await Promise.all(picks.map(({ project, planned }) => this.launch(project, planned)));
  }

  /** Adds the planned job's job, marked in flight until it is saved. Returns why it failed, or null. */
  private async launch(project: ResolvedProject, planned: ResolvedPlanned): Promise<string | null> {
    const key = skipKey(project.name, planned.id);
    if (planned.repoPath === null) return `${planned.id} has no repo`;
    const flight: InFlight = { project: project.name, plannedId: planned.id, repoPath: planned.repoPath };
    this.inFlight.push(flight);
    try {
      await this.opts.add({
        id: this.opts.newId?.() ?? `job-${randomBytes(3).toString('hex')}`,
        request: plannedRequest(planned),
        kind: 'build',
        ticketKey: null,
        repoPath: planned.repoPath,
        project: { project: project.name, plannedId: planned.id },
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

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
