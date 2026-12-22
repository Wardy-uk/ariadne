// Which model and effort each Claude step runs on, pure. ARIADNE passes them on every run (`--model`, `--effort`), so
// no step takes the laptop's own Claude Code settings (docs/claude-cli.md, "Model and effort").

import type { Job } from './job.js';
import { leanOf } from './lean.js';
import { isLowRisk } from './risk.js';

/** The steps that run a Claude session: one row each in Options. `chat` is the window's chat, which belongs to no job. */
export const MODEL_STEPS = ['understand', 'plan', 'build', 'review', 'review-lean', 'review-low-risk', 'fix', 'recheck', 'update', 'plan-phase', 'chat'] as const;
export type ModelStep = (typeof MODEL_STEPS)[number];

/** `claude --effort`'s levels, as `claude --help` lists them (2.1.341). */
export const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;
export type Effort = (typeof EFFORTS)[number];

export interface StepModel {
  /** An alias (`sonnet`, `opus`, `fable`) or a model's full name, as `claude --model` takes it. */
  model: string;
  effort: Effort;
}

export type ModelSettings = Record<ModelStep, StepModel>;

const SONNET_MEDIUM: StepModel = { model: 'sonnet', effort: 'medium' };
const SONNET_HIGH: StepModel = { model: 'sonnet', effort: 'high' };
/** A hard job's build and fix, and Retry on Opus. */
export const OPUS_HIGH: StepModel = { model: 'opus', effort: 'high' };

/**
 * Nick's defaults (13 Dec 2026): Opus where a strong reader pays (plan, and review, which catches a cheaper build's
 * mistakes), Sonnet elsewhere. Aliases, so they follow new releases; none carries the 1M context suffix.
 */
export const MODEL_DEFAULTS: ModelSettings = {
  understand: SONNET_MEDIUM,
  plan: OPUS_HIGH,
  build: SONNET_HIGH,
  review: OPUS_HIGH,
  // A lean job's review (D58): the one independent check it keeps, on the cheaper model.
  'review-lean': SONNET_MEDIUM,
  // A low-risk job's review (src/core/risk.ts): still the independent review, on the cheaper model. A tier decided from the
  // changed files, so this row is the whole of what the tier changes.
  'review-low-risk': SONNET_MEDIUM,
  fix: SONNET_HIGH,
  recheck: SONNET_MEDIUM,
  update: SONNET_MEDIUM,
  'plan-phase': SONNET_MEDIUM,
  chat: SONNET_MEDIUM,
};

/** The aliases Options suggests. Any other name claude takes may be typed. */
export const MODEL_SUGGESTIONS = ['sonnet', 'opus', 'fable'] as const;

export function isModelStep(step: string | null): step is ModelStep {
  return (MODEL_STEPS as readonly string[]).includes(step ?? '');
}

export function isEffort(v: unknown): v is Effort {
  return typeof v === 'string' && (EFFORTS as readonly string[]).includes(v);
}

/**
 * A model name the app will put on a command line: letters and digits first, then letters, digits and `.`, `_`, `-`,
 * `:`, `[`, `]` (`opus[1m]`), at most 100. Never a leading dash, which claude would read as a flag.
 */
export function modelNameProblem(model: string): string | null {
  if (model.trim() === '') return 'the model is blank';
  if (!/^[A-Za-z0-9][A-Za-z0-9._:[\]-]{0,99}$/.test(model)) return `"${model.slice(0, 40)}" isn't a model name claude takes`;
  return null;
}

/**
 * models.json as read, or why it is refused: a step not among the eight, a blank or unsafe model, or an effort not
 * in EFFORTS. A step left out takes its default.
 */
export function parseModelSettings(raw: unknown): ModelSettings | string {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return 'models.json must be an object of steps';
  const settings: ModelSettings = { ...MODEL_DEFAULTS };
  for (const [step, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!isModelStep(step)) return `models.json names a step that isn't one: ${step}`;
    if (value === null || typeof value !== 'object') return `models.json's ${step} must be { model, effort }`;
    const { model, effort } = value as Record<string, unknown>;
    if (typeof model !== 'string') return `models.json's ${step} has no model`;
    const problem = modelNameProblem(model.trim());
    if (problem !== null) return `models.json's ${step}: ${problem}`;
    if (!isEffort(effort)) return `models.json's ${step} effort must be one of ${EFFORTS.join(', ')}`;
    settings[step] = { model: model.trim(), effort };
  }
  return settings;
}

/** A job marked hard, or a step retried on Opus: build and fix (or that step) on Opus, high. */
export function modelFor(step: ModelStep, job: Pick<Job, 'hard' | 'opusSteps'> & Partial<Pick<Job, 'lean' | 'kind' | 'ticketKey' | 'risk'>>, settings: ModelSettings): StepModel {
  if ((job.hard ?? false) && (step === 'build' || step === 'fix')) return OPUS_HIGH;
  if ((job.opusSteps ?? []).includes(step)) return OPUS_HIGH;
  // A low-risk job's review, else a lean job's, has its own row; Retry on Opus above still wins. Low risk is checked first: it
  // is decided from the changed files, the more specific fact (a lean job that changed only docs is both).
  const row: ModelStep = step === 'review' && isLowRisk(job) ? 'review-low-risk' : step === 'review' && leanOf(job) ? 'review-lean' : step;
  return settings[row] ?? MODEL_DEFAULTS[row];
}

/** An Opus model, by alias or full name. */
export function isOpus(model: string): boolean {
  return /opus/i.test(model);
}

/** Failures of a step on a model other than Opus before Retry on Opus is offered. */
export const RETRY_ON_OPUS_AFTER = 2;

/**
 * Retry on Opus is offered on a stopped step that has failed twice or more on a model other than Opus (failed runs:
 * claude failing, or the step's check stopping it; never an interruption, a cancel or a sign-in hold), and isn't on
 * Opus for this job already.
 */
export function retryOnOpusOffered(job: Job): boolean {
  const step = job.step;
  if (job.stopped === null || job.running || !isModelStep(step)) return false;
  if ((job.opusSteps ?? []).includes(step)) return false;
  if ((job.hard ?? false) && (step === 'build' || step === 'fix')) return false;
  const failures = (job.stepFailures ?? []).filter((f) => f.step === step && !isOpus(f.model));
  return failures.length >= RETRY_ON_OPUS_AFTER;
}

/** "sonnet, high": a run's model and effort, as the job screen shows them. */
export function modelLine(m: { model: string | null; effort: string | null }): string | null {
  if (m.model === null) return null;
  return m.effort === null ? m.model : `${m.model}, ${m.effort}`;
}
