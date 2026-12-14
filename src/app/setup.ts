// What the Setup screen shows for each tool, worked out from its last check. Pure, with type-only imports, so the window
// bundles it: the renderer only draws these.

import {
  type AccountAsk,
  TWG_NOT_CHECKED,
  TWG_NOT_CONFIRMED,
  accountAsk,
  accountWords,
  changedLine,
  twgChangedHold,
} from '../core/account.js';
import { type SignInHold, type SignInTool, type ToolName, isSignInTool } from '../core/signin.js';
import type { DestinationStatus } from '../runner/destinations.js';
import type { SetupRow, ToolCheck, ToolState } from '../runner/setup.js';

/** A destination's line when its last try found no key: "NEURO: no key in Credential Manager (ariadne-neuro)". */
export function noKeyLine(d: DestinationStatus): string | null {
  return d.noKey === true && d.credential ? `${d.name}: no key in Credential Manager (${d.credential})` : null;
}

/** The Setup screen's Reporting lines: one per destination with no key, gone once a round finds it. */
export function reportingLines(destinations: readonly DestinationStatus[] | undefined): string[] {
  return (destinations ?? []).map(noKeyLine).filter((l): l is string => l !== null);
}

/** The one button a row offers: the next thing to do. */
export type SetupButton = 'install' | 'sign-in' | 'recheck';

export interface RowView {
  tool: ToolName;
  /** What the row is for, e.g. "twg (Jira)". */
  label: string;
  ticked: boolean;
  /** The tick's words, or what's missing in words. */
  words: string;
  /** The next thing to do, or null when there is nothing (ticked, or a tab is being watched). */
  button: SetupButton | null;
  buttonLabel: string | null;
  /** "You can close the Sign in to twg tab", or what is still needed after 10 minutes. */
  note: string | null;
  checking: boolean;
  /**
   * "Is this you?": `first` for an account never confirmed, `changed` for one other than the confirmed account, with
   * Yes (`confirm`, the reported account's id) and Switch account. Null otherwise, and while a tab is being watched.
   */
  ask: AccountAsk;
  /** The reported account's id that Yes confirms, or null when the row doesn't ask. */
  askId: string | null;
}

export const IS_THIS_YOU = 'Is this you?';

const LABELS: Record<ToolName, string> = {
  claude: 'claude (Claude Code: runs every step)',
  git: 'git',
  gh: 'gh (GitHub: opens and merges PRs)',
  twg: 'twg (Jira: Up next and the Jira writes)',
};

export const BUTTON_LABELS: Record<SetupButton, string> = { install: 'Install', 'sign-in': 'Sign in', recheck: 'Check again' };

/** The row's words and button from its check alone. */
function fromCheck(tool: ToolName, check: ToolCheck | null): { ticked: boolean; words: string; button: SetupButton | null } {
  if (check === null) return { ticked: false, words: 'not checked yet', button: 'recheck' };
  switch (check.state) {
    case 'missing':
      return { ticked: false, words: 'not installed', button: 'install' };
    case 'old':
      return { ticked: false, words: `git ${check.detail ?? '(version unknown)'} is too old: 2.38 or later is needed`, button: 'install' };
    case 'signed-out':
      if (tool === 'claude' && check.detail) {
        return { ticked: false, words: `installed, signed in with ${check.detail}, not a claude.ai subscription`, button: 'sign-in' };
      }
      return { ticked: false, words: 'installed, signed out', button: 'sign-in' };
    case 'not-team':
      return { ticked: false, words: `${who('signed in')}, but not to a Team seat${check.detail ? ` (${check.detail})` : ''}: sign in with your Team seat`, button: 'sign-in' };
    case 'cant-read':
      return { ticked: false, words: `${who('signed in')}, can't read ${check.detail ?? 'what the jobs need'}`, button: 'recheck' };
    case 'ok':
      if (tool === 'git') return { ticked: true, words: `git ${check.detail ?? ''} installed`.replace(/\s+/g, ' '), button: null };
      if (check.account) return { ticked: true, words: check.detail ? `${who('')} · ${check.detail}` : who(''), button: null };
      return { ticked: true, words: check.detail ? `signed in (${check.detail})` : 'signed in', button: null };
  }

  /** "Signed in as <name> (<login>)" when the tool said who, else the plain words. */
  function who(plain: string): string {
    return check?.account ? accountWords(check.account) : plain;
  }
}

/** The states a tool reports itself signed in in (as `isSignedIn` in runner/setup.ts, which the window can't import). */
const SIGNED_IN: readonly ToolState[] = ['ok', 'not-team', 'cant-read'];

/** Whether the row asks "Is this you?", from its check's account and the confirmed one. Never for git. */
export function askOf(row: SetupRow): AccountAsk {
  const check = row.check;
  if (!isSignInTool(row.tool) || check === null || !SIGNED_IN.includes(check.state)) return null;
  return accountAsk(check.account, row.confirmed);
}

/**
 * One row's view: its check's words and button, then whether it asks "Is this you?" (a row asking isn't ticked), then
 * what any Install, Sign in or Switch account tab being watched changes.
 */
export function rowViewOf(row: SetupRow): RowView {
  const base = fromCheck(row.tool, row.check);
  const ask = askOf(row);
  const view: RowView = {
    tool: row.tool,
    label: LABELS[row.tool],
    ...base,
    ticked: base.ticked && ask === null,
    buttonLabel: base.button === null ? null : BUTTON_LABELS[base.button],
    note: null,
    checking: row.checking,
    ask,
    askId: ask === null ? null : (row.check?.account?.id ?? null),
  };
  const w = row.watch;
  if (w === null) return view;
  if (w.state === 'waiting') {
    const words =
      w.action === 'install'
        ? `Waiting for ${row.tool} to install…`
        : w.action === 'switch'
          ? `Waiting for ${row.tool} to report the new sign-in…`
          : `Waiting for ${row.tool} to report it's signed in…`;
    return { ...view, words, button: null, buttonLabel: null, note: `Finish in the ${w.tab} tab.`, ask: null, askId: null };
  }
  if (w.state === 'done') return { ...view, note: `You can close the ${w.tab} tab.` };
  const still =
    w.action === 'install'
      ? `${row.tool} isn't installed yet`
      : w.action === 'switch'
        ? `${row.tool} hasn't reported a new sign-in`
        : `${row.tool} hasn't reported it's signed in`;
  return { ...view, note: `After 10 minutes ${still}: ${view.words}.` };
}

/** A Waiting on you item for a tool now signed in to another account than the confirmed one. */
export interface AccountWait {
  tool: SignInTool;
  /** "twg is now signed in as B Other, not A Pilot: is this right?" */
  line: string;
  /** The reported account's id, which Yes confirms. */
  id: string;
}

/**
 * One item per tool whose account changed from the confirmed one (`changed`; a first sign-in asks on its Setup row
 * only). Gone once Yes confirms the new account, or the tool reports the confirmed one again.
 */
export function accountWaits(rows: SetupRow[]): AccountWait[] {
  return rows.flatMap((row) => {
    const account = row.check?.account ?? null;
    if (askOf(row) !== 'changed' || account === null || row.confirmed === null || !isSignInTool(row.tool)) return [];
    return [{ tool: row.tool, line: changedLine(row.tool, account, row.confirmed), id: account.id }];
  });
}

/** The header's "n waiting on you": every job that waits on you, and each changed account. */
export function waitingCount(jobsWaiting: number, rows: SetupRow[]): number {
  return jobsWaiting + accountWaits(rows).length;
}

/**
 * Why Up next and the Jira writes wait on twg's account, or null: until twg's first check of this run has finished,
 * and while twg is signed in to an account not confirmed, or another one than the confirmed one. Not while twg is
 * signed out or missing: Up next's sign-in card and the jobs' sign-in holds say that.
 */
export function jiraHoldOf(rows: SetupRow[]): string | null {
  const row = rows.find((r) => r.tool === 'twg');
  if (!row || row.check === null) return TWG_NOT_CHECKED;
  const ask = askOf(row);
  const account = row.check.account;
  if (ask === 'first') return TWG_NOT_CONFIRMED;
  if (ask === 'changed' && account && row.confirmed) return twgChangedHold(account, row.confirmed);
  return null;
}

/** Some row needs the engineer: the header's Setup link carries a mark. */
export function setupNeedsYou(rows: SetupRow[]): boolean {
  return rows.some((r) => r.check !== null && !rowViewOf(r).ticked);
}

/** The window opens on Setup at startup when any of claude, git, gh or twg isn't ticked: so always on a first run. */
export function opensOnSetup(rows: SetupRow[]): boolean {
  return rows.some((r) => !rowViewOf(r).ticked);
}

/** `ctl setup`'s line for a row: the tool, ok or what it needs, and the words. */
export function setupLine(row: SetupRow): string {
  const v = rowViewOf(row);
  const ask = v.ask ? `  (${IS_THIS_YOU} Answer on the Setup screen.)` : '';
  return `${row.tool.padEnd(6)} ${v.ticked ? 'ok   ' : 'needs'}  ${v.words}${v.note ? `  (${v.note})` : ''}${ask}`;
}

/** The button a sign-in card offers: Install for a tool that isn't installed, else Sign in. */
export function holdButton(hold: SignInHold): SetupButton {
  return hold.missing ? 'install' : 'sign-in';
}
