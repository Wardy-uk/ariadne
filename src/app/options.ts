// The Options screen's view, pure: one row per Claude step with the model and effort it runs on (src/core/models.ts),
// and the header's spend today. Saving is main.ts's (src/runner/models.ts `saveModelSettings`).

import { type Budget, type BudgetDefaults, DEFAULT_RAISE, LIMIT_KEYS, LIMIT_LABEL, type LimitKey, parseBudget } from '../core/budget.js';
import { EFFORTS, MODEL_DEFAULTS, MODEL_STEPS, MODEL_SUGGESTIONS, type ModelSettings, type ModelStep, type StepModel } from '../core/models.js';
import { type NovaState, novaStatusLine } from '../core/novasync.js';
import { PAUSE_DEFAULT_MIN, pauseCheck } from '../core/pause.js';
import { DEFAULT_FILES, DEFAULT_LINES, DEFAULT_REPOS, PROJECT_LIMIT_FIELDS, type ProjectSizeLimits, parseProjectLimits } from '../core/size.js';
import type { StepRun } from '../store/store.js';
import { STEP_NAMES, ownCostsOf } from './board.js';

export interface OptionsRow {
  step: ModelStep;
  /** The step as the job screen names it. */
  name: string;
  model: string;
  effort: StepModel['effort'];
  /** The row differs from Nick's defaults. */
  changed: boolean;
}

/** What AppState carries for Options: the rows, and why models.json can't be read (its rows then show the defaults). */
export interface OptionsView {
  rows: OptionsRow[];
  error: string | null;
  /** "Pause a step after a permission prompt waits": the minutes in force, and a note when settings.json was out of range or unreadable. */
  pause: { minutes: number; note: string | null };
  /** The Budgets section: the saved limits, and the history defaults with the numbers they came from. Missing in a host with no budgets. */
  budget?: BudgetOptions;
  /** The Size limits section: each project's own limits. Missing in a host with no size limits. */
  sizeLimits?: SizeLimitsOptions;
  /** The saved Light / Dark / System choice; missing in a host with no settings, which reads as System. */
  theme?: ThemeChoice;
  /** The NOVA section: the saved address and where sync stands. Missing in a host with no NOVA sync. */
  nova?: NovaOptions;
}

/** What Options' NOVA section shows: the saved address (null: sync is off) and the sync state. Never the token. */
export interface NovaOptions {
  address: string | null;
  state: NovaState;
}

/** The NOVA section's lines: the status, and the one button (Sign in to NOVA when signed out or refused, Sign out when signed in, none with sync off). */
export function novaRowOf(nova: NovaOptions): { status: string; button: 'sign-in' | 'sign-out' | null } {
  const button = nova.state.status === 'off' ? null : nova.state.signedIn ? 'sign-out' : 'sign-in';
  return { status: novaStatusLine(nova.state), button };
}

/** The window's theme choice (src/runner/settings.ts `THEMES`; redeclared so this file stays bundleable for the window). */
export type ThemeChoice = 'light' | 'dark' | 'system';

/** Options' Theme radio buttons, in order. */
export const THEME_CHOICES: { value: ThemeChoice; label: string }[] = [
  { value: 'light', label: 'Light' },
  { value: 'dark', label: 'Dark' },
  { value: 'system', label: 'System' },
];

/** The checked choice: the view's, or System when the host gave none. */
export function themeOf(view: Pick<OptionsView, 'theme'>): ThemeChoice {
  return view.theme ?? 'system';
}

/** What Options' Budgets section shows: settings.json's `budget` (null when none), a note when it didn't read, and the history defaults. */
export interface BudgetOptions {
  saved: Budget | null;
  note: string | null;
  defaults: BudgetDefaults;
}

/** One limit's row in Budgets: what its two boxes hold, and where its default came from. */
export interface BudgetRow {
  key: LimitKey;
  label: string;
  /** The unit beside the box: "$", "rounds", "minutes". */
  unit: string;
  /** The saved limit as text, empty for none (a project's or repo's file, or the history default, may still apply). */
  limit: string;
  /** What Continue raises it by, as text, empty for the built-in amount. */
  raiseBy: string;
  builtInRaise: number;
  /** "3 x median $5.50 from 12 merged jobs = $16.50", or "no default: needs 10 merged jobs, have 6". */
  defaultLine: string;
}

const UNIT: Record<LimitKey, string> = { cost: '$ (API-equivalent)', retries: 'rounds', runMinutes: 'minutes', stepCost: '$ (API-equivalent)' };

/** One row per limit, from what is saved. */
export function budgetRowsOf(b: BudgetOptions): BudgetRow[] {
  return LIMIT_KEYS.map((key) => ({
    key,
    label: LIMIT_LABEL[key],
    unit: UNIT[key],
    limit: b.saved?.[key] === undefined ? '' : String(b.saved[key]),
    raiseBy: b.saved?.raiseBy?.[key] === undefined ? '' : String(b.saved.raiseBy[key]),
    builtInRaise: DEFAULT_RAISE[key],
    defaultLine: b.defaults.lines[key],
  }));
}

/**
 * The boxes as Save would send them: a budget, null when every box is empty (that removes the setting), or the one-line why
 * not (a negative, zero or non-number value, or a retries limit that isn't whole), checked here before anything is sent.
 */
export function budgetInputOf(rows: Pick<BudgetRow, 'key' | 'limit' | 'raiseBy'>[]): { budget: Budget | null } | { error: string } {
  const limits: Record<string, number> = {};
  const raise: Record<string, number> = {};
  for (const r of rows) {
    if (r.limit.trim() !== '') limits[r.key] = Number(r.limit.trim());
    if (r.raiseBy.trim() !== '') raise[r.key] = Number(r.raiseBy.trim());
  }
  if (Object.keys(limits).length === 0 && Object.keys(raise).length === 0) return { budget: null };
  const parsed = parseBudget({ ...limits, ...(Object.keys(raise).length > 0 ? { raiseBy: raise } : {}) }, 'the budget');
  return 'error' in parsed ? { error: parsed.error } : { budget: parsed.budget };
}

/** What Options' Size limits section shows: the projects, each one's saved limits, and notes on entries that didn't read. Missing in a host with no settings. */
export interface SizeLimitsOptions {
  projects: string[];
  saved: Record<string, ProjectSizeLimits>;
  notes: string[];
}

/** The boxes of one limit: the number typed (empty inherits) and the "No limit" tick (which wins over the number). */
export interface SizeCell {
  text: string;
  none: boolean;
}

export interface SizeRow {
  project: string;
  files: SizeCell;
  lines: SizeCell;
  repos: SizeCell;
}

/** The built-in value each box shows as its placeholder: a repo's own `small` in repos.json may replace it for files and lines. */
export const SIZE_DEFAULTS: Record<(typeof PROJECT_LIMIT_FIELDS)[number], number> = { files: DEFAULT_FILES, lines: DEFAULT_LINES, repos: DEFAULT_REPOS };
export const SIZE_LABEL: Record<(typeof PROJECT_LIMIT_FIELDS)[number], string> = { files: 'Max files', lines: 'Max lines', repos: 'Max repos' };

/** One row per project, from what is saved: a number shows as text, null as the ticked No limit, a missing field as an empty box. Names match without regard to case. */
export function sizeRowsOf(view: SizeLimitsOptions): SizeRow[] {
  const cell = (limits: ProjectSizeLimits | undefined, key: keyof ProjectSizeLimits): SizeCell => {
    const v = limits?.[key];
    return { text: typeof v === 'number' ? String(v) : '', none: v === null };
  };
  return view.projects.map((project) => {
    const saved = Object.entries(view.saved).find(([name]) => name.trim().toLowerCase() === project.trim().toLowerCase())?.[1];
    return { project, files: cell(saved, 'files'), lines: cell(saved, 'lines'), repos: cell(saved, 'repos') };
  });
}

/**
 * The boxes as Save would send them: `{ <project>: { files?, lines?, repos? } }`. An empty box is absent (inherit), a ticked
 * No limit is null, a number is that number; a non-number or a value below 1 is the one-line why not, naming the project and
 * field, and nothing is sent.
 */
export function sizeInputOf(rows: SizeRow[]): { limits: Record<string, ProjectSizeLimits> } | { error: string } {
  const limits: Record<string, ProjectSizeLimits> = {};
  for (const r of rows) {
    const entry: Record<string, number | null> = {};
    for (const key of PROJECT_LIMIT_FIELDS) {
      const cell = r[key];
      const t = cell.text.trim();
      if (cell.none) entry[key] = null;
      else if (t !== '' && !/^\d+$/.test(t)) return { error: `${r.project}: "${key}" is ${JSON.stringify(t)}: a whole number above 0, or no limit` };
      else if (t !== '') entry[key] = Number(t);
    }
    const parsed = parseProjectLimits(entry);
    if ('error' in parsed) return { error: `${r.project}: ${parsed.error}` };
    if (Object.keys(parsed.limits).length > 0) limits[r.project] = parsed.limits;
  }
  return { limits };
}

/** The pause when nothing has been read (a host with no settings). */
export const NO_PAUSE: OptionsView['pause'] = { minutes: PAUSE_DEFAULT_MIN, note: null };

/** What the minutes box holds, as Save would send it: whole minutes, or why not (the range). */
export function pauseInputOf(text: string): { minutes: number } | { error: string } {
  const t = text.trim();
  const minutes = /^\d+$/.test(t) ? Number(t) : Number.NaN;
  const error = pauseCheck(minutes);
  return error === null ? { minutes } : { error };
}

export { EFFORTS, MODEL_SUGGESTIONS };

/** One row per model step, in order, from the saved settings, or the defaults when there are none (null). */
export function optionsRowsOf(settings: ModelSettings | null): OptionsRow[] {
  const s = settings ?? MODEL_DEFAULTS;
  return MODEL_STEPS.map((step) => ({
    step,
    name: step === 'chat' ? 'Chat' : step === 'review-lean' ? 'Review (lean job)' : step === 'review-low-risk' ? 'Review (low risk)' : STEP_NAMES[step],
    model: s[step].model,
    effort: s[step].effort,
    changed: s[step].model !== MODEL_DEFAULTS[step].model || s[step].effort !== MODEL_DEFAULTS[step].effort,
  }));
}

/** The rows as Save sends them: `{ <step>: { model, effort } }`, models trimmed. */
export function settingsOfRows(rows: Pick<OptionsRow, 'step' | 'model' | 'effort'>[]): Record<string, StepModel> {
  return Object.fromEntries(rows.map((r) => [r.step, { model: r.model.trim(), effort: r.effort }]));
}

/**
 * Today's spend: the cost claude reported for each run ended since midnight, each run's own share (`ownCostsOf`: a
 * resumed session reports its running total), runs with no reported cost left out. Pass every run of the jobs that ran
 * today, so a session begun before midnight is subtracted rightly. Not a bill: claude's API-equivalent figure.
 */
export function todayCostOf(runs: Pick<StepRun, 'id' | 'sessionId' | 'costUsd' | 'endedAt'>[], midnight: string): number {
  const own = ownCostsOf(runs);
  return runs.reduce((sum, r) => (r.endedAt !== null && r.endedAt >= midnight ? sum + (own.get(r.id) ?? 0) : sum), 0);
}

/** "$12.40". */
export function dollars(usd: number): string {
  return `$${usd.toFixed(2)}`;
}

/** The header's figure: "Today $12.40". */
export function todayLine(usd: number): string {
  return `Today ${dollars(usd)}`;
}
