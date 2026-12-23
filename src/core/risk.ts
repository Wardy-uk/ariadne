// The risk tier of a build job (Nick, 14 Dec 2026), pure: `low` or `normal`. A low job still gets the independent review,
// in a fresh session against the same rubric, only on its own cheaper Options row ("Review (low risk)"). The tier changes
// nothing else: it never merges, never skips a card, never skips a step. docs/risk-tier.md has the whole of it.
//
// It is decided by PATHS and nothing else. After build, and after each fix, the runner reads the files the branch changes
// and `riskOf` compares them with the repo's low-risk paths: low only if every changed file is one. Never the size of the
// diff (size is not risk, Codex review 17 Dec 2026), never the plan's word, never a model's opinion: the plan's proposal is
// shown and recorded, and decides nothing. A path joins the default list only by Nick's hand, here; nothing in the app
// writes a `lowRisk` list (`test/core/risk.test.ts` holds repos' REPO_FIELDS to that).

import { pathMatches } from './deploy.js';
import type { Job } from './job.js';
import { oneLine } from './title.js';

export type RiskTier = 'low' | 'normal';

/**
 * The default low-risk paths, in a deploy step's `when` syntax (`*` matches any characters, `/` included, and makes the entry
 * match the whole path, otherwise it is a prefix; a leading `!` leaves a path out). `README.md`, `CLAUDE.md`, `AGENTS.md`,
 * `docs/`, and other `*.md` outside `src/`. Markdown that ARIADNE or the tests read as behaviour is left out as well: the
 * method plugin's skills (`method/`) are the steps' instructions, and `test/` holds fixtures. Tests and config are normal.
 */
export const DEFAULT_LOW_RISK: readonly string[] = ['README.md', 'CLAUDE.md', 'AGENTS.md', 'docs/', '*.md', '!src/', '!*/src/*', '!method/', '!test/'];

/** What is wrong with a repo's own `lowRisk` list, or null. An empty list is allowed: no path is low risk, so no job is. */
export function lowRiskProblem(value: unknown): string | null {
  if (!Array.isArray(value)) return 'it must be a list of paths, as a deploy step\'s "when" is';
  for (const entry of value as unknown[]) {
    if (typeof entry !== 'string' || entry.trim() === '' || entry !== entry.trim()) return `${JSON.stringify(entry)} is not a path (text with no spaces at either end)`;
    const path = entry.startsWith('!') ? entry.slice(1) : entry;
    if (path === '') return '"!" has no path after it';
    if (path.startsWith('/') || path.includes('\\') || path.split('/').includes('..')) return `${JSON.stringify(entry)} must be a repo-relative path with / separators and no ..`;
  }
  return null;
}

/** Whether a changed file is a low-risk path: it matches an include and no `!` exclude. A list with no include matches nothing. */
export function isLowPath(patterns: readonly string[], file: string): boolean {
  const includes = patterns.filter((p) => !p.startsWith('!'));
  const excludes = patterns.filter((p) => p.startsWith('!')).map((p) => p.slice(1));
  return includes.some((p) => pathMatches(p, file)) && !excludes.some((p) => pathMatches(p, file));
}

/** A repo's low-risk pattern as it reads in a multi-repo job folder, where that repo's files are `<repo>/<path>` (MR5: the tier is decided from every repo's files, each against its own repo's patterns). */
export function qualifyPattern(repo: string, pattern: string): string {
  return pattern.startsWith('!') ? `!${repo}/${pattern.slice(1)}` : `${repo}/${pattern}`;
}

/** What the changed files say. `file` is the one that made it normal (the first not on the list), else null. */
export interface RiskRead {
  tier: RiskTier;
  why: string;
  file: string | null;
}

/**
 * The tier from the changed files alone. `hard` is the job's flag (a hard job runs the full process, so it is never low).
 * The only inputs are paths and that flag: no line count, no file count, no model.
 */
export function riskOf(files: readonly string[], patterns: readonly string[], hard: boolean): RiskRead {
  if (hard) return { tier: 'normal', why: 'a hard job is never low risk', file: null };
  if (files.length === 0) return { tier: 'normal', why: 'no changed files were read', file: null };
  const first = files.find((f) => !isLowPath(patterns, f));
  if (first !== undefined) return { tier: 'normal', why: `${first} is not a low-risk path`, file: first };
  return { tier: 'low', why: `every changed file (${files.length}) is a low-risk path`, file: null };
}

/** The plan's own expectation, from plan.md's `Risk:` line. Shown and recorded; it decides nothing. */
export interface RiskProposal {
  tier: RiskTier;
  why: string;
}

/** What the runner read after build or fix, and ARIADNE's decision from it. */
export interface RiskDecision extends RiskRead {
  /** The step whose changed files it was decided from. */
  after: 'build' | 'fix';
  at: string;
}

/** What happened after the tier, counted by the machine as it happens: the measure for the low-against-normal comparison. */
export interface RiskMeasures {
  /** Open findings the review raised (the review's count, not the rechecks'). */
  findings: number;
  /** Fix steps that finished. */
  fixRounds: number;
  /** Times Nick sent work back: a plan sent back, or Fix again on remaining findings. */
  sendBacks: number;
  /**
   * Times the job went back to work after its PR was opened (Bring up to date). ARIADNE keeps no record of a merged job
   * reopened (docs/cost-telemetry.md), so that is still not here.
   */
  reopened: number;
}

export interface RiskRecord {
  proposed: RiskProposal | null;
  decided: RiskDecision | null;
  measures: RiskMeasures;
}

export const NO_MEASURES: RiskMeasures = { findings: 0, fixRounds: 0, sendBacks: 0, reopened: 0 };

const record = (job: Pick<Job, 'risk'>): RiskRecord => job.risk ?? { proposed: null, decided: null, measures: { ...NO_MEASURES } };

/**
 * The job's tier as decided from its diff, or null before the first build (and in jobs saved before the tier). A Hard job is
 * never low: one marked hard after the decision reads as normal, so the model row and the figures agree.
 */
export function tierOf(job: Pick<Job, 'risk' | 'hard'>): RiskTier | null {
  const decided = job.risk?.decided?.tier ?? null;
  return decided === 'low' && job.hard === true ? 'normal' : decided;
}

/** Whether the job's review runs on the low-risk row: decided low, and not hard. */
export function isLowRisk(job: Pick<Job, 'risk' | 'hard'>): boolean {
  return tierOf(job) === 'low';
}

export function withProposal<J extends Pick<Job, 'risk'>>(job: J, proposed: RiskProposal | null | undefined): J {
  if (!proposed) return job;
  return { ...job, risk: { ...record(job), proposed } };
}

/**
 * Records the decision from the files the runner read, replacing the last one (after a fix the whole diff is read again).
 * `files` null means the runner read none: the earlier decision stands.
 */
export function withDecision<J extends Pick<Job, 'risk' | 'hard'>>(job: J, read: { files: readonly string[]; patterns: readonly string[] } | null | undefined, after: 'build' | 'fix', at: string): J {
  if (!read) return job;
  const decided: RiskDecision = { ...riskOf(read.files, read.patterns, job.hard === true), after, at };
  return { ...job, risk: { ...record(job), decided } };
}

export function bumped<J extends Pick<Job, 'risk'>>(job: J, key: keyof RiskMeasures, by = 1): J {
  if (by <= 0) return job;
  const r = record(job);
  return { ...job, risk: { ...r, measures: { ...r.measures, [key]: r.measures[key] + by } } };
}

/** The plan card's line: what the plan expects, and that the diff decides. Null when the plan said nothing. */
export function proposedLine(job: Pick<Job, 'risk'>): string | null {
  const p = job.risk?.proposed ?? null;
  if (p === null) return null;
  return `Expected risk: ${p.tier}${p.why ? `, ${p.why}` : ''}. ARIADNE decides from the changed files after the build, not from this.`;
}

/** The job screen's line, with why: the decided tier, or the plan's expectation before there is one. Null with neither. */
export function riskLine(job: Pick<Job, 'risk' | 'hard'>): string | null {
  const d = job.risk?.decided ?? null;
  const p = job.risk?.proposed ?? null;
  if (d === null) return proposedLine(job);
  if (tierOf(job) === 'low') {
    return `Low risk: ${d.why}. The review runs on its own, cheaper row (Options); it still runs, and Merge is yours.`;
  }
  // Marked hard after the files were read: hard wins, whatever they said.
  const why = d.tier === 'low' ? 'a hard job is never low risk' : d.why;
  const expected = p?.tier === 'low' ? ' The plan expected low; the changed files decide.' : '';
  return `Normal risk: ${why}.${expected}`;
}

/** The card's badge: the tier and its why for the tooltip; null before one is decided. */
export function riskBadge(job: Pick<Job, 'risk' | 'hard'>): { tier: RiskTier; text: string; title: string } | null {
  const tier = tierOf(job);
  if (tier === null) return null;
  return { tier, text: tier === 'low' ? 'Low risk' : 'Normal risk', title: riskLine(job) ?? '' };
}

const PROPOSAL = /^[ \t*_>#-]*risk[ \t*_]*:[ \t*_]*(low|normal)\b[ \t*_]*[-—–:,.;]*[ \t*_]*(.*?)[ \t*_\r]*$/im;

/**
 * plan.md's `Risk: low | normal, <why in one line>`, allowing markdown around it. The first such line wins. Null when the plan
 * has none or names another tier. The why is one line, cut at 200 characters.
 */
export function parseProposedRisk(plan: string): RiskProposal | null {
  const m = PROPOSAL.exec(plan);
  if (m === null) return null;
  const why = oneLine(m[2] ?? '').slice(0, 200);
  return { tier: m[1]?.toLowerCase() === 'low' ? 'low' : 'normal', why };
}

/**
 * The README job's review (job-5579ea, PR #42), Nick's own figures from the request: the reference a low-risk job's review is
 * set beside. Not measured by the app; given in the request and shown as a reference only.
 */
export const README_REVIEW = { job: 'job-5579ea', model: 'Opus', costUsd: 0.81, minutes: 13 } as const;
