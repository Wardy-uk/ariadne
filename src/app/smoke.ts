// The installer smoke check's half inside the app (release CI: scripts/installer-smoke-lib.mjs starts the installed
// ARIADNE.exe with --smoke-check on a first run). Pure, no electron import: main.ts gathers what it saw and asks for the
// verdict, writes its one line to the relaunch log and quits. It reads state and says one line; it starts no job and
// sends nothing.

import type { BoxMode } from './box.js';

/** The flag the check starts the installed app with. */
export const SMOKE_FLAG = '--smoke-check';

/** How long the app has to reach the Setup screen before it says so and exits 1. */
export const SMOKE_LIMIT_MS = 90_000;

/** The tools a first run's Setup screen must list, in order. */
export const SMOKE_TOOLS = ['claude', 'git', 'gh', 'twg'] as const;

/** What the watchdog writes when Setup was never reached. */
export const SMOKE_TIMEOUT_LINE = 'smoke-check: FAIL timed out before the Setup screen';

/** Whether the app was started for the smoke check. */
export function isSmokeCheck(argv: readonly string[]): boolean {
  return argv.includes(SMOKE_FLAG);
}

/** What main.ts saw once the Setup screen should be up. */
export interface SmokeSeen {
  /** The tool of each Setup row the main process holds. */
  tools: readonly string[];
  /** Repos known. A first run has none. */
  repoCount: number;
  /** Why repos.json can't be read, or null. */
  reposError: string | null;
  /** Whether the window opens on Setup (`opensOnSetup(rows)`). */
  setupOpens: boolean;
  /** The box's opening mode (`openingMode('new-job', repoCount, reposError)`). */
  boxMode: BoxMode;
  /** How many `.setup-row` elements the window drew. */
  setupRows: number;
}

export type SmokeVerdict = { ok: true } | { ok: false; reasons: string[] };

/** One reason per broken rule: a first run of an installed copy shows Setup with four rows and offers Add a repo. */
export function smokeVerdict(seen: SmokeSeen): SmokeVerdict {
  const reasons: string[] = [];
  if (seen.tools.join(',') !== SMOKE_TOOLS.join(',')) {
    reasons.push(`the Setup tools are ${seen.tools.join(', ') || 'none'}, not ${SMOKE_TOOLS.join(', ')}`);
  }
  if (seen.repoCount !== 0) reasons.push(`a first run lists ${seen.repoCount} repo(s), not 0`);
  if (seen.reposError !== null) reasons.push(`repos.json: ${seen.reposError}`);
  if (!seen.setupOpens) reasons.push('the window does not open on Setup');
  if (seen.boxMode !== 'add-repo') reasons.push(`the first screen offers ${seen.boxMode}, not add-repo`);
  if (seen.setupRows !== SMOKE_TOOLS.length) reasons.push(`the Setup screen drew ${seen.setupRows} rows, not ${SMOKE_TOOLS.length}`);
  return reasons.length === 0 ? { ok: true } : { ok: false, reasons };
}

/** The one line the check reads in the relaunch log. */
export function smokeLine(verdict: SmokeVerdict): string {
  return verdict.ok ? 'smoke-check: ok' : `smoke-check: FAIL ${verdict.reasons.join('; ')}`;
}
