// The Goals screens' view, pure: no file, no React. The rows (one per goal in rank order), a drag's new order, the
// route drawn as columns, the "Serves" line and the panel the main process hands the window. The rules are
// src/core/goals.ts's (`goalsOf`: route, progress, rank); this only shapes them for drawing. Nothing here writes: the
// window's calls (`goalsRank`, `goalsConfirm`) go through the main process to `rankGoals` / `confirmGoal`.

import { type GoalsView, type RouteNode, longestChainKeys, refKey, servesOf } from '../core/goals.js';
import { type Job, waitsOnYou } from '../core/job.js';
import { jobFor } from '../core/project.js';
import { plannedTitle } from '../core/title.js';
import type { WorkLoopApi } from './api.js';

export const ALL_MERGED_CONFIRM = 'All merged: confirm?';
export const GOALS_DOC = 'docs/goals.md';
/** An installed copy doesn't ship docs/, so the link opens the file on GitHub (through the window's `openPr`, any https link). */
export const GOALS_DOC_URL = 'https://github.com/Wardy-uk/work-loop/blob/main/docs/goals.md';

export interface GoalRow {
  id: string;
  name: string;
  merged: number;
  total: number;
  /** Whole percent merged; 0 for an empty route. */
  percent: number;
  /** `project/id` of the next job to start, or null when nothing is offered. */
  next: string | null;
  waiting: number;
  longest: number;
  state: 'open' | 'all-merged' | 'confirmed';
  /** "All merged: confirm?" with a Confirm button: every route job merged, not confirmed yet. The goal stays open until then. */
  confirmable: boolean;
  confirmed: boolean;
  /** `project/id` of each job on the route that doesn't exist. */
  missing: string[];
}

/** One row per goal, in rank order. */
export function goalRowsOf(view: GoalsView): GoalRow[] {
  const rows: GoalRow[] = [];
  view.ranked.forEach((goal, i) => {
    const s = view.summaries[i];
    if (!s) return;
    rows.push({
      id: goal.id,
      name: goal.name,
      merged: s.merged,
      total: s.total,
      percent: s.total === 0 ? 0 : Math.round((s.merged / s.total) * 100),
      next: s.next ? refKey(s.next.project, s.next.id) : null,
      waiting: s.waiting,
      longest: s.longest,
      state: s.state,
      confirmable: s.state === 'all-merged' && s.missing.length === 0,
      confirmed: s.state === 'confirmed',
      missing: s.missing.map((m) => refKey(m.project, m.id)),
    });
  });
  return rows;
}

export const mergedLine = (r: Pick<GoalRow, 'merged' | 'total'>): string => `${r.merged} of ${r.total} merged`;
export const nextLine = (r: Pick<GoalRow, 'next'>): string | null => (r.next === null ? null : `next: ${r.next}`);
export const waitingLine = (r: Pick<GoalRow, 'waiting'>): string => `${r.waiting} waiting on you`;
export const chainLine = (r: Pick<GoalRow, 'longest'>): string => `longest chain ${r.longest}`;

/** The ids after moving `ids[from]` to index `to`, or null when nothing would change (same place, or out of range). */
export function reorderIds(ids: string[], from: number, to: number): string[] | null {
  const inRange = (n: number): boolean => Number.isInteger(n) && n >= 0 && n < ids.length;
  if (!inRange(from) || !inRange(to) || from === to) return null;
  const next = [...ids];
  const [moved] = next.splice(from, 1);
  next.splice(to, 0, moved as string);
  return next;
}

/** The calls the Goals screen makes, as the window's API has them (optional: another host may not). */
export type GoalsApi = Pick<WorkLoopApi, 'goalsRank' | 'goalsConfirm' | 'goalsSetDir'>;

const NOT_HERE = "this host can't change goals";
const whyOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** A drop on the list: sends the new order once (`goalsRank`), nothing at all for a drop on the row itself. Returns why not, or null. */
export async function rankCall(api: GoalsApi, ids: string[], from: number, to: number): Promise<string | null> {
  const next = reorderIds(ids, from, to);
  if (next === null) return null;
  if (!api.goalsRank) return NOT_HERE;
  return api.goalsRank(next).catch(whyOf);
}

/** The Confirm button: `goalsConfirm` with that goal's id. Returns why not, or null. */
export async function confirmCall(api: GoalsApi, id: string): Promise<string | null> {
  if (!api.goalsConfirm) return NOT_HERE;
  return api.goalsConfirm(id).catch(whyOf);
}

/** The folder field's Save (empty: use the default). Returns the refusal's one line, or null once saved. */
export async function setDirCall(api: GoalsApi, path: string): Promise<string | null> {
  if (!api.goalsSetDir) return NOT_HERE;
  return api.goalsSetDir(path).catch(whyOf);
}

export interface RouteBox {
  key: string;
  project: string;
  id: string;
  state: RouteNode['state'];
  title: string;
  /** Ids of what it needs (its own project's). */
  needs: string[];
  merged: boolean;
  missing: boolean;
  /** On the longest unmerged chain (the same walk as the goal's "longest chain N"). */
  onChain: boolean;
  /** "waiting on a card" (its job waits on you), "asks first" (offered, with questions), or null. */
  blocker: string | null;
  /** The newest job linked to this planned job, so the box opens it; null when it has none. */
  jobId: string | null;
}

export interface RouteLayout {
  /** Column 0 holds what needs nothing on the route; a job sits one column right of the deepest thing it needs. */
  columns: RouteBox[][];
  chainLength: number;
}

export const BLOCKER_CARD = 'waiting on a card';
export const BLOCKER_ASKS = 'asks first';

/** The route as columns by dependency depth, route order within a column. A dependency not on the route is not drawn. */
export function routeLayoutOf(route: RouteNode[], jobs: Job[]): RouteLayout {
  const chain = longestChainKeys(route);
  const byKey = new Map(route.map((n) => [refKey(n.project, n.id), n]));
  const memo = new Map<string, number>();
  const onPath = new Set<string>();
  const column = (key: string): number => {
    const node = byKey.get(key);
    if (!node || onPath.has(key)) return 0;
    const known = memo.get(key);
    if (known !== undefined) return known;
    onPath.add(key);
    const deps = node.deps.filter((d) => byKey.has(d));
    const col = deps.length === 0 ? 0 : 1 + Math.max(...deps.map(column));
    onPath.delete(key);
    memo.set(key, col);
    return col;
  };
  const columns: RouteBox[][] = [];
  for (const node of route) {
    const key = refKey(node.project, node.id);
    const job = node.planned === null ? null : jobFor(node.project, node.id, jobs);
    const asks = job === null && node.state === 'offered' && (node.planned?.questions ?? []).some((q) => q.trim() !== '');
    const prefix = `${node.project}/`;
    const box: RouteBox = {
      key,
      project: node.project,
      id: node.id,
      state: node.state,
      title: node.planned === null ? node.id : plannedTitle(node.planned),
      needs: node.deps.filter((d) => byKey.has(d)).map((d) => (d.startsWith(prefix) ? d.slice(prefix.length) : d)),
      merged: node.state === 'merged',
      missing: node.state === 'missing',
      onChain: chain.includes(key),
      blocker: job !== null && waitsOnYou(job) ? BLOCKER_CARD : asks ? BLOCKER_ASKS : null,
      jobId: job?.id ?? null,
    };
    const at = column(key);
    while (columns.length <= at) columns.push([]);
    columns[at]?.push(box);
  }
  return { columns, chainLength: chain.length };
}

/** What clicking a box does: open its job, or nothing (null) when it has none. */
export function boxAction(box: Pick<RouteBox, 'jobId'>, open: (jobId: string) => void): (() => void) | null {
  const id = box.jobId;
  return id === null ? null : () => open(id);
}

/** "Serves: A, B" (best rank first, as given), or null for none: a job on no goal says nothing. */
export function servesLine(names: string[] | undefined): string | null {
  return names && names.length > 0 ? `Serves: ${names.join(', ')}` : null;
}

export interface GoalDetail {
  row: GoalRow;
  doneWhen: string;
  layout: RouteLayout;
}

/** What the window needs to draw the Goals screens (`AppState.goals`). */
export interface GoalsPanel {
  /** The folder in use, and the default beside it. */
  dir: string;
  defaultDir: string;
  /** Why a `goalsDir` setting was ignored, or null. */
  note: string | null;
  rows: GoalRow[];
  errors: string[];
  unknownInIndex: string[];
  details: Record<string, GoalDetail>;
  /** The goals each job serves (best rank first), by job id: only jobs that serve one. */
  serves: Record<string, string[]>;
}

export function goalsPanelOf(view: GoalsView, jobs: Job[], dir: string, defaultDir: string, note: string | null): GoalsPanel {
  const rows = goalRowsOf(view);
  const details: Record<string, GoalDetail> = {};
  view.ranked.forEach((goal, i) => {
    const row = rows.find((r) => r.id === goal.id);
    if (row) details[goal.id] = { row, doneWhen: goal.doneWhen, layout: routeLayoutOf(view.routes[i] ?? [], jobs) };
  });
  const serves: Record<string, string[]> = {};
  for (const job of jobs) {
    if (!job.project) continue;
    const names = servesOf(view.ranked, view.routes, job.project.project, job.project.plannedId);
    if (names.length > 0) serves[job.id] = names;
  }
  return { dir, defaultDir, note, rows, errors: view.errors, unknownInIndex: view.unknownInIndex, details, serves };
}
