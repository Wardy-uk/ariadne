// The Setup screen's words and buttons, when the window opens on it, and the header's link.

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { holdButton, opensOnSetup, rowViewOf, setupLine, setupNeedsYou } from '../../src/app/setup.js';
import { signInLine } from '../../src/core/signin.js';
import type { SetupRow, ToolCheck, ToolState } from '../../src/runner/setup.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = (...p: string[]): string => readFileSync(join(ROOT, ...p), 'utf8');
const T = '2026-12-13T09:00:00.000Z';

function row(tool: SetupRow['tool'], state: ToolState | null, detail: string | null = null, watch: SetupRow['watch'] = null): SetupRow {
  const check: ToolCheck | null = state === null ? null : { tool, state, detail, at: T };
  return { tool, check, checking: false, watch };
}

const ticked = (): SetupRow[] => [row('claude', 'ok'), row('git', 'ok', '2.47.0'), row('gh', 'ok'), row('twg', 'ok')];

describe("a row's words and its one button (check 1)", () => {
  it('missing gives Install, signed out gives Sign in, signed in is ticked with no button', () => {
    for (const tool of ['claude', 'gh', 'twg'] as const) {
      expect(rowViewOf(row(tool, 'missing'))).toMatchObject({ ticked: false, words: 'not installed', button: 'install', buttonLabel: 'Install' });
      expect(rowViewOf(row(tool, 'signed-out'))).toMatchObject({ ticked: false, words: 'installed, signed out', button: 'sign-in', buttonLabel: 'Sign in' });
      expect(rowViewOf(row(tool, 'ok'))).toMatchObject({ ticked: true, words: 'signed in', button: null, buttonLabel: null });
    }
  });

  it('claude on another login, or not on a Team seat, says so in words', () => {
    expect(rowViewOf(row('claude', 'signed-out', 'console')).words).toBe('installed, signed in with console, not a claude.ai subscription');
    expect(rowViewOf(row('claude', 'not-team', 'pro'))).toMatchObject({
      ticked: false,
      words: 'signed in, but not to a Team seat (pro): sign in with your Team seat',
      button: 'sign-in',
    });
  });

  it("twg that can't read ND, and gh that can't read a repo, say what", () => {
    expect(rowViewOf(row('twg', 'cant-read', 'ND'))).toMatchObject({ ticked: false, words: "signed in, can't read ND", button: 'recheck', buttonLabel: 'Check again' });
    expect(rowViewOf(row('gh', 'cant-read', 'example/one, other/two')).words).toBe("signed in, can't read example/one, other/two");
    expect(rowViewOf(row('gh', 'ok', 'no GitHub repos added yet'))).toMatchObject({ ticked: true, words: 'signed in (no GitHub repos added yet)' });
  });

  it('git: missing gives Install, too old says the version needed, 2.38 or later is ticked', () => {
    expect(rowViewOf(row('git', 'missing')).button).toBe('install');
    expect(rowViewOf(row('git', 'old', '2.30.1'))).toMatchObject({ ticked: false, words: 'git 2.30.1 is too old: 2.38 or later is needed', button: 'install' });
    expect(rowViewOf(row('git', 'ok', '2.38.0'))).toMatchObject({ ticked: true, words: 'git 2.38.0 installed', button: null });
  });

  it('a row not checked yet offers Check again', () => {
    expect(rowViewOf(row('twg', null))).toMatchObject({ ticked: false, words: 'not checked yet', button: 'recheck' });
  });

  it('a watched tab hides the button while waiting, then says the tab can close', () => {
    const waiting = rowViewOf(row('twg', 'signed-out', null, { action: 'sign-in', tab: 'Sign in to twg', state: 'waiting' }));
    expect(waiting).toMatchObject({ words: "Waiting for twg to report it's signed in…", button: null, note: 'Finish in the Sign in to twg tab.' });
    const done = rowViewOf(row('twg', 'ok', null, { action: 'sign-in', tab: 'Sign in to twg', state: 'done' }));
    expect(done).toMatchObject({ ticked: true, note: 'You can close the Sign in to twg tab.' });
    const gaveUp = rowViewOf(row('gh', 'missing', null, { action: 'install', tab: 'Install gh', state: 'gave-up' }));
    expect(gaveUp).toMatchObject({ button: 'install', note: "After 10 minutes gh isn't installed yet: not installed." });
  });
});

describe('the window opens on Setup when a tool needs it (check 11)', () => {
  it('opens on Setup if any of the four is not ticked, and on the board when all are', () => {
    expect(opensOnSetup(ticked())).toBe(false);
    for (let i = 0; i < 4; i++) {
      const rows = ticked();
      const r = rows[i] as SetupRow;
      rows[i] = row(r.tool, r.tool === 'git' ? 'old' : 'signed-out', '2.30.1');
      expect(opensOnSetup(rows)).toBe(true);
    }
    expect(opensOnSetup([row('claude', 'missing'), row('git', null), row('gh', null), row('twg', null)])).toBe(true);
  });

  it("marks the header's link only for a row that has been checked and needs the engineer", () => {
    expect(setupNeedsYou(ticked())).toBe(false);
    expect(setupNeedsYou([row('claude', null), row('git', null), row('gh', null), row('twg', null)])).toBe(false);
    expect(setupNeedsYou([...ticked().slice(0, 3), row('twg', 'cant-read', 'ND')])).toBe(true);
  });

  it('main.ts shows Setup once the startup check finds a row not ticked', () => {
    const main = read('src', 'app', 'main.ts');
    expect(main).toMatch(/setup\.start\(\)\.then\(\(rows\) => \{\s*if \(opensOnSetup\(rows\)\) showSetup\(\);/);
    expect(main).toContain('showAndSend(CHANNELS.showSetup)');
  });

  it('the header has a Setup link on every view, and the view draws the Setup screen', () => {
    const win = read('src', 'app', 'renderer', 'main.tsx');
    expect(win).toContain("onClick={() => show('setup')}");
    expect(win).toContain('window.workLoop.onShowSetup(');
    expect(win).toContain('<Setup rows={state.setup}');
  });
});

describe('the app starts with no claude (check 12)', () => {
  it("main.ts doesn't exit when claude isn't found, and looks for it again", () => {
    const main = read('src', 'app', 'main.ts');
    const find = main.slice(main.indexOf('function findClaude'), main.indexOf('function claudeNow'));
    expect(find).toContain('resolveClaude(');
    expect(find).toContain('return null;');
    expect(find).not.toContain('process.exit');
    expect(main).toContain('claude ??= findClaude();');
  });
});

describe('ctl setup and the sign-in card (checks 13 and 7)', () => {
  it('prints one line per row: the tool, ok or needs, and the words', () => {
    expect(setupLine(row('git', 'ok', '2.47.0'))).toBe('git    ok     git 2.47.0 installed');
    expect(setupLine(row('twg', 'signed-out'))).toBe('twg    needs  installed, signed out');
    expect(setupLine(row('gh', 'missing', null, { action: 'install', tab: 'Install gh', state: 'waiting' }))).toBe(
      'gh     needs  Waiting for gh to install…  (Finish in the Install gh tab.)',
    );
  });

  it("words a held job's card, with Install for a tool that isn't there and Sign in otherwise", () => {
    expect(signInLine({ tool: 'twg', missing: false })).toBe('twg is signed out: sign in again');
    expect(signInLine({ tool: 'claude', missing: true })).toBe("claude isn't installed: install it");
    expect(holdButton({ tool: 'gh', missing: false })).toBe('sign-in');
    expect(holdButton({ tool: 'claude', missing: true })).toBe('install');
  });
});
