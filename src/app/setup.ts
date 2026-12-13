// What the Setup screen shows for each tool, worked out from its last check. Pure, with type-only imports, so the window
// bundles it: the renderer only draws these.

import type { SignInHold, ToolName } from '../core/signin.js';
import type { SetupRow, ToolCheck } from '../runner/setup.js';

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
}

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
      return { ticked: false, words: `signed in, but not to a Team seat${check.detail ? ` (${check.detail})` : ''}: sign in with your Team seat`, button: 'sign-in' };
    case 'cant-read':
      return { ticked: false, words: `signed in, can't read ${check.detail ?? 'what the jobs need'}`, button: 'recheck' };
    case 'ok':
      if (tool === 'git') return { ticked: true, words: `git ${check.detail ?? ''} installed`.replace(/\s+/g, ' '), button: null };
      return { ticked: true, words: check.detail ? `signed in (${check.detail})` : 'signed in', button: null };
  }
}

/** One row's view: its check's words and button, then what any Install or Sign in tab being watched changes. */
export function rowViewOf(row: SetupRow): RowView {
  const base = fromCheck(row.tool, row.check);
  const view: RowView = {
    tool: row.tool,
    label: LABELS[row.tool],
    ...base,
    buttonLabel: base.button === null ? null : BUTTON_LABELS[base.button],
    note: null,
    checking: row.checking,
  };
  const w = row.watch;
  if (w === null) return view;
  if (w.state === 'waiting') {
    const words = w.action === 'install' ? `Waiting for ${row.tool} to install…` : `Waiting for ${row.tool} to report it's signed in…`;
    return { ...view, words, button: null, buttonLabel: null, note: `Finish in the ${w.tab} tab.` };
  }
  if (w.state === 'done') return { ...view, note: `You can close the ${w.tab} tab.` };
  const still = w.action === 'install' ? `${row.tool} isn't installed yet` : `${row.tool} hasn't reported it's signed in`;
  return { ...view, note: `After 10 minutes ${still}: ${view.words}.` };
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
  return `${row.tool.padEnd(6)} ${v.ticked ? 'ok   ' : 'needs'}  ${v.words}${v.note ? `  (${v.note})` : ''}`;
}

/** The button a sign-in card offers: Install for a tool that isn't installed, else Sign in. */
export function holdButton(hold: SignInHold): SetupButton {
  return hold.missing ? 'install' : 'sign-in';
}
