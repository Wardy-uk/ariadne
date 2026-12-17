// Goals, pure. A goal is an outcome that points at planned jobs, in any project; it holds no jobs of its own. The route
// (every job the targets need, by `dependsOn`), the progress, the next job and the rank all come from what ARIADNE
// already knows, so a goal can never drift from the real backlog. No file, no clock: the runner reads the notes
// (src/runner/goals.ts) and passes the text, the projects and the jobs in.
//
// A goal is one note, `<id>.md` in the goals folder, its frontmatter holding `name`, `done-when` and `targets`
// (`<project>/<id>` each). One index note, `_index.md`, holds `order:` (goal ids, best first) and `confirmed:` (goal ids
// Nick has said are achieved), so ranking or confirming never rewrites a goal's own note.

import { type Job, waitsOnYou } from './job.js';
import {
  type PlannedState,
  type ResolvedPlanned,
  type ResolvedProject,
  dependenciesOf,
  findPlanned,
  inWorkingOrder,
  jobFor,
  moscowOf,
  plannedState,
} from './project.js';

export interface GoalRef {
  project: string;
  id: string;
}

export interface Goal {
  /** The note's file name without `.md`. */
  id: string;
  name: string;
  doneWhen: string;
  targets: GoalRef[];
}

export interface GoalIndex {
  order: string[];
  confirmed: string[];
}

export interface GoalsRead {
  goals: Goal[];
  /** One line per note that didn't read, naming the file. The other goals still load. */
  errors: string[];
  index: GoalIndex;
}

export const INDEX_FILE = '_index.md';

/** `<project>/<id>`, split at the first `/` (a project name has none; an id may), or null. */
export function parseRef(text: string): GoalRef | null {
  const at = text.indexOf('/');
  if (at < 0) return null;
  const project = text.slice(0, at).trim();
  const id = text.slice(at + 1).trim();
  return project === '' || id === '' ? null : { project, id };
}

export const refKey = (project: string, id: string): string => `${project}/${id}`;

// ---------------------------------------------------------------------------------------------------------------------
// The note format: the small subset of YAML the docs state. `key: value`, `key: [a, b]`, or `key:` then `- a` lines.

type FrontValue = string | string[];

const LIST_ITEM = /^\s*-\s+(.*?)\s*$/;

function unquote(text: string): string {
  const t = text.trim();
  const q = t[0];
  return t.length >= 2 && (q === '"' || q === "'") && t.endsWith(q) ? t.slice(1, -1) : t;
}

/** Where the frontmatter's closing `---` is, or -1 (also -1 when the text doesn't open with one). */
function frontEnd(lines: string[]): number {
  if (lines[0]?.trim() !== '---') return -1;
  return lines.findIndex((l, i) => i > 0 && l.trim() === '---');
}

/** The frontmatter's keys (lower case), or null when the note has none. */
export function frontmatterOf(text: string): Record<string, FrontValue> | null {
  const lines = text.split(/\r?\n/);
  const end = frontEnd(lines);
  if (end < 0) return null;
  const out: Record<string, FrontValue> = {};
  for (let i = 1; i < end; i++) {
    const m = /^([A-Za-z0-9_-]+):\s*(.*?)\s*$/.exec(lines[i] ?? '');
    if (!m) continue;
    const key = (m[1] ?? '').toLowerCase();
    const value = m[2] ?? '';
    if (value === '') {
      const items: string[] = [];
      for (let next = LIST_ITEM.exec(lines[i + 1] ?? ''); next && i + 1 < end; next = LIST_ITEM.exec(lines[i + 1] ?? '')) {
        items.push(unquote(next[1] ?? ''));
        i++;
      }
      out[key] = items.length > 0 ? items : '';
    } else if (value.startsWith('[') && value.endsWith(']')) {
      out[key] = value.slice(1, -1).split(',').map(unquote).filter((s) => s !== '');
    } else {
      out[key] = unquote(value);
    }
  }
  return out;
}

const listOf = (v: FrontValue | undefined): string[] =>
  [...new Set((Array.isArray(v) ? v : typeof v === 'string' ? [v] : []).map((s) => s.trim()).filter((s) => s !== ''))];

/** Keys that would make a goal hold jobs of its own: refused, since the route comes from `dependsOn`. */
const JOB_LIST_KEYS = ['jobs', 'route'];

/** One goal note. The body is ignored. An error names the file. */
export function parseGoalNote(fileName: string, text: string): { goal: Goal } | { error: string } {
  const id = fileName.replace(/\.md$/i, '');
  const fail = (why: string) => ({ error: `${fileName}: ${why}` });
  const front = frontmatterOf(text);
  if (front === null) return fail('no frontmatter (a note starts with --- and holds name, done-when and targets)');
  for (const key of JOB_LIST_KEYS) {
    if (key in front) return fail(`a goal holds no jobs: remove "${key}:" (the route comes from the targets' dependsOn)`);
  }
  const name = front['name'];
  if (typeof name !== 'string' || name.trim() === '') return fail('no name');
  const raw = listOf(front['targets']);
  if (raw.length === 0) return fail('no targets (each is <project>/<id>)');
  const targets: GoalRef[] = [];
  for (const t of raw) {
    const ref = parseRef(t);
    if (ref === null) return fail(`target "${t}" isn't <project>/<id>`);
    if (!targets.some((x) => x.project === ref.project && x.id === ref.id)) targets.push(ref);
  }
  const doneWhen = front['done-when'];
  return { goal: { id, name: name.trim(), doneWhen: typeof doneWhen === 'string' ? doneWhen.trim() : '', targets } };
}

/** The index note's `order:` and `confirmed:` lists. No frontmatter, or no such key, is an empty list. */
export function parseIndex(text: string): GoalIndex {
  const front = frontmatterOf(text) ?? {};
  return { order: listOf(front['order']), confirmed: listOf(front['confirmed']) };
}

/**
 * The index text with only `key`'s list replaced (or added): every other line stays as it was. A list is written as
 * `key:` then `  - id` lines, or `key: []` when empty. A text with no frontmatter gets one in front; one whose
 * frontmatter never closes throws, as it can't be edited safely.
 */
export function withList(text: string, key: 'order' | 'confirmed', ids: string[]): string {
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const written = ids.length === 0 ? [`${key}: []`] : [`${key}:`, ...ids.map((id) => `  - ${id}`)];
  const lines = text.split(/\r?\n/);
  if (lines[0]?.trim() !== '---') return `---${eol}${written.join(eol)}${eol}---${eol}${text}`;
  const end = frontEnd(lines);
  if (end < 0) throw new Error('the index note starts a frontmatter that never closes');
  const own = new RegExp(`^${key}:`, 'i');
  const start = lines.findIndex((l, i) => i > 0 && i < end && own.test(l));
  if (start < 0) return [...lines.slice(0, end), ...written, ...lines.slice(end)].join(eol);
  let stop = start + 1;
  if (/^[A-Za-z0-9_-]+:\s*$/.test(lines[start] ?? '')) while (stop < end && LIST_ITEM.test(lines[stop] ?? '')) stop++;
  return [...lines.slice(0, start), ...written, ...lines.slice(stop)].join(eol);
}

/** The goals in index order, those the index doesn't list after them by id. Ids the index lists with no note are reported. */
export function rankedGoals(goals: Goal[], index: GoalIndex): { ranked: Goal[]; unknownInIndex: string[] } {
  const byId = new Map(goals.map((g) => [g.id, g]));
  const listed = index.order.map((id) => byId.get(id)).filter((g): g is Goal => g !== undefined);
  const rest = goals.filter((g) => !index.order.includes(g.id)).sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return { ranked: [...listed, ...rest], unknownInIndex: index.order.filter((id) => !byId.has(id)) };
}

// ---------------------------------------------------------------------------------------------------------------------
// The route

/** One job on a goal's route. `missing`: its project, or the job in it, doesn't exist (never dropped). */
export interface RouteNode {
  /** The project's own name when it was found (case ignored), else as the goal wrote it. */
  project: string;
  id: string;
  state: PlannedState | 'missing';
  /** The `refKey`s of what it depends on in its own project: `dependsOn`, and an add-repo step it waits on. */
  deps: string[];
  planned: ResolvedPlanned | null;
}

/**
 * Every job the goal's targets need: from each target, `dependsOn` followed (a dependency stays in its own project;
 * the targets are what cross projects), each job once, so a cycle ends. A target or dependency that doesn't exist is a
 * `missing` node.
 */
export function routeOf(goal: Goal, projects: ResolvedProject[], jobs: Job[], skipped: Set<string>): RouteNode[] {
  const nodes = new Map<string, RouteNode>();
  const projectNamed = (name: string): ResolvedProject | null =>
    projects.find((p) => p.name === name) ?? projects.find((p) => p.name.toLowerCase() === name.trim().toLowerCase()) ?? null;
  const visit = (projectName: string, id: string): void => {
    const project = projectNamed(projectName);
    const name = project?.name ?? projectName;
    const key = refKey(name, id);
    if (nodes.has(key)) return;
    const planned = project ? findPlanned(project, id) : null;
    if (!project || !planned) {
      nodes.set(key, { project: name, id, state: 'missing', deps: [], planned: null });
      return;
    }
    const deps = dependenciesOf(project, planned);
    nodes.set(key, { project: name, id, state: plannedState(project, planned, jobs, skipped), deps: deps.map((d) => refKey(name, d)), planned });
    for (const d of deps) visit(name, d);
  };
  for (const t of goal.targets) visit(t.project, t.id);
  return [...nodes.values()];
}

export type GoalState = 'open' | 'all-merged' | 'confirmed';

export interface GoalSummary {
  /** Route nodes merged, of all of them: a missing one counts in `total`, never in `merged`. */
  merged: number;
  total: number;
  /** The first offered job on the route in working order (projects as given, then phase, band, list position). */
  next: GoalRef | null;
  /** Route jobs waiting on Nick: a linked job that `waitsOnYou`, or an offered one that asks first. */
  waiting: number;
  /** The length of the longest chain of unmerged jobs along `dependsOn`; 0 when all have merged. */
  longest: number;
  missing: GoalRef[];
  /** `all-merged` is "All merged: confirm?": the goal stays open until Nick confirms it. */
  state: GoalState;
}

/**
 * The `refKey`s of one longest chain of unmerged jobs along `dependsOn`, from the job that needs the rest down to the
 * deepest dependency; empty when everything has merged. A tie goes to the first node in route order. The one rule for
 * "longest chain": the summary's length is its length, and the goal screen marks these.
 */
export function longestChainKeys(route: RouteNode[]): string[] {
  const byKey = new Map(route.map((n) => [refKey(n.project, n.id), n]));
  const memo = new Map<string, string[]>();
  const onPath = new Set<string>();
  const chain = (key: string): string[] => {
    const node = byKey.get(key);
    if (!node || node.state === 'merged' || onPath.has(key)) return [];
    const known = memo.get(key);
    if (known !== undefined) return known;
    onPath.add(key);
    let best: string[] = [];
    for (const d of node.deps) {
      const c = chain(d);
      if (c.length > best.length) best = c;
    }
    onPath.delete(key);
    const out = [key, ...best];
    memo.set(key, out);
    return out;
  };
  let best: string[] = [];
  for (const n of route) {
    const c = chain(refKey(n.project, n.id));
    if (c.length > best.length) best = c;
  }
  return best;
}

const longestChain = (route: RouteNode[]): number => longestChainKeys(route).length;

export function goalSummary(route: RouteNode[], projects: ResolvedProject[], jobs: Job[], confirmed: boolean): GoalSummary {
  const merged = route.filter((n) => n.state === 'merged').length;
  const onRoute = new Map(route.map((n) => [refKey(n.project, n.id), n]));
  let next: GoalRef | null = null;
  for (const project of projects) {
    for (const p of inWorkingOrder(project.phases)) {
      const node = onRoute.get(refKey(project.name, p.id));
      if (next === null && node?.state === 'offered' && moscowOf(p) !== 'wont') next = { project: project.name, id: p.id };
    }
  }
  const waiting = route.filter((n) => {
    if (n.planned === null) return false;
    const job = jobFor(n.project, n.id, jobs);
    if (job !== null) return waitsOnYou(job);
    return n.state === 'offered' && (n.planned.questions ?? []).some((q) => q.trim() !== '');
  }).length;
  const state: GoalState = confirmed ? 'confirmed' : route.length > 0 && merged === route.length ? 'all-merged' : 'open';
  return {
    merged,
    total: route.length,
    next,
    waiting,
    longest: longestChain(route),
    missing: route.filter((n) => n.state === 'missing').map((n) => ({ project: n.project, id: n.id })),
    state,
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// Rank across goals

/** What the notes, the projects and the jobs say about every goal, in rank order. */
export interface GoalsView {
  ranked: Goal[];
  /** Each ranked goal's route, in the same order. */
  routes: RouteNode[][];
  summaries: GoalSummary[];
  unknownInIndex: string[];
  errors: string[];
  /** A job's goal rank: the position of the best-ranked goal whose route holds it, else the number of goals. */
  goalRank: (project: string, id: string) => number;
}

export function goalRankOf(ranked: Goal[], routes: RouteNode[][]): (project: string, id: string) => number {
  const best = new Map<string, number>();
  routes.forEach((route, i) => {
    for (const n of route) if (!best.has(refKey(n.project, n.id))) best.set(refKey(n.project, n.id), i);
  });
  return (project, id) => best.get(refKey(project, id)) ?? ranked.length;
}

/** The names of the goals a job serves, best-ranked first (what a job's card will show). */
export function servesOf(ranked: Goal[], routes: RouteNode[][], project: string, id: string): string[] {
  return ranked.filter((_, i) => routes[i]?.some((n) => n.project === project && n.id === id)).map((g) => g.name);
}

export function goalsOf(read: GoalsRead, projects: ResolvedProject[], jobs: Job[], skipped: Set<string>): GoalsView {
  const { ranked, unknownInIndex } = rankedGoals(read.goals, read.index);
  const routes = ranked.map((g) => routeOf(g, projects, jobs, skipped));
  const summaries = ranked.map((g, i) => goalSummary(routes[i] ?? [], projects, jobs, read.index.confirmed.includes(g.id)));
  return { ranked, routes, summaries, unknownInIndex, errors: read.errors, goalRank: goalRankOf(ranked, routes) };
}

/** `ctl goals`: one line per goal in rank order, a `missing:` line under it for each missing job, then any note problems. */
export function goalsLines(view: GoalsView, where: string): string {
  const out: string[] = [];
  view.ranked.forEach((goal, i) => {
    const s = view.summaries[i];
    if (!s) return;
    const parts = [
      `${i + 1}. ${goal.name}`,
      `${s.merged} of ${s.total} merged`,
      `next ${s.next ? refKey(s.next.project, s.next.id) : 'none'}`,
      `${s.waiting} waiting on you`,
      `longest chain ${s.longest}`,
    ];
    if (s.state === 'all-merged') parts.push('All merged: confirm?');
    if (s.state === 'confirmed') parts.push('confirmed');
    out.push(parts.join(' · '));
    for (const m of s.missing) out.push(`   missing: ${refKey(m.project, m.id)}`);
  });
  if (view.ranked.length === 0 && view.errors.length === 0) out.push(`no goals (put notes in ${where})`);
  for (const id of view.unknownInIndex) out.push(`${INDEX_FILE} lists ${id}, which has no note`);
  out.push(...view.errors);
  return out.join('\n');
}
