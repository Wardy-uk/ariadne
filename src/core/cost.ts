// Cost telemetry, pure: every figure on the job screen, the Cost screen and `ctl cost` is worked out here from the step
// runs the store already keeps. No I/O and no clock (callers pass `now`, in ms). Cost is ALWAYS what claude reported
// (`total_cost_usd`, and `modelUsage[model].costUSD`): never a price table. On a claude.ai seat it is an API-equivalent
// estimate, not a bill, and every surface says so (`API_EQUIVALENT`). A figure a run lacks is null, shown "-", never 0.

import type { Job } from './job.js';
import { leanOf } from './lean.js';
import { README_REVIEW, type RiskMeasures, type RiskTier, tierOf } from './risk.js';

export const API_EQUIVALENT = "API-equivalent cost (Claude's list-price estimate; on a seat, not a bill)";
export const TOO_FEW_RUNS = 10;
export const TOO_FEW_TEXT = 'too few runs to tell';
export const REWORK_DEFINITION =
  'Rework % = (fix runs + build re-runs after a send-back + review or recheck runs after a fix) ÷ the first build run, by API-equivalent cost × 100.';
export const WINDOW_NOTE = "A window reading is a percentage of the seat's limit; ARIADNE cannot convert it to tokens.";
export const PRICING_NOTE = 'From the cost Claude reported per model; no prices are built in.';
export const REVIEW_NOTE =
  "Review findings aren't stored, so 'findings raised' means a fix run followed the review. Jobs differ in size (build tokens are shown beside each), so this split is observational, not a controlled comparison.";

/** The stages that run claude and so cost something. The app's own steps (open-pr, check-pr, leave-update) never do. */
export const STAGES = ['understand', 'plan', 'build', 'review', 'fix', 'recheck', 'update', 'plan-phase', 'chat'] as const;
export type CostStage = (typeof STAGES)[number];
export const isStage = (step: string): step is CostStage => (STAGES as readonly string[]).includes(step);

export interface ModelUsageEntry {
  costUsd: number | null;
  input: number | null;
  output: number | null;
  cacheCreation: number | null;
  cacheRead: number | null;
}
/** The result event's `modelUsage`, by model id. A session total, like `total_cost_usd` (docs/claude-cli.md). */
export type ModelUsage = Record<string, ModelUsageEntry>;

/** The fields of a step run the figures need (a `StepRun` fits). */
export interface CostRun {
  id: number;
  jobId: string;
  step: string;
  sessionId: string;
  startedAt: string;
  endedAt: string | null;
  outcome: string | null;
  durationMs: number | null;
  numTurns?: number | null;
  costUsd: number | null;
  model: string | null;
  effort: string | null;
  modelUsed: string | null;
  inputTokens?: number | null;
  outputTokens?: number | null;
  cacheCreationTokens?: number | null;
  cacheReadTokens?: number | null;
  modelUsage?: ModelUsage | null;
}

export type Delivered = 'merged' | 'answered' | 'not-delivered';
/** The facts about a job the figures need. */
export interface CostJob {
  id: string;
  title: string | null;
  project: string | null;
  delivered: Delivered;
  /** When the job ended (done); null while it is still going. */
  endedAt: string | null;
  /** The job ran the lean lane (D58): present, and true, only on one that did. */
  lean?: boolean;
  /** The risk tier ARIADNE decided from the changed files (src/core/risk.ts), and what happened after it: present only on a job that has one. */
  risk?: RiskTier;
  riskMeasures?: RiskMeasures;
}

/** Merged is Done with nothing closed and no outcome; an answered job (a finding, no code) is neither delivered nor not. */
export function costJobOf(job: Job): CostJob {
  const done = job.stage === 'done';
  // A planning job ends in Done (not closed) when its phase is added: it opens no PR, so it is no delivered change.
  const noCode = job.outcome?.kind === 'answer' || job.kind === 'plan-phase';
  const delivered: Delivered = !done || job.closed !== null ? 'not-delivered' : noCode ? 'answered' : job.outcome ? 'not-delivered' : 'merged';
  const tier = tierOf(job);
  return {
    id: job.id,
    title: job.title,
    project: job.project?.project ?? null,
    delivered,
    endedAt: done ? job.stageSince : null,
    ...(leanOf(job) ? { lean: true } : {}),
    ...(tier !== null && job.risk ? { risk: tier, riskMeasures: { ...job.risk.measures } } : {}),
  };
}

// ---------------------------------------------------------------------------------------------------------- numbers

export const sum = (xs: (number | null | undefined)[]): number | null => {
  const known = xs.filter((x): x is number => typeof x === 'number');
  return known.length === 0 ? null : known.reduce((a, b) => a + b, 0);
};
const mean = (xs: (number | null)[]): number | null => {
  const known = xs.filter((x): x is number => x !== null);
  return known.length === 0 ? null : known.reduce((a, b) => a + b, 0) / known.length;
};
export function median(xs: number[]): number | null {
  if (xs.length === 0) return null;
  const s = [...xs].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 === 1 ? (s[mid] as number) : ((s[mid - 1] as number) + (s[mid] as number)) / 2;
}
const byId = <T extends { id: number }>(runs: T[]): T[] => [...runs].sort((a, b) => a.id - b.id);

/**
 * Each run's own cost, by run id. `total_cost_usd` on a resumed session is the session's running total, so a run's own
 * share is its figure less the last figure reported before it in the same session. Null where the run reported none.
 */
export function ownCostsOf(runs: Pick<CostRun, 'id' | 'sessionId' | 'costUsd'>[]): Map<number, number | null> {
  const lastBySession = new Map<string, number>();
  const own = new Map<number, number | null>();
  for (const r of byId(runs)) {
    if (r.costUsd === null) {
      own.set(r.id, null);
      continue;
    }
    own.set(r.id, Math.max(0, r.costUsd - (lastBySession.get(r.sessionId) ?? 0)));
    lastBySession.set(r.sessionId, r.costUsd);
  }
  return own;
}

/**
 * Each run's own cost per model. `modelUsage` is a session total too (tried on claude 2.1.341, 17 Dec 2026), so the
 * same subtraction applies, model by model. Null for a run with no `modelUsage`. A session resumed from a run saved
 * before this was recorded gets the whole total as its own (nothing earlier to subtract): rare, and never negative.
 * The `usage` token counts are NOT cumulative (they are the run's own), so they are never subtracted.
 */
export function ownModelCostsOf(runs: Pick<CostRun, 'id' | 'sessionId' | 'modelUsage'>[]): Map<number, Record<string, number> | null> {
  const last = new Map<string, ModelUsage>();
  const own = new Map<number, Record<string, number> | null>();
  for (const r of byId(runs)) {
    if (!r.modelUsage) {
      own.set(r.id, null);
      continue;
    }
    const before = last.get(r.sessionId) ?? {};
    const mine: Record<string, number> = {};
    for (const [model, u] of Object.entries(r.modelUsage)) {
      if (u.costUsd !== null) mine[model] = Math.max(0, u.costUsd - (before[model]?.costUsd ?? 0));
    }
    own.set(r.id, mine);
    last.set(r.sessionId, r.modelUsage);
  }
  return own;
}

/** A run's tokens: in, out, cache (creation + read) and the total. Null where nothing was recorded. */
export function tokensOf(r: CostRun): { in: number | null; out: number | null; cache: number | null; total: number | null } {
  const inn = r.inputTokens ?? null;
  const out = r.outputTokens ?? null;
  const cache = sum([r.cacheCreationTokens, r.cacheReadTokens]);
  return { in: inn, out, cache, total: sum([inn, out, cache]) };
}

function modelLabel(r: CostRun, ownModel: Record<string, number> | null | undefined): string | null {
  const names = ownModel ? Object.entries(ownModel).filter(([, c]) => c > 0).map(([m]) => m) : [];
  if (names.length > 1) return names.sort().join(' + ');
  return r.modelUsed ?? r.model ?? null;
}
const effortOf = (r: CostRun): string | null => r.effort ?? null;
export const durationOf = (r: CostRun): number | null =>
  r.durationMs ?? (r.endedAt !== null ? Math.max(0, Date.parse(r.endedAt) - Date.parse(r.startedAt)) : null);

/** The runs that cost something, in order: claude stages only. */
export const stageRuns = (runs: CostRun[]): CostRun[] => byId(runs).filter((r) => isStage(r.step));
export const jobRuns = (runs: CostRun[]): CostRun[] => stageRuns(runs).filter((r) => r.jobId !== 'chat');

// ---------------------------------------------------------------------------------------------------------- formatting

export const usd = (n: number | null | undefined): string => (n === null || n === undefined ? '-' : `$${n.toFixed(2)}`);
export const pct = (n: number | null | undefined): string => (n === null || n === undefined ? '-' : `${Math.round(n)}%`);
export function tokens(n: number | null | undefined): string {
  if (n === null || n === undefined) return '-';
  if (n < 1000) return String(Math.round(n));
  return n < 1_000_000 ? `${(n / 1000).toFixed(1)}k` : `${(n / 1_000_000).toFixed(2)}M`;
}
export function dur(ms: number | null | undefined): string {
  if (ms === null || ms === undefined) return '-';
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s} s`;
  const m = Math.round(s / 60);
  return m < 60 ? `${m} min` : `${Math.floor(m / 60)} h ${String(m % 60).padStart(2, '0')}`;
}
const plural = (n: number, word: string): string => `${n} ${word}${n === 1 ? '' : 's'}`;
const dash = (s: string | null | undefined): string => (s === null || s === undefined || s === '' ? '-' : s);

// ---------------------------------------------------------------------------------------------------------- job table

export interface CostRow {
  kind: 'run' | 'subtotal' | 'total';
  stage: string;
  runId: number | null;
  model: string | null;
  effort: string | null;
  tokensIn: number | null;
  tokensOut: number | null;
  tokensCache: number | null;
  costUsd: number | null;
  durationMs: number | null;
  runs: number;
  /** A run in this row reported no cost: the figure is what the others reported, not the whole. */
  incomplete: boolean;
}
export interface JobCostTable {
  rows: CostRow[];
  total: CostRow;
  incomplete: boolean;
}

const rowOf = (kind: CostRow['kind'], stage: string, rows: CostRow[]): CostRow => ({
  kind,
  stage,
  runId: null,
  model: null,
  effort: null,
  tokensIn: sum(rows.map((r) => r.tokensIn)),
  tokensOut: sum(rows.map((r) => r.tokensOut)),
  tokensCache: sum(rows.map((r) => r.tokensCache)),
  costUsd: sum(rows.map((r) => r.costUsd)),
  durationMs: sum(rows.map((r) => r.durationMs)),
  runs: rows.reduce((n, r) => n + r.runs, 0),
  incomplete: rows.some((r) => r.incomplete),
});

/**
 * A job's table: one row per run (grouped by stage in the order they run), a subtotal after any stage that ran more
 * than once, and a total that is the sum of the run rows. A figure a run lacks is null; a total with a cost-less run is
 * `incomplete`, never counted as 0.
 */
export function jobCostTable(runs: CostRun[]): JobCostTable {
  const mine = jobRuns(runs);
  const own = ownCostsOf(mine);
  const ownModel = ownModelCostsOf(mine);
  const runRows: CostRow[] = [];
  const rows: CostRow[] = [];
  for (const stage of STAGES) {
    const inStage = mine.filter((r) => r.step === stage).map((r): CostRow => {
      const t = tokensOf(r);
      const cost = own.get(r.id) ?? null;
      return {
        kind: 'run',
        stage,
        runId: r.id,
        model: modelLabel(r, ownModel.get(r.id)),
        effort: effortOf(r),
        tokensIn: t.in,
        tokensOut: t.out,
        tokensCache: t.cache,
        costUsd: cost,
        durationMs: durationOf(r),
        runs: 1,
        incomplete: cost === null,
      };
    });
    runRows.push(...inStage);
    rows.push(...inStage);
    if (inStage.length > 1) rows.push(rowOf('subtotal', stage, inStage));
  }
  const total = rowOf('total', 'Total', runRows);
  return { rows, total, incomplete: total.incomplete };
}

// ---------------------------------------------------------------------------------------------------------- send-back, rework

/** A re-run of a step after an earlier run of it finished: Nick sent it back. A resume after a stop or question isn't. */
function isRerun(r: CostRun, all: CostRun[]): boolean {
  return all.some((p) => p.id < r.id && p.step === r.step && p.outcome === 'finished');
}
/** Send-backs: plan or build run again after one finished. */
export const sendBacksOf = (runs: CostRun[]): number => runs.filter((r) => (r.step === 'plan' || r.step === 'build') && isRerun(r, runs)).length;

export interface JobRework {
  jobId: string;
  /** Null with no build run, or when a run it counts reported no cost. */
  percent: number | null;
  incomplete: boolean;
  why: string | null;
  reworkUsd: number | null;
  firstBuildUsd: number | null;
  fixRuns: number;
  buildReruns: number;
  reviewsAfterFix: number;
  buildKey: string | null;
  reviewModel: string | null;
}

/**
 * Rework as a percentage of the first build run: (fix runs + build runs after a send-back + review or recheck runs after
 * the first fix) ÷ the first build run, by cost. Nothing counted gives 0. A counted run, or the first build, with no
 * cost gives no figure and `incomplete`.
 */
export function reworkOf(jobId: string, runs: CostRun[], own?: Map<number, number | null>): JobRework {
  const mine = jobRuns(runs).filter((r) => r.jobId === jobId);
  const cost = own ?? ownCostsOf(runs);
  const ownModel = ownModelCostsOf(mine);
  const firstBuild = mine.find((r) => r.step === 'build') ?? null;
  const firstFix = mine.find((r) => r.step === 'fix') ?? null;
  const fixes = mine.filter((r) => r.step === 'fix');
  const reruns = mine.filter((r) => r.step === 'build' && isRerun(r, mine));
  const reviews = firstFix ? mine.filter((r) => (r.step === 'review' || r.step === 'recheck') && r.id > firstFix.id) : [];
  const counted = [...fixes, ...reruns, ...reviews];
  const review = mine.find((r) => r.step === 'review') ?? null;
  const base = {
    jobId,
    fixRuns: fixes.length,
    buildReruns: reruns.length,
    reviewsAfterFix: reviews.length,
    buildKey: firstBuild ? `${dash(modelLabel(firstBuild, ownModel.get(firstBuild.id)))}, ${dash(effortOf(firstBuild))}` : null,
    reviewModel: review ? modelLabel(review, ownModel.get(review.id)) : null,
  };
  const firstBuildUsd = firstBuild ? (cost.get(firstBuild.id) ?? null) : null;
  if (firstBuild === null) return { ...base, percent: null, incomplete: false, why: 'no build run', reworkUsd: null, firstBuildUsd };
  const costs = counted.map((r) => cost.get(r.id) ?? null);
  if (firstBuildUsd === null || costs.some((c) => c === null)) {
    return { ...base, percent: null, incomplete: true, why: 'a run it counts has no cost', reworkUsd: sum(costs), firstBuildUsd };
  }
  const reworkUsd = costs.reduce((a: number, c) => a + (c ?? 0), 0);
  return { ...base, percent: firstBuildUsd === 0 ? null : (reworkUsd / firstBuildUsd) * 100, incomplete: firstBuildUsd === 0, why: firstBuildUsd === 0 ? 'the first build cost 0' : null, reworkUsd, firstBuildUsd };
}

export interface Stat {
  /** Jobs the average and median are over. */
  n: number;
  average: number | null;
  median: number | null;
  /** Jobs left out because they have no figure (incomplete, or no build). */
  excluded: number;
}
const statOf = (values: (number | null)[]): Stat => {
  const known = values.filter((v): v is number => v !== null);
  return { n: known.length, average: mean(known), median: median(known), excluded: values.length - known.length };
};

export interface ReworkSummary {
  jobs: JobRework[];
  overall: Stat;
  byBuild: { key: string; stat: Stat }[];
  byReview: { key: string; stat: Stat }[];
}
function grouped(items: JobRework[], key: (j: JobRework) => string | null): { key: string; stat: Stat }[] {
  const groups = new Map<string, JobRework[]>();
  for (const j of items) {
    const k = key(j);
    if (k !== null) groups.set(k, [...(groups.get(k) ?? []), j]);
  }
  return [...groups.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([k, js]) => ({ key: k, stat: statOf(js.map((j) => j.percent)) }));
}
export function reworkSummary(runs: CostRun[]): ReworkSummary {
  const own = ownCostsOf(runs);
  const ids = [...new Set(jobRuns(runs).map((r) => r.jobId))];
  const jobs = ids.map((id) => reworkOf(id, runs, own));
  return { jobs, overall: statOf(jobs.map((j) => j.percent)), byBuild: grouped(jobs, (j) => j.buildKey), byReview: grouped(jobs, (j) => j.reviewModel) };
}

// ---------------------------------------------------------------------------------------------------------- cost to delivered

export type Period = 'today' | '7d' | '30d' | 'all';
export const PERIODS: Period[] = ['today', '7d', '30d', 'all'];
export const PERIOD_LABEL: Record<Period, string> = { today: 'Today', '7d': '7 days', '30d': '30 days', all: 'All time' };
const DAY = 86_400_000;
/** The period's start in ms: local midnight for today. */
export function periodStart(period: Period, now: number): number {
  if (period === 'all') return -Infinity;
  if (period === '7d') return now - 7 * DAY;
  if (period === '30d') return now - 30 * DAY;
  const d = new Date(now);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}
export const parsePeriod = (text: string): Period | null => (PERIODS as string[]).includes(text) ? (text as Period) : null;

export interface JobCost {
  id: string;
  title: string | null;
  project: string | null;
  delivered: Delivered;
  /** Every stage run on the job, send-back re-runs included, as reported. With a cost-less run, what the others reported. */
  costUsd: number;
  incomplete: boolean;
  runs: number;
  sendBacks: number;
  /** Fix runs on the job: the rounds of fixing after a review. */
  fixRuns: number;
  endedAt: string | null;
  lean?: boolean;
  /** The job's risk tier and its recorded outcome measures: present only where ARIADNE decided one. */
  risk?: RiskTier;
  riskMeasures?: RiskMeasures;
  /** The job's review runs: how many, what they cost (null when any run reported none), how long they took, the first one's model. */
  review?: { runs: number; costUsd: number | null; ms: number | null; model: string | null };
}

/** One lane's cost to delivered (D58): the lean lane against the full process, over merged jobs. */
export interface LaneStat {
  lane: 'lean' | 'full';
  stat: Stat;
  /** Merged jobs in the lane, complete or not: what the figure is over. */
  jobs: number;
  fixRunsPerJob: number;
  sendBacksPerJob: number;
  /** Fewer than ten merged jobs: no lane is judged on that few. */
  tooFew: boolean;
}
export const TOO_FEW_JOBS = 10;
export interface DeliveredSummary {
  jobs: JobCost[];
  totalUsd: number;
  deliveredUsd: number;
  undeliveredUsd: number;
  answeredUsd: number;
  /** Undelivered spend as a share of all spend (0 to 100); null with no spend. */
  undeliveredShare: number | null;
  incomplete: boolean;
  byProject: { project: string; stat: Stat }[];
  byPeriod: Record<Period, Stat>;
  /** Lean against full, merged jobs only; a lane with none is left out. */
  byLane: LaneStat[];
  /** Low risk against normal, merged jobs only, both tiers always (src/core/risk.ts). */
  byRisk: RiskComparison;
}

/** One job's cost to delivered: the sum of all its runs. Delivered is false for a job not merged. */
export function jobCostOf(job: CostJob, runs: CostRun[], own?: Map<number, number | null>): JobCost {
  const mine = jobRuns(runs).filter((r) => r.jobId === job.id);
  const cost = own ?? ownCostsOf(runs);
  const costs = mine.map((r) => cost.get(r.id) ?? null);
  const last = mine.at(-1);
  const reviews = mine.filter((r) => r.step === 'review');
  const reviewCosts = reviews.map((r) => cost.get(r.id) ?? null);
  const reviewTimes = reviews.map(durationOf);
  return {
    id: job.id,
    title: job.title,
    project: job.project,
    delivered: job.delivered,
    costUsd: sum(costs) ?? 0,
    incomplete: costs.some((c) => c === null),
    runs: mine.length,
    sendBacks: sendBacksOf(mine),
    fixRuns: mine.filter((r) => r.step === 'fix').length,
    endedAt: job.endedAt ?? last?.endedAt ?? last?.startedAt ?? null,
    ...(job.lean === true ? { lean: true } : {}),
    ...(job.risk ? { risk: job.risk, riskMeasures: job.riskMeasures ?? { findings: 0, fixRounds: 0, sendBacks: 0, reopened: 0 } } : {}),
    ...(reviews.length > 0
      ? {
          review: {
            runs: reviews.length,
            // A review run with no reported cost or time makes the figure unknown, never a partial sum shown as the whole.
            costUsd: reviewCosts.some((c) => c === null) ? null : sum(reviewCosts),
            ms: reviewTimes.some((t) => t === null) ? null : sum(reviewTimes),
            model: reviews[0]?.model ?? null,
          },
        }
      : {}),
  };
}

// ---------------------------------------------------------------------------------------------------------- risk tier

/** One tier's merged jobs: what the review cost and took, and what happened after it. Every figure is over `jobs`. */
export interface RiskStat {
  tier: RiskTier;
  /** Merged jobs of this tier: what every figure below is over. */
  jobs: number;
  /** Fewer than ten: "too few jobs to tell". */
  tooFew: boolean;
  /** The review's API-equivalent cost per job (jobs with a review cost only; the rest are `excluded`). */
  reviewCost: Stat;
  /** Average time the reviews took, over the jobs with a figure. */
  avgReviewMs: number | null;
  findingsPerJob: number | null;
  fixRoundsPerJob: number | null;
  sendBacksPerJob: number | null;
  reopenedPerJob: number | null;
}
export interface RiskComparison {
  /** Low then normal, always both, so the screen reads side by side; a tier with no merged job has `jobs: 0` and no figures. */
  tiers: RiskStat[];
  /** Merged jobs with no tier (built before the tier, or never built): in neither column. */
  untiered: number;
}

/**
 * Low against normal over merged jobs: the tier each job was decided as (from its changed files, never its size) and the
 * outcome measures the machine recorded for it. Observational: jobs differ in size, and nothing here is a controlled trial.
 */
export function riskComparison(merged: JobCost[]): RiskComparison {
  const per = (xs: number[]): number | null => (xs.length === 0 ? null : xs.reduce((a, b) => a + b, 0) / xs.length);
  const tiers = (['low', 'normal'] as const).map((tier): RiskStat => {
    const jobs = merged.filter((j) => j.risk === tier);
    const m = (k: keyof RiskMeasures): number | null => per(jobs.map((j) => j.riskMeasures?.[k] ?? 0));
    const times = jobs.flatMap((j) => (j.review?.ms == null ? [] : [j.review.ms]));
    return {
      tier,
      jobs: jobs.length,
      tooFew: jobs.length < TOO_FEW_JOBS,
      reviewCost: statOf(jobs.map((j) => j.review?.costUsd ?? null)),
      avgReviewMs: per(times),
      findingsPerJob: m('findings'),
      fixRoundsPerJob: m('fixRounds'),
      sendBacksPerJob: m('sendBacks'),
      reopenedPerJob: m('reopened'),
    };
  });
  return { tiers, untiered: merged.filter((j) => j.risk === undefined).length };
}

/** Lean against full over merged jobs: each lane's average and median, its job count, and its fix runs and send-backs per job. */
function laneStats(merged: JobCost[]): LaneStat[] {
  const lane = (name: LaneStat['lane'], jobs: JobCost[]): LaneStat[] =>
    jobs.length === 0
      ? []
      : [
          {
            lane: name,
            stat: statOf(jobs.map((j) => (j.incomplete ? null : j.costUsd))),
            jobs: jobs.length,
            fixRunsPerJob: jobs.reduce((n, j) => n + j.fixRuns, 0) / jobs.length,
            sendBacksPerJob: jobs.reduce((n, j) => n + j.sendBacks, 0) / jobs.length,
            tooFew: jobs.length < TOO_FEW_JOBS,
          },
        ];
  return [...lane('lean', merged.filter((j) => j.lean === true)), ...lane('full', merged.filter((j) => j.lean !== true))];
}

export function costToDelivered(jobs: CostJob[], runs: CostRun[], now: number): DeliveredSummary {
  const own = ownCostsOf(runs);
  const all = jobs.map((j) => jobCostOf(j, runs, own)).filter((j) => j.runs > 0);
  const spend = (d: Delivered): number => all.filter((j) => j.delivered === d).reduce((n, j) => n + j.costUsd, 0);
  const totalUsd = all.reduce((n, j) => n + j.costUsd, 0);
  const merged = all.filter((j) => j.delivered === 'merged');
  const figure = (j: JobCost): number | null => (j.incomplete ? null : j.costUsd);
  const projects = [...new Set(merged.map((j) => j.project ?? '(no project)'))].sort();
  const inPeriod = (p: Period) => (j: JobCost): boolean => Date.parse(j.endedAt ?? '') >= periodStart(p, now);
  return {
    jobs: all,
    totalUsd,
    deliveredUsd: spend('merged'),
    undeliveredUsd: spend('not-delivered'),
    answeredUsd: spend('answered'),
    undeliveredShare: totalUsd === 0 ? null : (spend('not-delivered') / totalUsd) * 100,
    incomplete: all.some((j) => j.incomplete),
    byProject: projects.map((p) => ({ project: p, stat: statOf(merged.filter((j) => (j.project ?? '(no project)') === p).map(figure)) })),
    byPeriod: Object.fromEntries(PERIODS.map((p) => [p, statOf(merged.filter(inPeriod(p)).map(figure))])) as Record<Period, Stat>,
    byLane: laneStats(merged),
    byRisk: riskComparison(merged),
  };
}

// ---------------------------------------------------------------------------------------------------------- the period

export interface StageShare {
  stage: string;
  runs: number;
  tokens: number | null;
  tokenShare: number | null;
  costUsd: number | null;
  costShare: number | null;
}
export interface PeriodSummary {
  period: Period;
  runs: number;
  totalTokens: number | null;
  totalCostUsd: number | null;
  /** Runs with no cost / no tokens recorded: left out of the totals, never counted as 0. */
  noCostRuns: number;
  noTokenRuns: number;
  stages: StageShare[];
  perDay: { day: string; costUsd: number }[];
  perWeek: { week: string; costUsd: number }[];
}
export interface Projection {
  /** Always true: the 30-day figure is an estimate. */
  estimate: true;
  daysUsed: number;
  dailyAverageUsd: number | null;
  projected30Usd: number | null;
}

const localDay = (ms: number): string => {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};
/** The Monday of the local week a time falls in, as a day. */
const localWeek = (ms: number): string => {
  const d = new Date(ms);
  d.setDate(d.getDate() - ((d.getDay() + 6) % 7));
  return localDay(d.getTime());
};
const share = (part: number | null, whole: number | null): number | null => (part === null || whole === null || whole === 0 ? null : (part / whole) * 100);

/** Share of tokens and of API-equivalent cost by stage over the period (chat's runs are a stage of their own), and the daily and weekly cost. */
export function periodSummary(runs: CostRun[], period: Period, now: number): PeriodSummary {
  const own = ownCostsOf(runs);
  const from = periodStart(period, now);
  const inside = stageRuns(runs).filter((r) => Date.parse(r.startedAt) >= from && Date.parse(r.startedAt) <= now);
  const totalTokens = sum(inside.map((r) => tokensOf(r).total));
  const totalCostUsd = sum(inside.map((r) => own.get(r.id) ?? null));
  const stages = STAGES.flatMap((stage): StageShare[] => {
    const s = inside.filter((r) => r.step === stage);
    if (s.length === 0) return [];
    const t = sum(s.map((r) => tokensOf(r).total));
    const c = sum(s.map((r) => own.get(r.id) ?? null));
    return [{ stage, runs: s.length, tokens: t, tokenShare: share(t, totalTokens), costUsd: c, costShare: share(c, totalCostUsd) }];
  });
  const bucket = (key: (ms: number) => string): { key: string; costUsd: number }[] => {
    const m = new Map<string, number>();
    for (const r of inside) {
      const c = own.get(r.id) ?? null;
      if (c !== null) m.set(key(Date.parse(r.startedAt)), (m.get(key(Date.parse(r.startedAt))) ?? 0) + c);
    }
    return [...m.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([k, costUsd]) => ({ key: k, costUsd }));
  };
  return {
    period,
    runs: inside.length,
    totalTokens,
    totalCostUsd,
    noCostRuns: inside.filter((r) => (own.get(r.id) ?? null) === null).length,
    noTokenRuns: inside.filter((r) => tokensOf(r).total === null).length,
    stages,
    perDay: bucket(localDay).map((b) => ({ day: b.key, costUsd: b.costUsd })),
    perWeek: bucket(localWeek).map((b) => ({ week: b.key, costUsd: b.costUsd })),
  };
}

/**
 * The 30-day figure: the last 7 days' cost, averaged per day (over the days since the first run when there are fewer
 * than 7), times 30. An estimate from the cost Claude reported per model; no prices are built in. Uses every run, not
 * the chosen period.
 */
export function projection(runs: CostRun[], now: number): Projection {
  const own = ownCostsOf(runs);
  const costed = stageRuns(runs).filter((r) => (own.get(r.id) ?? null) !== null);
  const first = costed.reduce((m, r) => Math.min(m, Date.parse(r.startedAt)), Infinity);
  if (costed.length === 0) return { estimate: true, daysUsed: 0, dailyAverageUsd: null, projected30Usd: null };
  const daysUsed = Math.min(7, Math.max(1, Math.ceil((now - first) / DAY)));
  const recent = costed.filter((r) => Date.parse(r.startedAt) >= now - 7 * DAY && Date.parse(r.startedAt) <= now);
  const daily = (sum(recent.map((r) => own.get(r.id) ?? null)) ?? 0) / daysUsed;
  return { estimate: true, daysUsed, dailyAverageUsd: daily, projected30Usd: daily * 30 };
}

// ---------------------------------------------------------------------------------------------------------- effort

export interface Rate {
  count: number;
  of: number;
  pct: number | null;
}
const rate = (count: number, of: number): Rate => ({ count, of, pct: of === 0 ? null : (count / of) * 100 });

export interface EffortGroup {
  stage: string;
  model: string;
  effort: string;
  runs: number;
  /** Under TOO_FEW_RUNS: say so, draw no conclusion. */
  tooFew: boolean;
  note: string | null;
  avgTokens: number | null;
  tokenRuns: number;
  avgCostUsd: number | null;
  costRuns: number;
  avgDurationMs: number | null;
  /** The step's output needed a fix round (understand, plan, build): a fix run came later on the job. */
  fixFollowed: Rate | null;
  /** The step ran again after it finished: sent back. */
  rerun: Rate;
  /** A review raised findings: a fix run followed it (the findings count isn't stored). Reviews only. */
  findings: Rate | null;
  failed: Rate;
}

/** The same stage by model and effort: runs, averages and outcome rates, each with its run count. */
export function effortGroups(runs: CostRun[], period: Period, now: number): EffortGroup[] {
  const own = ownCostsOf(runs);
  const ownModel = ownModelCostsOf(runs);
  const from = periodStart(period, now);
  const all = jobRuns(runs);
  const byJob = new Map<string, CostRun[]>();
  for (const r of all) byJob.set(r.jobId, [...(byJob.get(r.jobId) ?? []), r]);
  const inside = all.filter((r) => Date.parse(r.startedAt) >= from && Date.parse(r.startedAt) <= now);
  const groups = new Map<string, CostRun[]>();
  for (const r of inside) {
    const k = JSON.stringify([r.step, dash(modelLabel(r, ownModel.get(r.id))), dash(effortOf(r))]);
    groups.set(k, [...(groups.get(k) ?? []), r]);
  }
  const out = [...groups.entries()].map(([k, rs]): EffortGroup => {
    const [stage, model, effort] = JSON.parse(k) as [string, string, string];
    const siblings = (r: CostRun): CostRun[] => byJob.get(r.jobId) ?? [];
    const fixLater = (r: CostRun): boolean => siblings(r).some((s) => s.step === 'fix' && s.id > r.id);
    const tok = rs.map((r) => tokensOf(r).total);
    const cost = rs.map((r) => own.get(r.id) ?? null);
    const dura = rs.map(durationOf);
    return {
      stage,
      model,
      effort,
      runs: rs.length,
      tooFew: rs.length < TOO_FEW_RUNS,
      note: rs.length < TOO_FEW_RUNS ? TOO_FEW_TEXT : null,
      avgTokens: mean(tok),
      tokenRuns: tok.filter((t) => t !== null).length,
      avgCostUsd: mean(cost),
      costRuns: cost.filter((c) => c !== null).length,
      avgDurationMs: mean(dura),
      fixFollowed: ['understand', 'plan', 'build'].includes(stage) ? rate(rs.filter(fixLater).length, rs.length) : null,
      rerun: rate(rs.filter((r) => r.outcome === 'finished' && siblings(r).some((s) => s.step === r.step && s.id > r.id)).length, rs.length),
      findings: stage === 'review' ? rate(rs.filter(fixLater).length, rs.length) : null,
      failed: rate(rs.filter((r) => r.outcome === 'failed').length, rs.length),
    };
  });
  return out.sort((a, b) => STAGES.indexOf(a.stage as CostStage) - STAGES.indexOf(b.stage as CostStage) || a.model.localeCompare(b.model) || a.effort.localeCompare(b.effort));
}

// ---------------------------------------------------------------------------------------------------------- reviews

export interface ReviewRow {
  jobId: string;
  reviewModel: string;
  reviewUsd: number | null;
  fixRounds: number;
  fixUsd: number | null;
  /** A plan or build ran again after the review: sent back. */
  sentBack: boolean;
  /** The job's size: tokens of its build runs. */
  buildTokens: number | null;
}
export interface ReviewComparison {
  /** Set when there is one review model or none: "no Sonnet reviews to compare". Then `rows` and `byModel` are empty. */
  nothingToCompare: string | null;
  rows: ReviewRow[];
  byModel: { model: string; jobs: number; avgReviewUsd: number | null; avgFixRounds: number; avgFixUsd: number | null; avgBuildTokens: number | null }[];
}

/** The family of a model id: "Opus", "Sonnet", ...; anything else as given. */
export function familyOf(model: string | null): string {
  if (model === null) return '-';
  const f = /(opus|sonnet|haiku|fable)/i.exec(model)?.[1];
  return f ? f.charAt(0).toUpperCase() + f.slice(1).toLowerCase() : model;
}

/**
 * Per job: the review's model and cost, the fix rounds and fix cost after it, any later send-back, and the job's size.
 * With reviews on one model only there is nothing to compare: it says which is missing and gives no rows.
 */
export function reviewComparison(runs: CostRun[], period: Period, now: number): ReviewComparison {
  const own = ownCostsOf(runs);
  const ownModel = ownModelCostsOf(runs);
  const from = periodStart(period, now);
  const all = jobRuns(runs);
  const rows: ReviewRow[] = [];
  for (const jobId of new Set(all.map((r) => r.jobId))) {
    const mine = all.filter((r) => r.jobId === jobId);
    const reviews = mine.filter((r) => r.step === 'review');
    const first = reviews[0];
    if (!first || Date.parse(first.startedAt) < from || Date.parse(first.startedAt) > now) continue;
    // A review saved before the model was recorded has no model to compare by: leave it out, never count it as one.
    if (modelLabel(first, ownModel.get(first.id)) === null) continue;
    const after = mine.filter((r) => r.id > first.id);
    const fixes = after.filter((r) => r.step === 'fix');
    rows.push({
      jobId,
      reviewModel: familyOf(modelLabel(first, ownModel.get(first.id))),
      reviewUsd: sum(reviews.map((r) => own.get(r.id) ?? null)),
      fixRounds: fixes.length,
      fixUsd: fixes.length === 0 ? 0 : sum(fixes.map((r) => own.get(r.id) ?? null)),
      sentBack: after.some((r) => (r.step === 'plan' || r.step === 'build') && isRerun(r, mine)),
      buildTokens: sum(mine.filter((r) => r.step === 'build').map((r) => tokensOf(r).total)),
    });
  }
  const models = [...new Set(rows.map((r) => r.reviewModel))].sort();
  if (models.length < 2) {
    const only = models[0];
    return { nothingToCompare: only === undefined ? 'no reviews to compare yet' : `no ${only === 'Opus' ? 'Sonnet' : 'Opus'} reviews to compare`, rows: [], byModel: [] };
  }
  const byModel = models.map((model) => {
    const rs = rows.filter((r) => r.reviewModel === model);
    return {
      model,
      jobs: rs.length,
      avgReviewUsd: mean(rs.map((r) => r.reviewUsd)),
      avgFixRounds: rs.reduce((n, r) => n + r.fixRounds, 0) / rs.length,
      avgFixUsd: mean(rs.map((r) => r.fixUsd)),
      avgBuildTokens: mean(rs.map((r) => r.buildTokens)),
    };
  });
  return { nothingToCompare: null, rows, byModel };
}

// ---------------------------------------------------------------------------------------------------------- the view

/** Everything the Cost screen and `ctl cost` show, worked out once. Plain data: it crosses the window's bridge. */
export interface CostView {
  label: string;
  period: Period;
  summary: PeriodSummary;
  projection: Projection;
  groups: EffortGroup[];
  review: ReviewComparison;
  delivered: DeliveredSummary;
  rework: ReworkSummary;
}

export function costView(jobs: CostJob[], runs: CostRun[], period: Period, now: number): CostView {
  return {
    label: API_EQUIVALENT,
    period,
    summary: periodSummary(runs, period, now),
    projection: projection(runs, now),
    groups: effortGroups(runs, period, now),
    review: reviewComparison(runs, period, now),
    delivered: costToDelivered(jobs, runs, now),
    rework: reworkSummary(runs),
  };
}

/** One job's cost: its table, cost to delivered and rework. */
export interface JobCostView {
  table: JobCostTable;
  cost: JobCost;
  rework: JobRework;
}
export function jobCostView(job: CostJob, runs: CostRun[]): JobCostView {
  const mine = runs.filter((r) => r.jobId === job.id);
  return { table: jobCostTable(mine), cost: jobCostOf(job, mine), rework: reworkOf(job.id, mine) };
}

// ---------------------------------------------------------------------------------------------------------- text and CSV

const deliveredWords = (c: JobCost): string =>
  c.delivered === 'merged' ? 'delivered' : c.delivered === 'answered' ? 'no code to deliver (answered or planned)' : 'not delivered (cost so far)';
const costWords = (n: number | null, incomplete: boolean): string => `${usd(n)}${incomplete ? ' (incomplete: a run has no cost)' : ''}`;
const rateWords = (r: Rate | null, tooFew: boolean): string => (r === null ? '-' : tooFew ? TOO_FEW_TEXT : `${pct(r.pct)} (${r.count} of ${r.of})`);
const statWords = (s: Stat): string =>
  s.n === 0 ? `none${s.excluded > 0 ? ` (${s.excluded} without a figure)` : ''}` : `average ${usd(s.average)}, median ${usd(s.median)} over ${s.n} job${s.n === 1 ? '' : 's'}${s.excluded > 0 ? ` (${s.excluded} left out: incomplete)` : ''}`;
const pctStatWords = (s: Stat): string =>
  s.n === 0 ? 'no figure' : `average ${pct(s.average)}, median ${pct(s.median)} over ${s.n} job${s.n === 1 ? '' : 's'}`;

/**
 * A job's own report lines on its tier: the tier, and for a low-risk job its review's cost and time set beside the README job's
 * (the reference the request names). Nothing for a job with no tier; a normal job gets only its tier and review figures.
 */
export function riskJobLines(c: JobCost): string[] {
  if (c.risk === undefined) return [];
  const review = c.review;
  const reviewWords = review === undefined ? 'no review ran' : `${familyOf(review.model)} review ${usd(review.costUsd)}, ${dur(review.ms)}`;
  const lines = [`Risk tier: ${c.risk}. ${c.risk === 'low' ? 'Low-risk review' : 'Review'}: ${reviewWords}.`];
  if (c.risk === 'low') lines.push(`  Beside the README job (${README_REVIEW.job}): its ${README_REVIEW.model} review cost ${usd(README_REVIEW.costUsd)}, ${README_REVIEW.minutes} min (a reference figure).`);
  return lines;
}

export const RISK_NOTE =
  "The tier is decided from which files changed (paths), never from the size of the diff or a model's view. Merged jobs only; jobs differ in size, so this is observational, not a controlled comparison.";
export const README_REFERENCE = `The README job (${README_REVIEW.job}): its ${README_REVIEW.model} review cost ${usd(README_REVIEW.costUsd)} and took ${README_REVIEW.minutes} min (Nick's figures, a reference, not measured here).`;

const perJob = (n: number | null): string => (n === null ? '-' : n.toFixed(1));

/** One tier's figures in a line: the jobs behind them first, and "too few jobs to tell" under ten. */
export function riskStatWords(s: RiskStat): string {
  if (s.jobs === 0) return '0 jobs: no merged job of this tier yet';
  return [
    `${plural(s.jobs, 'job')}${s.tooFew ? ' (too few jobs to tell)' : ''}`,
    `review ${s.reviewCost.n === 0 ? 'no cost figure' : `average ${usd(s.reviewCost.average)}, median ${usd(s.reviewCost.median)} over ${plural(s.reviewCost.n, 'job')}`}${s.reviewCost.excluded > 0 ? ` (${s.reviewCost.excluded} without a figure)` : ''}`,
    `average review time ${dur(s.avgReviewMs)}`,
    `a job: ${perJob(s.findingsPerJob)} findings, ${perJob(s.fixRoundsPerJob)} fix rounds, ${perJob(s.sendBacksPerJob)} send-backs, ${perJob(s.reopenedPerJob)} reopened`,
  ].join('; ');
}

/** The risk comparison as `ctl cost` prints it: low then normal, the jobs behind each, then the reference and the note. */
export function riskTierLines(c: RiskComparison): string[] {
  return [
    'Low risk against normal (merged jobs; API-equivalent cost):',
    ...c.tiers.map((s) => `  ${s.tier} risk: ${riskStatWords(s)}`),
    ...(c.untiered > 0 ? [`  ${plural(c.untiered, 'merged job')} with no tier (built before the tier, or never built) left out`] : []),
    `  ${README_REFERENCE}`,
    `  ${RISK_NOTE}`,
  ];
}

/** `ctl cost <job>`: the job's table, then its cost to delivered and rework. Every line that has a cost says API-equivalent. */
export function jobCostText(jobId: string, v: JobCostView): string {
  const row = (r: CostRow): string =>
    [
      (r.kind === 'run' ? '  ' : '') + (r.kind === 'subtotal' ? `${r.stage} subtotal` : r.stage),
      dash(r.model),
      dash(r.effort),
      `${tokens(r.tokensIn)} / ${tokens(r.tokensOut)} / ${tokens(r.tokensCache)}`,
      costWords(r.costUsd, r.incomplete && r.kind !== 'run'),
      dur(r.durationMs),
    ].join(' | ');
  return [
    `Cost of ${jobId}: ${API_EQUIVALENT}`,
    'Stage | Model | Effort | Tokens in / out / cache | API-equivalent cost | Duration',
    ...(v.table.rows.length === 0 ? ['  no runs'] : v.table.rows.map(row)),
    row(v.table.total),
    ...riskJobLines(v.cost),
    `Cost to delivered (API-equivalent): ${costWords(v.cost.costUsd, v.cost.incomplete)}, ${deliveredWords(v.cost)}${v.cost.sendBacks > 0 ? `, ${v.cost.sendBacks} send-back re-run${v.cost.sendBacks === 1 ? '' : 's'}` : ''}`,
    v.rework.percent === null ? `Rework: no figure (${v.rework.why ?? 'none'}). ${REWORK_DEFINITION}` : `Rework: ${pct(v.rework.percent)} of the first build (API-equivalent ${usd(v.rework.reworkUsd)} of ${usd(v.rework.firstBuildUsd)}). ${REWORK_DEFINITION}`,
  ].join('\n');
}

/** `ctl cost [--period ...]`: the Cost screen's answers as text. */
export function costText(v: CostView): string {
  const s = v.summary;
  const lines = [
    `Cost, ${PERIOD_LABEL[v.period]}: ${v.label}`,
    `Total API-equivalent cost ${usd(s.totalCostUsd)}, ${tokens(s.totalTokens)} tokens, ${plural(s.runs, 'run')}${s.noCostRuns > 0 ? ` (${s.noCostRuns} with no cost: incomplete)` : ''}${s.noTokenRuns > 0 ? ` (${s.noTokenRuns} with no tokens recorded)` : ''}`,
    '',
    '1. Which stages consume most (share of tokens / of API-equivalent cost):',
    ...(s.stages.length === 0 ? ['  no runs in this period'] : s.stages.map((x) => `  ${x.stage}: ${tokens(x.tokens)} tokens ${pct(x.tokenShare)} | ${usd(x.costUsd)} ${pct(x.costShare)} | ${plural(x.runs, 'run')}`)),
    `  ${WINDOW_NOTE}`,
    '',
    '2. High vs medium effort (per stage, model, effort; API-equivalent cost):',
    ...(v.groups.length === 0 ? ['  no runs in this period'] : v.groups.map((g) => `  ${g.stage} | ${g.model} | ${g.effort} | ${plural(g.runs, 'run')} | avg ${tokens(g.avgTokens)} tokens (${plural(g.tokenRuns, 'run')}) | avg ${usd(g.avgCostUsd)} (${plural(g.costRuns, 'run')}) | avg ${dur(g.avgDurationMs)} | fix followed ${rateWords(g.fixFollowed, g.tooFew)} | sent back ${rateWords(g.rerun, g.tooFew)} | review raised findings ${rateWords(g.findings, g.tooFew)} | failed ${rateWords(g.failed, g.tooFew)}`)),
    '',
    '3. Do Opus reviews pay for themselves?',
    ...(v.review.nothingToCompare !== null
      ? [`  ${v.review.nothingToCompare}`]
      : [
          ...v.review.byModel.map((m) => `  ${m.model}: ${m.jobs} jobs | avg review ${usd(m.avgReviewUsd)} | avg fix rounds ${m.avgFixRounds.toFixed(1)} | avg fix ${usd(m.avgFixUsd)} | avg build ${tokens(m.avgBuildTokens)} tokens (size)`),
          ...v.review.rows.map((r) => `  ${r.jobId}: ${r.reviewModel} review ${usd(r.reviewUsd)} | ${r.fixRounds} fix rounds ${usd(r.fixUsd)} | sent back ${r.sentBack ? 'yes' : 'no'} | build ${tokens(r.buildTokens)} tokens`),
          `  ${REVIEW_NOTE}`,
        ]),
    '',
    `4. On API pricing (an estimate). ${PRICING_NOTE}`,
    `  this period ${usd(s.totalCostUsd)} | per day ${s.perDay.map((d) => `${d.day} ${usd(d.costUsd)}`).join(', ') || '-'} | per week ${s.perWeek.map((w) => `from ${w.week} ${usd(w.costUsd)}`).join(', ') || '-'}`,
    v.projection.projected30Usd === null ? '  projected 30 days (estimate): no costed runs yet' : `  projected 30 days (estimate): ${usd(v.projection.projected30Usd)} = ${usd(v.projection.dailyAverageUsd)} a day over ${v.projection.daysUsed} day${v.projection.daysUsed === 1 ? '' : 's'} x 30`,
    '',
    `Cost to delivered (API-equivalent, all jobs): ${usd(v.delivered.totalUsd)} spent, ${usd(v.delivered.undeliveredUsd)} on jobs never delivered (${pct(v.delivered.undeliveredShare)} of spend)${v.delivered.incomplete ? ', incomplete: some runs have no cost' : ''}`,
    ...PERIODS.map((p) => `  ${PERIOD_LABEL[p]}: ${statWords(v.delivered.byPeriod[p])}`),
    ...v.delivered.byProject.map((p) => `  project ${p.project}: ${statWords(p.stat)}`),
    ...v.delivered.byLane.map(
      (l) =>
        `  ${l.lane} jobs: ${statWords(l.stat)}; ${l.fixRunsPerJob.toFixed(1)} fix runs and ${l.sendBacksPerJob.toFixed(1)} send-backs a job${l.tooFew ? ' (too few jobs to tell)' : ''}`,
    ),
    '',
    ...riskTierLines(v.delivered.byRisk),
    '',
    `Rework: ${REWORK_DEFINITION}`,
    `  all jobs: ${pctStatWords(v.rework.overall)}${v.rework.overall.excluded > 0 ? ` (${v.rework.overall.excluded} without a figure)` : ''}`,
    ...v.rework.byBuild.map((g) => `  build ${g.key}: ${pctStatWords(g.stat)}`),
    ...v.rework.byReview.map((g) => `  review ${g.key}: ${pctStatWords(g.stat)}`),
  ];
  return lines.join('\n');
}

const csvCell = (v: string | number | null): string => {
  if (v === null) return '';
  const t = String(v);
  return /[",\r\n]/.test(t) ? `"${t.replace(/"/g, '""')}"` : t;
};
export const CSV_HEADER = [
  'run_id', 'job_id', 'project', 'stage', 'model', 'effort', 'started_at', 'ended_at', 'outcome', 'duration_ms', 'num_turns',
  'input_tokens', 'output_tokens', 'cache_creation_tokens', 'cache_read_tokens', 'api_equivalent_cost_usd', 'model_costs_usd',
];

/** `ctl cost --csv`: a header, then one line per run. Plain; a missing figure is an empty cell. Cost is API-equivalent. */
export function costCsv(runs: CostRun[], jobs: CostJob[] = []): string {
  const own = ownCostsOf(runs);
  const ownModel = ownModelCostsOf(runs);
  const project = new Map(jobs.map((j) => [j.id, j.project]));
  const lines = stageRuns(runs).map((r) => {
    const m = ownModel.get(r.id);
    return [
      r.id, r.jobId, project.get(r.jobId) ?? null, r.step, modelLabel(r, m), effortOf(r), r.startedAt, r.endedAt, r.outcome, durationOf(r), r.numTurns ?? null,
      r.inputTokens ?? null, r.outputTokens ?? null, r.cacheCreationTokens ?? null, r.cacheReadTokens ?? null, own.get(r.id) ?? null,
      m ? Object.entries(m).map(([k, c]) => `${k}=${c}`).join(';') : null,
    ].map(csvCell).join(',');
  });
  return [CSV_HEADER.join(','), ...lines].join('\n');
}
