// The guardrail friction scorecard, pure: does a guardrail pay its way? Everything here is worked out from what ARIADNE
// already stores (jobs, the approvals log, step runs) plus one row per safety check (`safety_checks`). No I/O, no clock
// (callers pass `now`, in ms), and nothing here ever changes a rule: it only SUGGESTS (docs/cost-telemetry.md).
// Costs are API-equivalent (cost.ts), never a bill. A figure nothing stores is "not recorded", never 0.

import {
  API_EQUIVALENT,
  type CostRun,
  PERIODS,
  PERIOD_LABEL,
  type Period,
  type Stat,
  median,
  ownCostsOf,
  periodStart,
  pct,
  reworkOf,
  sendBacksOf,
  stageRuns,
  jobRuns,
  sum,
  usd,
  type ModelUsage,
} from './cost.js';
import { type Job, ranWithoutAsking } from './job.js';

export { PERIODS, PERIOD_LABEL };
export type { Period };

/**
 * What one saved card is worth, in API-equivalent dollars. An ESTIMATE, not a measurement: nothing stores what a card
 * costs Nick or a job in waiting. It stands for the model tokens a stalled step spends re-reading and the time lost, and
 * only the scorecard's "do the checks cost more than the cards they saved?" sentence uses it. Change it here.
 */
export const CARD_VALUE_USD = 0.02;
export const CARD_VALUE_NOTE = `an estimate: each saved card is valued at ${usd(CARD_VALUE_USD)}, which ARIADNE does not measure`;
export const NOT_RECORDED = 'not recorded';
/** The fewest unchanged approvals of one normalised command that make it an avoidable card. */
export const AVOIDABLE_AT = 3;

// ---------------------------------------------------------------------------------------------------------- the rows

/** An approvals-log row (the store's `ApprovalRecord` fits). */
export interface ApprovalRow {
  id: string;
  jobId: string;
  step: string;
  tool: string;
  summary: string;
  askedAt: string;
  answeredAt: string | null;
  answer: string | null;
}

export type CheckVerdict = 'allow-local' | 'card';

/**
 * One safety check: a quick `claude -p` call on a prompt (runner `decide`). Only the action class is kept, never the
 * command, a path or an argument. Each figure is null when the call gave none (never 0).
 */
export interface SafetyCheck {
  id: number;
  jobId: string;
  step: string;
  /** ISO time. */
  at: string;
  actionClass: string;
  /** `allow-local`: let through with no card. `card`: a card was shown. */
  verdict: CheckVerdict;
  /** The check let the prompt through with no card, so Nick was never asked: 1 card saved. */
  savedCard: boolean;
  inputTokens: number | null;
  outputTokens: number | null;
  cacheCreationTokens: number | null;
  cacheReadTokens: number | null;
  costUsd: number | null;
  modelUsage: ModelUsage | null;
}

export interface FrictionInput {
  jobs: Job[];
  approvals: ApprovalRow[];
  runs: CostRun[];
  checks: SafetyCheck[];
}

// ---------------------------------------------------------------------------------------------------------- action class

/**
 * A prompt's action class: the tool, and for Bash the first command word and its first sub-command (`git push`,
 * `npm test`). Never a path, an argument, a quoted string or ticket text. `summary` is a card's line ("Bash: git push
 * origin x"); the tool's prefix is optional.
 */
export function actionClassOf(tool: string, summary: string): string {
  if (tool !== 'Bash') return tool;
  const text = summary.startsWith(`${tool}:`) ? summary.slice(tool.length + 1) : summary;
  const words = text.trim().split(/\s+/).filter((w) => w !== '');
  // Leading NAME=value variables are not the command.
  while (words.length > 0 && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[0] ?? '')) words.shift();
  const first = words[0];
  if (first === undefined) return tool;
  // A path to the command is only its file name: no folder is kept.
  const command = (first.split(/[\\/]/).pop() ?? first).replace(/\.(exe|cmd|bat|ps1)$/i, '').toLowerCase();
  if (!/^[a-z][a-z0-9._+-]*$/.test(command)) return tool;
  const sub = words[1];
  return sub !== undefined && /^[a-z][a-z0-9:-]*$/i.test(sub) ? `${command} ${sub.toLowerCase()}` : command;
}

// ---------------------------------------------------------------------------------------------------------- kinds

export type CardKind = 'tool-approval' | 'question' | 'plan-gate' | 'findings' | 'pr-or-merge' | 'size-exception' | 'held-restart';
export const CARD_KINDS: CardKind[] = ['tool-approval', 'question', 'plan-gate', 'findings', 'pr-or-merge', 'size-exception', 'held-restart'];
export const KIND_LABEL: Record<CardKind, string> = {
  'tool-approval': 'Tool approval',
  question: 'Question',
  'plan-gate': 'Plan gate',
  findings: 'Findings',
  'pr-or-merge': 'PR or merge',
  'size-exception': 'Size exception',
  'held-restart': 'Held restart',
};
/**
 * Only these two leave a record that says how many were raised: the approvals log, and `sizeOverrides`. The others live
 * only as the job's current wait, which is gone once answered, so their history is "not recorded" (no timestamps are
 * added to the machine for the scorecard).
 */
const RECORDED: CardKind[] = ['tool-approval', 'size-exception'];
/** Only a tool approval has stored raised and answered times. */
const TIMED: CardKind[] = ['tool-approval'];

/** An approval-log row that was a card: not one the app let through or refused with no card. */
export function isCard(a: Pick<ApprovalRow, 'answer'>): boolean {
  return ranWithoutAsking(a.answer) === null && !(a.answer ?? '').startsWith('denied without asking');
}
/** A card Nick answered with a plain yes, no change: the log's `allowed`. (A card is yes or no only: nothing edits it.) */
const isUnchangedYes = (a: ApprovalRow): boolean => a.answer === 'allowed';
/** A person's answer: yes or no. A timeout or a close is the app's. */
const isHumanAnswer = (a: ApprovalRow): boolean => a.answer === 'allowed' || a.answer === 'denied';
const isPause = (a: ApprovalRow): boolean => a.answer === 'timed out';

const ms = (iso: string | null): number => (iso === null ? Number.NaN : Date.parse(iso));
const waitOf = (a: ApprovalRow): number | null => {
  const w = ms(a.answeredAt) - ms(a.askedAt);
  return Number.isFinite(w) && w >= 0 ? w : null;
};

export interface KindRow {
  kind: CardKind;
  label: string;
  /** False: nothing stores how many were raised, so `count` is null and the screen says "not recorded". */
  recorded: boolean;
  count: number | null;
  /** The median wait from raised to answered, over cards a person answered; null with none or where no times are stored. */
  medianWaitMs: number | null;
  waitRecorded: boolean;
  waitN: number;
}

export interface ApprovalShares {
  /** Cards that have an answer. */
  answered: number;
  unchangedYes: number;
  /** Unchanged yes over answered, 0 to 100; null with no answered card. */
  unchangedShare: number | null;
}

export function approvalShares(approvals: ApprovalRow[]): ApprovalShares {
  const answered = approvals.filter((a) => isCard(a) && a.answer !== null);
  const yes = answered.filter(isUnchangedYes).length;
  return { answered: answered.length, unchangedYes: yes, unchangedShare: answered.length === 0 ? null : (yes / answered.length) * 100 };
}

/** Median wait per kind, from `askedAt` and `answeredAt`. An unanswered card is left out. */
export function waitsByKind(approvals: ApprovalRow[]): { kind: CardKind; medianMs: number | null; n: number; recorded: boolean }[] {
  const waits = approvals
    .filter((a) => isCard(a) && isHumanAnswer(a))
    .map(waitOf)
    .filter((w): w is number => w !== null);
  return CARD_KINDS.map((kind) => (TIMED.includes(kind) ? { kind, medianMs: median(waits), n: waits.length, recorded: true } : { kind, medianMs: null, n: 0, recorded: false }));
}

/** Cards raised, by kind, over some jobs. A kind nothing records is null. */
export function cardsByKind(jobs: Job[], approvals: ApprovalRow[], within: (iso: string) => boolean = () => true): Record<CardKind, number | null> {
  const mine = approvals.filter((a) => isCard(a) && within(a.askedAt));
  const sizeCards = jobs.reduce((n, j) => n + (j.sizeOverrides ?? []).filter((o) => within(o.at)).length, 0);
  return Object.fromEntries(
    CARD_KINDS.map((k): [CardKind, number | null] => [k, !RECORDED.includes(k) ? null : k === 'tool-approval' ? mine.length : sizeCards]),
  ) as Record<CardKind, number | null>;
}

// ---------------------------------------------------------------------------------------------------------- avoidable

/**
 * A command with what changes between runs taken out, so the same command approved again reads the same: a quoted string
 * is `<str>`, a path or file name `<path>`, a number `<n>`. A card's tool prefix ("Bash: ") stays out of Bash lines.
 */
export function normaliseSummary(summary: string): string {
  const quoted = summary.replace(/"(?:[^"\\]|\\.)*"|'[^']*'/g, '<str>');
  return quoted
    .split(/\s+/)
    .filter((t) => t !== '')
    .map((t) => (t.includes('<str>') ? t : /[\\/]/.test(t) || t.startsWith('~') || /^[\w.-]+\.[A-Za-z]{1,5}$/.test(t) ? '<path>' : /^\d+$/.test(t) ? '<n>' : t))
    .join(' ');
}

export interface AvoidableCard {
  repo: string;
  tool: string;
  /** The normalised command, with the tool's prefix left off for Bash. */
  command: string;
  count: number;
  /** One line. ARIADNE only ever suggests: nothing writes repos.json or a rule. */
  suggestion: string;
}

const repoLabel = (repoPath: string | undefined): string => (repoPath ? (repoPath.split(/[\\/]/).filter((p) => p !== '').pop() ?? repoPath) : '(no repo)');

/**
 * Approval cards for the same normalised command or action in one repo that Nick approved unchanged `AVOIDABLE_AT` or
 * more times, most frequent first. A "no" among them counts for nothing: only the unchanged yes answers are counted.
 */
export function avoidableCards(approvals: ApprovalRow[], jobs: Job[]): AvoidableCard[] {
  const repoOf = new Map(jobs.map((j) => [j.id, repoLabel(j.repoPath)]));
  const groups = new Map<string, AvoidableCard>();
  for (const a of approvals) {
    if (!isCard(a) || !isUnchangedYes(a)) continue;
    const repo = repoOf.get(a.jobId) ?? '(no repo)';
    const text = a.summary.startsWith(`${a.tool}:`) ? a.summary.slice(a.tool.length + 1) : a.summary;
    const command = a.tool === 'Bash' ? normaliseSummary(text) : `${a.tool}: ${normaliseSummary(text)}`;
    const key = `${repo}\u0000${a.tool}\u0000${command}`;
    const group = groups.get(key) ?? { repo, tool: a.tool, command, count: 0, suggestion: '' };
    groups.set(key, { ...group, count: group.count + 1 });
  }
  return [...groups.values()]
    .filter((g) => g.count >= AVOIDABLE_AT)
    .map((g) => ({
      ...g,
      suggestion:
        g.tool === 'Bash'
          ? `Suggested: add "${g.command}" to ${g.repo}'s commands in repos.json (not applied)`
          : `Suggested: add an allow rule for "${g.command}" to ${g.repo}'s step rules (not applied)`,
    }))
    .sort((a, b) => b.count - a.count || a.command.localeCompare(b.command) || a.repo.localeCompare(b.repo));
}

// ---------------------------------------------------------------------------------------------------------- safety checks

export interface CheckCosts {
  count: number;
  /** The sum of the checks' own costs that were reported; null when none reported one. */
  totalUsd: number | null;
  /** A check reported no cost: the total is what the others reported, "at least". */
  incomplete: boolean;
  costlessChecks: number;
  /** Total check cost over (checks + every step run), 0 to 100; null with no spend. */
  shareOfSpend: number | null;
  savedCards: number;
  /** Checks that let a prompt through with no card, over all checks, 0 to 100; null with no checks. */
  savedShare: number | null;
  /** The estimate of the cards saved: `savedCards` x `CARD_VALUE_USD`. */
  savedValueUsd: number;
  /** The checks cost more than the cards they saved were worth (by the estimate). Judged on the reported costs. */
  costsMoreThanSaved: boolean;
  /** By action class: how many checks, how many saved a card. Most checks first. */
  byClass: { actionClass: string; checks: number; saved: number }[];
}

export function checkCosts(checks: SafetyCheck[], runs: CostRun[], own: Map<number, number | null> = ownCostsOf(runs)): CheckCosts {
  const known = checks.map((c) => c.costUsd);
  const total = sum(known);
  const saved = checks.filter((c) => c.savedCard).length;
  const runSpend = sum(stageRuns(runs).map((r) => own.get(r.id) ?? null)) ?? 0;
  const all = (total ?? 0) + runSpend;
  const classes = new Map<string, { checks: number; saved: number }>();
  for (const c of checks) {
    const row = classes.get(c.actionClass) ?? { checks: 0, saved: 0 };
    classes.set(c.actionClass, { checks: row.checks + 1, saved: row.saved + (c.savedCard ? 1 : 0) });
  }
  return {
    count: checks.length,
    totalUsd: total,
    incomplete: known.some((c) => c === null),
    costlessChecks: known.filter((c) => c === null).length,
    shareOfSpend: total === null || all === 0 ? null : (total / all) * 100,
    savedCards: saved,
    savedShare: checks.length === 0 ? null : (saved / checks.length) * 100,
    savedValueUsd: saved * CARD_VALUE_USD,
    costsMoreThanSaved: (total ?? 0) > saved * CARD_VALUE_USD,
    byClass: [...classes.entries()].map(([actionClass, v]) => ({ actionClass, ...v })).sort((a, b) => b.checks - a.checks || a.actionClass.localeCompare(b.actionClass)),
  };
}

/** The plain sentence, present only when the checks cost more than the cards they saved were worth. */
export function checksVerdict(c: CheckCosts): string | null {
  if (!c.costsMoreThanSaved) return null;
  return `The safety checks cost more than the cards they saved: ${c.incomplete ? 'at least ' : ''}${usd(c.totalUsd)} API-equivalent for ${c.count} check${c.count === 1 ? '' : 's'}, against about ${usd(c.savedValueUsd)} for the ${c.savedCards} card${c.savedCards === 1 ? '' : 's'} saved (${CARD_VALUE_NOTE}).`;
}

// ---------------------------------------------------------------------------------------------------------- per job

export interface JobFriction {
  jobId: string;
  title: string | null;
  project: string | null;
  cards: Record<CardKind, number | null>;
  answered: number;
  unchangedYes: number;
  unchangedShare: number | null;
  /** Median wait of the job's tool approvals a person answered. */
  medianWaitMs: number | null;
  /** Permission prompts that waited with no answer until the step paused (the log's `timed out`). */
  pauses: number;
  /** Times a budget paused the job (`budgetHits`). */
  budgetHits: number;
  sendBacks: number;
  /** Rework as a percentage of the first build (CT1's measure); null with no figure. */
  reworkPercent: number | null;
  /** Review or recheck rounds that raised findings: a fix run followed. The findings count itself is not stored. */
  reviewRoundsWithFindings: number;
  /** Jobs reopened after merge: nothing stores it (a merged job is final), so always null. */
  reopenedAfterMerge: null;
}

export interface FrictionTotals {
  pauses: number;
  budgetHits: number;
  sendBacks: number;
  reworkPercent: Stat;
  reviewRoundsWithFindings: number;
  reopenedAfterMerge: null;
}

export interface FrictionView {
  label: string;
  period: Period;
  /** Set when the view is one job's. */
  jobId: string | null;
  cardValueUsd: number;
  cardValueNote: string;
  kinds: KindRow[];
  shares: ApprovalShares;
  jobs: JobFriction[];
  totals: FrictionTotals;
  avoidable: AvoidableCard[];
  checks: CheckCosts;
  checksVerdict: string | null;
}

const budgetHitsOf = (job: Job): number => Object.values(job.budgetHits ?? {}).reduce((n, v) => n + v, 0);

function statOf(values: (number | null)[]): Stat {
  const known = values.filter((v): v is number => v !== null);
  return { n: known.length, average: known.length === 0 ? null : known.reduce((a, b) => a + b, 0) / known.length, median: median(known), excluded: values.length - known.length };
}

/** The scorecard over a period (by when a card was raised, a run started, a check ran), or for one job. */
export function frictionView(input: FrictionInput, period: Period, now: number, jobId: string | null = null): FrictionView {
  const from = periodStart(period, now);
  const within = (iso: string): boolean => Date.parse(iso) >= from && Date.parse(iso) <= now;
  const forJob = <T extends { jobId: string }>(xs: T[]): T[] => (jobId === null ? xs : xs.filter((x) => x.jobId === jobId));
  const approvals = forJob(input.approvals).filter((a) => within(a.askedAt));
  const runs = jobId === null ? input.runs : input.runs.filter((r) => r.jobId === jobId);
  const checks = forJob(input.checks).filter((c) => within(c.at));
  const inPeriodRuns = runs.filter((r) => within(r.startedAt));
  // A job is in the scorecard when something of it happened in the period: a card, a run, a size exception.
  const active = new Set<string>([
    ...approvals.map((a) => a.jobId),
    ...jobRuns(inPeriodRuns).map((r) => r.jobId),
    ...input.jobs.filter((j) => (j.sizeOverrides ?? []).some((o) => within(o.at))).map((j) => j.id),
  ]);
  const jobs = input.jobs.filter((j) => (jobId === null ? active.has(j.id) : j.id === jobId));
  const own = ownCostsOf(input.runs);
  const rows = jobs.map((j): JobFriction => {
    const mine = approvals.filter((a) => a.jobId === j.id);
    const shares = approvalShares(mine);
    const waits = waitsByKind(mine).find((w) => w.kind === 'tool-approval');
    const jobRunList = jobRuns(inPeriodRuns).filter((r) => r.jobId === j.id);
    const rework = reworkOf(j.id, input.runs, own);
    return {
      jobId: j.id,
      title: j.title,
      project: j.project?.project ?? null,
      cards: cardsByKind([j], mine, within),
      answered: shares.answered,
      unchangedYes: shares.unchangedYes,
      unchangedShare: shares.unchangedShare,
      medianWaitMs: waits?.medianMs ?? null,
      pauses: mine.filter(isPause).length,
      budgetHits: budgetHitsOf(j),
      sendBacks: sendBacksOf(jobRunList),
      reworkPercent: rework.percent,
      reviewRoundsWithFindings: jobRunList.filter((r) => r.step === 'fix').length,
      reopenedAfterMerge: null,
    };
  });
  const kindCounts = cardsByKind(jobs, approvals, within);
  const waits = waitsByKind(approvals);
  const kinds = CARD_KINDS.map((kind): KindRow => {
    const w = waits.find((x) => x.kind === kind);
    return { kind, label: KIND_LABEL[kind], recorded: RECORDED.includes(kind), count: kindCounts[kind], medianWaitMs: w?.medianMs ?? null, waitRecorded: w?.recorded ?? false, waitN: w?.n ?? 0 };
  });
  // Each run's own cost is worked out over every run (a resumed session's figure is a running total), then filtered.
  const checkFigures = checkCosts(checks, inPeriodRuns, own);
  return {
    label: API_EQUIVALENT,
    period,
    jobId,
    cardValueUsd: CARD_VALUE_USD,
    cardValueNote: CARD_VALUE_NOTE,
    kinds,
    shares: approvalShares(approvals),
    jobs: rows,
    totals: {
      pauses: rows.reduce((n, r) => n + r.pauses, 0),
      budgetHits: rows.reduce((n, r) => n + r.budgetHits, 0),
      sendBacks: rows.reduce((n, r) => n + r.sendBacks, 0),
      reworkPercent: statOf(rows.map((r) => r.reworkPercent)),
      reviewRoundsWithFindings: rows.reduce((n, r) => n + r.reviewRoundsWithFindings, 0),
      reopenedAfterMerge: null,
    },
    avoidable: avoidableCards(approvals, input.jobs),
    checks: checkFigures,
    checksVerdict: checksVerdict(checkFigures),
  };
}

// ---------------------------------------------------------------------------------------------------------- text and CSV

const secs = (n: number | null): string => (n === null ? '-' : n < 60_000 ? `${Math.round(n / 1000)} s` : `${(n / 60_000).toFixed(1)} min`);
const count = (n: number | null): string => (n === null ? NOT_RECORDED : String(n));

/** `ctl friction [<job>]`: the scorecard as text. Every cost says API-equivalent. */
export function frictionText(v: FrictionView): string {
  const t = v.totals;
  return [
    `Guardrail friction, ${v.jobId ?? PERIOD_LABEL[v.period]}${v.jobId ? ` (${PERIOD_LABEL[v.period]})` : ''}: ${v.label}`,
    '',
    '1. Cards raised, by kind (and the median wait from raised to answered):',
    ...v.kinds.map((k) => `  ${k.label}: ${count(k.count)}${k.waitRecorded ? ` | median wait ${secs(k.medianWaitMs)} over ${k.waitN} answered` : ` | wait ${NOT_RECORDED}`}`),
    `  A kind that is ${NOT_RECORDED} has no stored count or times: only the approvals log and the size exceptions keep a record.`,
    '',
    `2. Approved with no change: ${v.shares.unchangedShare === null ? 'no answered cards' : `${pct(v.shares.unchangedShare)} (${v.shares.unchangedYes} of ${v.shares.answered} answered cards)`}`,
    '',
    `3. Pauses ${t.pauses} | budget hits ${t.budgetHits} | send-backs ${t.sendBacks} | review rounds that raised findings ${t.reviewRoundsWithFindings} | rework ${t.reworkPercent.n === 0 ? 'no figure' : `median ${pct(t.reworkPercent.median)} over ${t.reworkPercent.n} job${t.reworkPercent.n === 1 ? '' : 's'}`} | reopened after merge ${NOT_RECORDED}`,
    ...v.jobs.map(
      (j) =>
        `  ${j.jobId}${j.title ? ` (${j.title})` : ''}: tool cards ${count(j.cards['tool-approval'])} | size exceptions ${count(j.cards['size-exception'])} | unchanged yes ${j.unchangedShare === null ? '-' : pct(j.unchangedShare)} | pauses ${j.pauses} | budget hits ${j.budgetHits} | send-backs ${j.sendBacks} | rework ${j.reworkPercent === null ? '-' : pct(j.reworkPercent)}`,
    ),
    '',
    `4. Avoidable cards (approved unchanged ${AVOIDABLE_AT} or more times; ARIADNE only suggests and never adds a rule):`,
    ...(v.avoidable.length === 0 ? ['  none'] : v.avoidable.map((a) => `  ${a.count} x ${a.tool} in ${a.repo}: ${a.command}\n    ${a.suggestion}`)),
    '',
    `5. The safety check's cost (${v.label}):`,
    `  ${v.checks.count} check${v.checks.count === 1 ? '' : 's'} | total ${v.checks.incomplete ? 'at least ' : ''}${usd(v.checks.totalUsd)}${v.checks.incomplete ? ` (${v.checks.costlessChecks} reported no cost)` : ''} | ${pct(v.checks.shareOfSpend)} of all spend | ${v.checks.savedCards} saved a card (${pct(v.checks.savedShare)})`,
    ...v.checks.byClass.map((c) => `  ${c.actionClass}: ${c.checks} check${c.checks === 1 ? '' : 's'}, ${c.saved} saved a card`),
    v.checksVerdict ?? `  The cards saved are worth about ${usd(v.checks.savedValueUsd)} (${v.cardValueNote}).`,
  ].join('\n');
}

const cell = (x: string | number | null): string => {
  if (x === null) return '';
  const t = String(x);
  return /[",\r\n]/.test(t) ? `"${t.replace(/"/g, '""')}"` : t;
};
export const FRICTION_CSV_HEADER = [
  'job_id', 'project', 'tool_approval_cards', 'question_cards', 'plan_gate_cards', 'findings_cards', 'pr_or_merge_cards', 'size_exception_cards',
  'held_restart_cards', 'answered_cards', 'unchanged_yes_cards', 'unchanged_yes_percent', 'median_wait_ms', 'pauses', 'budget_hits', 'send_backs',
  'rework_percent', 'review_rounds_with_findings', 'reopened_after_merge',
];

/** `ctl friction --csv`: a header and one row per job. A kind nothing records says "not recorded" in its cell. */
export function frictionCsv(v: FrictionView): string {
  const rows = v.jobs.map((j) =>
    [
      j.jobId, j.project,
      ...CARD_KINDS.map((k) => (j.cards[k] === null ? NOT_RECORDED : j.cards[k])),
      j.answered, j.unchangedYes, j.unchangedShare, j.medianWaitMs, j.pauses, j.budgetHits, j.sendBacks, j.reworkPercent, j.reviewRoundsWithFindings, NOT_RECORDED,
    ]
      .map(cell)
      .join(','),
  );
  return [FRICTION_CSV_HEADER.join(','), ...rows].join('\n');
}
