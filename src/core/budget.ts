// A budget per job that PAUSES, never kills, pure. Four limits (a job's API-equivalent cost, its fix and recheck rounds, its
// running time, and the cost of one step); a limit nobody set is no limit. The check is made as a run is about to start
// (runner `runStep`), so a run is never interrupted: a step that passes its limit finishes, and the pause comes before the
// next run (docs/cost-telemetry.md, "Budgets"). Defaults come from history, never a guess: three times the median of the
// merged jobs so far, and only from `MIN_MERGED` of them. No I/O and no clock here.

import { type CostRun, costJobOf, durationOf, jobRuns, median, ownCostsOf, sum, usd } from './cost.js';
import { maskSecrets } from './secrets.js';
import type { Job } from './job.js';

export type LimitKey = 'cost' | 'retries' | 'runMinutes' | 'stepCost';
export const LIMIT_KEYS: LimitKey[] = ['cost', 'retries', 'runMinutes', 'stepCost'];
export const LIMIT_LABEL: Record<LimitKey, string> = {
  cost: 'Job cost',
  retries: 'Fix and recheck rounds',
  runMinutes: 'Running time',
  stepCost: 'Cost of one step',
};
/** Limits as numbers: dollars (API-equivalent), rounds, minutes, dollars. */
export type Limits = Partial<Record<LimitKey, number>>;
/** A budget as a file or Options writes it: the limits, and how much Continue raises each by. */
export interface Budget extends Limits {
  raiseBy?: Limits;
}

/** The fewest merged jobs a history default is taken from; until then there is no default limit. */
export const MIN_MERGED = 10;
/** A default limit is this many times the median of the merged jobs. */
export const DEFAULT_MULTIPLE = 3;
/** What Continue raises a limit by when nothing says otherwise. A stated amount, shown on the card. */
export const DEFAULT_RAISE: Record<LimitKey, number> = { cost: 2, retries: 2, runMinutes: 30, stepCost: 1 };

/** A limit in words: `$4.00`, `3 rounds`, `45 min`. */
export function limitWords(key: LimitKey, n: number): string {
  if (key === 'cost' || key === 'stepCost') return usd(n);
  if (key === 'retries') return `${n} round${n === 1 ? '' : 's'}`;
  return `${Math.round(n * 10) / 10} min`;
}

/** A budget in one line for the project screen and the repo list: "Job cost $5.00 · Running time 45 min (Continue +$2.00 · +30 min)". */
export function budgetWords(b: Budget): string {
  const set = LIMIT_KEYS.filter((k) => b[k] !== undefined).map((k) => `${LIMIT_LABEL[k]} ${limitWords(k, b[k] as number)}`);
  const raise = LIMIT_KEYS.filter((k) => b.raiseBy?.[k] !== undefined).map((k) => `${LIMIT_LABEL[k]} +${limitWords(k, b.raiseBy?.[k] as number)}`);
  return `${set.join(' · ') || 'no limits'}${raise.length > 0 ? ` (Continue raises: ${raise.join(' · ')})` : ''}`;
}

// ---------------------------------------------------------------------------------------------------------- parsing

const isLimit = (key: LimitKey, v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v > 0 && (key !== 'retries' || Number.isInteger(v));

function limitsFrom(value: unknown, where: string): { limits: Limits } | { error: string } {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return { error: `${where} must be an object` };
  const limits: Limits = {};
  for (const [name, v] of Object.entries(value as Record<string, unknown>)) {
    if (!(LIMIT_KEYS as string[]).includes(name)) return { error: `${where} has "${name}", which is not a limit (${LIMIT_KEYS.join(', ')})` };
    const key = name as LimitKey;
    if (!isLimit(key, v)) return { error: `${where}'s "${name}" must be a number above 0${key === 'retries' ? ', a whole one' : ''}` };
    limits[key] = v;
  }
  return { limits };
}

/**
 * A `budget` as a project file, repos.json or settings.json holds it: any of `cost`, `retries`, `runMinutes`, `stepCost`,
 * and `raiseBy` with the same names. Anything else, a non-number, a zero or a negative refuses it, naming the field.
 */
export function parseBudget(value: unknown, where: string): { budget: Budget } | { error: string } {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return { error: `${where}'s budget must be an object` };
  const { raiseBy, ...rest } = value as Record<string, unknown>;
  const limits = limitsFrom(rest, `${where}'s budget`);
  if ('error' in limits) return limits;
  if (raiseBy === undefined) return { budget: limits.limits };
  const raise = limitsFrom(raiseBy, `${where}'s budget raiseBy`);
  return 'error' in raise ? raise : { budget: { ...limits.limits, raiseBy: raise.limits } };
}

// ---------------------------------------------------------------------------------------------------------- history

/** What a job cost: its figures for the medians. Null where a run it counts lacks the figure. */
interface JobFigures {
  cost: number | null;
  retries: number;
  runMinutes: number | null;
  stepCost: number | null;
}

const isRetry = (step: string): boolean => step === 'fix' || step === 'recheck';

/** A round is one session (fix and recheck each start a fresh one), so a round that ran twice (a question answered) counts once. */
const roundSessions = (runs: CostRun[]): Set<string> => new Set(runs.filter((r) => isRetry(r.step)).map((r) => r.sessionId));

/** The own cost of each step as one: its runs (a question answered, an interruption) are one session of one step, summed. Null where a run has no cost. */
function stepCosts(runs: CostRun[], own: Map<number, number | null>): Map<string, number | null> {
  const by = new Map<string, number | null>();
  for (const r of runs) {
    const key = `${r.step}\u0000${r.sessionId}`;
    const c = own.get(r.id) ?? null;
    const before = by.get(key);
    by.set(key, before === undefined ? c : before === null || c === null ? null : before + c);
  }
  return by;
}

function figuresOf(jobId: string, runs: CostRun[], own: Map<number, number | null>): JobFigures {
  const mine = jobRuns(runs).filter((r) => r.jobId === jobId);
  const costs = mine.map((r) => own.get(r.id) ?? null);
  const complete = costs.every((c) => c !== null);
  const ms = sum(mine.map(durationOf));
  return {
    // A job with a cost-less run is left out of the cost medians, never counted as 0.
    cost: complete ? sum(costs) : null,
    retries: roundSessions(mine).size,
    runMinutes: ms === null ? null : ms / 60_000,
    stepCost: complete && costs.length > 0 ? Math.max(...([...stepCosts(mine, own).values()] as number[])) : null,
  };
}

export interface BudgetDefaults {
  /** At least `MIN_MERGED` merged jobs to take a median from. */
  enough: boolean;
  /** Merged jobs with at least one run. */
  merged: number;
  needs: number;
  /** Each median over the merged jobs that have the figure; null with none. */
  medians: Record<LimitKey, number | null>;
  /** The jobs each median is over (a job with a cost-less run is left out of the cost ones). */
  over: Record<LimitKey, number>;
  /** The default limits: none until `enough`. */
  limits: Limits;
  /** One line per limit for the window: where its default came from, or why there is none. */
  lines: Record<LimitKey, string>;
}

const roundUp = (key: LimitKey, n: number): number => (key === 'cost' || key === 'stepCost' ? Math.ceil(n * 100 - 1e-9) / 100 : Math.ceil(n - 1e-9));

/** The history defaults: 3 x the median of the merged jobs' cost, retries and running time, and of their costliest step. */
export function budgetDefaults(jobs: Job[], runs: CostRun[]): BudgetDefaults {
  const own = ownCostsOf(runs);
  const mergedJobs = jobs.filter((j) => costJobOf(j).delivered === 'merged' && jobRuns(runs).some((r) => r.jobId === j.id));
  const figures = mergedJobs.map((j) => figuresOf(j.id, runs, own));
  const values: Record<LimitKey, number[]> = {
    cost: figures.flatMap((f) => (f.cost === null ? [] : [f.cost])),
    retries: figures.map((f) => f.retries),
    runMinutes: figures.flatMap((f) => (f.runMinutes === null ? [] : [f.runMinutes])),
    stepCost: figures.flatMap((f) => (f.stepCost === null ? [] : [f.stepCost])),
  };
  const medians = Object.fromEntries(LIMIT_KEYS.map((k) => [k, median(values[k])])) as Record<LimitKey, number | null>;
  const over = Object.fromEntries(LIMIT_KEYS.map((k) => [k, values[k].length])) as Record<LimitKey, number>;
  const enough = mergedJobs.length >= MIN_MERGED;
  const limits: Limits = {};
  const lines = {} as Record<LimitKey, string>;
  for (const key of LIMIT_KEYS) {
    const m = medians[key];
    if (!enough) {
      lines[key] = `no default: needs ${MIN_MERGED} merged jobs, have ${mergedJobs.length}`;
    } else if (m === null) {
      lines[key] = `no default: none of the ${mergedJobs.length} merged jobs has this figure`;
    } else if (m <= 0) {
      lines[key] = `no default: the median of ${over[key]} merged jobs is 0`;
    } else {
      const limit = roundUp(key, m * DEFAULT_MULTIPLE);
      limits[key] = limit;
      const left = mergedJobs.length - over[key];
      const what = key === 'stepCost' ? ' of each job\'s costliest step' : '';
      lines[key] = `${DEFAULT_MULTIPLE} x median ${limitWords(key, m)}${what} from ${over[key]} merged jobs${left > 0 ? ` (${left} left out: a run has no figure)` : ''} = ${limitWords(key, limit)}`;
    }
  }
  return { enough, merged: mergedJobs.length, needs: MIN_MERGED, medians, over, limits, lines };
}

// ---------------------------------------------------------------------------------------------------------- which limits

export type BudgetSource = 'project' | 'repo' | 'settings' | 'history';
export interface EffectiveBudget {
  /** Each limit in force, with what Continue added to it: a missing one is no limit. */
  limits: Limits;
  /** How much Continue raises each by. */
  raise: Record<LimitKey, number>;
  source: Partial<Record<LimitKey, BudgetSource>>;
}

/** The limits in force: per limit, the project's, else the repo's, else Options', else the history default; then the job's extra. */
export function effectiveBudget(s: { defaults?: BudgetDefaults | null; settings?: Budget | null; repo?: Budget | null; project?: Budget | null; extra?: Limits | null }): EffectiveBudget {
  const layers: [BudgetSource, Budget | null | undefined][] = [
    ['project', s.project],
    ['repo', s.repo],
    ['settings', s.settings],
    ['history', s.defaults ? s.defaults.limits : null],
  ];
  const limits: Limits = {};
  const source: Partial<Record<LimitKey, BudgetSource>> = {};
  const raise = { ...DEFAULT_RAISE };
  for (const key of LIMIT_KEYS) {
    const layer = layers.find(([, b]) => typeof b?.[key] === 'number');
    if (layer?.[1]?.[key] !== undefined) {
      limits[key] = (layer[1][key] as number) + (s.extra?.[key] ?? 0);
      source[key] = layer[0];
    }
    const raised = [s.project, s.repo, s.settings].map((b) => b?.raiseBy?.[key]).find((v) => typeof v === 'number');
    if (raised !== undefined) raise[key] = raised;
  }
  return { limits, raise, source };
}

// ---------------------------------------------------------------------------------------------------------- the check

export interface BudgetHitInfo {
  limit: LimitKey;
  /** What the job has used so far, in the limit's own unit (dollars, rounds, minutes). */
  spent: number;
  /** The limit that was reached (with whatever Continue has added). */
  max: number;
  /**
   * How much Continue raises it by: the stated amount, and more where the run went past the limit by more than that, so the
   * next check isn't a pause at once.
   */
  raiseBy: number;
}

/**
 * The first limit the job has reached, in the order cost, retries, running time, one step's cost; null when none is, or none
 * is set. `runs` are the job's own (ended ones count). `nextStep` is the step about to start: the rounds limit only stops a
 * fix or a recheck, and counts rounds (distinct sessions), not runs; `resumes` is the session the run about to start resumes
 * (null for a new one): resuming a round already counted is that round carrying on, never a new one, so it isn't held on the
 * rounds limit. The step's cost is its runs summed (one session of one step). Reached means used up: spent at or past the limit.
 */
export function budgetHit(runs: CostRun[], e: EffectiveBudget, nextStep: string, resumes: string | null = null): BudgetHitInfo | null {
  const mine = jobRuns(runs);
  const own = ownCostsOf(mine);
  const ended = mine.filter((r) => r.endedAt !== null);
  const lastEnded = ended.at(-1);
  const rounds = roundSessions(mine);
  const spent: Record<LimitKey, number | null> = {
    cost: sum(mine.map((r) => own.get(r.id) ?? null)) ?? 0,
    retries: isRetry(nextStep) && !(resumes !== null && rounds.has(resumes)) ? rounds.size : null,
    runMinutes: (sum(ended.map(durationOf)) ?? 0) / 60_000,
    stepCost: lastEnded ? (stepCosts(mine, own).get(`${lastEnded.step}\u0000${lastEnded.sessionId}`) ?? null) : null,
  };
  for (const key of LIMIT_KEYS) {
    const max = e.limits[key];
    const used = spent[key];
    if (max === undefined || used === null || used < max) continue;
    return { limit: key, spent: used, max, raiseBy: roundUp(key, e.raise[key] + (used - max)) };
  }
  return null;
}

// ---------------------------------------------------------------------------------------------------------- the card

/**
 * The card's one line: "Job cost $4.10 reached its limit of $4.00", "Fix and recheck rounds (3) reached their limit of 3",
 * "Running time (95 min) reached its limit of 90 min". Rounds are a bare count, so the unit is not said twice.
 */
export function budgetLine(w: { limit: LimitKey; spent: number; max: number }): string {
  if (w.limit === 'retries') return `${LIMIT_LABEL.retries} (${w.spent}) reached their limit of ${w.max}`;
  if (w.limit === 'cost') return `${LIMIT_LABEL.cost} ${limitWords('cost', w.spent)} reached its limit of ${limitWords('cost', w.max)}`;
  return `${LIMIT_LABEL[w.limit]} (${limitWords(w.limit, w.spent)}) reached its limit of ${limitWords(w.limit, w.max)}`;
}

/** The badge's few words: "job cost $4.10 of $4.00", "fix and recheck rounds 3 of 3". */
export const budgetShort = (w: { limit: LimitKey; spent: number; max: number }): string =>
  w.limit === 'retries'
    ? `${LIMIT_LABEL.retries.toLowerCase()} ${w.spent} of ${w.max}`
    : `${LIMIT_LABEL[w.limit].toLowerCase()} ${limitWords(w.limit, w.spent)} of ${limitWords(w.limit, w.max)}`;

/** What Continue's button says: "Continue (+$2.00)". */
export const continueLabel = (w: { limit: LimitKey; raiseBy: number }): string => `Continue (+${limitWords(w.limit, w.raiseBy)})`;

const HANDOFF_MAX = 1500;
const firstLines = (text: string, n: number): string[] =>
  text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l !== '')
    .slice(0, n);

/**
 * What has been done so far, short, from the job's work files (the ones that exist): the steps that ran, summary.md, the
 * done-when's first lines, the plan's, and findings.md's headings. Cut, and every secret `[hidden]`. No model call.
 */
export function budgetHandoff(stepsRun: string[], files: { summary?: string | null; doneWhen?: string | null; plan?: string | null; findings?: string | null }): string {
  const parts: string[] = [];
  if (stepsRun.length > 0) parts.push(`Steps run so far: ${stepsRun.join(', ')}.`);
  if (files.summary) parts.push(`summary.md: ${firstLines(files.summary, 4).join(' / ')}`);
  if (files.doneWhen) parts.push(`done-when.md: ${firstLines(files.doneWhen, 4).join(' / ')}`);
  if (files.plan) parts.push(`plan.md: ${firstLines(files.plan, 4).join(' / ')}`);
  if (files.findings) {
    const headings = files.findings.split(/\r?\n/).filter((l) => l.startsWith('#')).slice(0, 6);
    if (headings.length > 0) parts.push(`findings.md: ${headings.join(' / ')}`);
  }
  if (parts.length === 0) return 'Nothing has been written to the work files yet.';
  const text = parts.join('\n');
  return maskSecrets(text.length > HANDOFF_MAX ? `${text.slice(0, HANDOFF_MAX)}…` : text, '[hidden]').text;
}
