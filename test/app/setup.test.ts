// The Setup screen's words and buttons, when the window opens on it, and the header's link.

import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { readKnownRepos, repoList } from '../../src/runner/repos.js';
import { Store } from '../../src/store/store.js';
import type { AppState } from '../../src/app/api.js';
import { WaitingOnYou } from '../../src/app/renderer/Board.js';
import { JiraWritePanel } from '../../src/app/renderer/JiraWritePanel.js';
import { Setup } from '../../src/app/renderer/Setup.js';
import { UpNextColumn } from '../../src/app/renderer/UpNextColumn.js';
import { AccountHoldContext } from '../../src/app/renderer/accountHold.js';
import { type JiraWrite, createJob } from '../../src/core/job.js';
import type { UpNextView } from '../../src/runner/upnext.js';
import { accountWaits, holdButton, jiraHoldOf, opensOnSetup, rowViewOf, setupLine, setupNeedsYou, waitingCount } from '../../src/app/setup.js';
import { type Account, type ConfirmedAccount, TWG_NOT_CHECKED, TWG_NOT_CONFIRMED } from '../../src/core/account.js';
import { signInLine } from '../../src/core/signin.js';
import type { SetupRow, ToolCheck, ToolState } from '../../src/runner/setup.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = (...p: string[]): string => readFileSync(join(ROOT, ...p), 'utf8');
const T = '2026-12-13T09:00:00.000Z';

function row(
  tool: SetupRow['tool'],
  state: ToolState | null,
  detail: string | null = null,
  watch: SetupRow['watch'] = null,
  account: Account | null = null,
  confirmed: ConfirmedAccount | null = null,
): SetupRow {
  const check: ToolCheck | null = state === null ? null : { tool, state, detail, account, at: T };
  return { tool, check, checking: false, watch, confirmed };
}

const PILOT: Account = { id: 'acc-1', name: 'A Pilot', login: 'a@x.test' };
const OTHER: Account = { id: 'acc-2', name: 'B Other', login: 'b@x.test' };
const confirmedAs = (a: Account, tool: ConfirmedAccount['tool'] = 'twg'): ConfirmedAccount => ({ tool, ...a, at: T });
/** Text as React's static markup writes it (an apostrophe escaped). */
const markup = (text: string): string => text.replace(/'/g, '&#x27;');

const ticked = (): SetupRow[] => [row('claude', 'ok'), row('git', 'ok', '2.47.0'), row('gh', 'ok'), row('twg', 'ok')];

describe('a fresh install, its first run (R1)', () => {
  let data: string;
  beforeEach(() => {
    data = mkdtempSync(join(tmpdir(), 'ariadne-first-run-'));
  });
  afterEach(() => rmSync(data, { recursive: true, force: true }));

  it('opens on the Setup screen: a fresh store has no account confirmed, so even with every tool signed in a row asks', () => {
    const store = new Store(join(data, 'jobs.sqlite'));
    try {
      expect(store.confirmedAccounts()).toEqual([]);
      const confirmedOf = (tool: SetupRow['tool']) => store.confirmedAccounts().find((c) => c.tool === tool) ?? null;
      const rows: SetupRow[] = (['claude', 'git', 'gh', 'twg'] as const).map((tool) =>
        row(tool, 'ok', tool === 'git' ? '2.47.0' : null, null, tool === 'git' ? null : { ...PILOT, id: `${tool}-1` }, confirmedOf(tool)),
      );
      expect(opensOnSetup(rows)).toBe(true);
      // And before the first check comes back, nothing is ticked either.
      expect(opensOnSetup((['claude', 'git', 'gh', 'twg'] as const).map((tool) => row(tool, null)))).toBe(true);
    } finally {
      store.close();
    }
  });

  it('starts with an empty repo list: no repos.json in a new data folder, and none shipped', () => {
    expect(readKnownRepos(data)).toEqual({ repos: [] });
    expect(repoList(data)()).toEqual({ repos: [], error: null });
    expect(existsSync(join(data, 'repos.json'))).toBe(false);
    // The installer's files are the app's own: nothing from a data folder (test/scripts/installer.test.ts holds the rest).
    const files = /files: \[([^\]]*)\]/.exec(read('electron-builder.cjs'))?.[1];
    expect(files).toBeDefined();
    expect(files).not.toMatch(/repos\.json|jobs\.sqlite|\.work-loop|projects/);
  });
});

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

describe('who each tool is signed in as (done-when 1 to 3, 5 to 8)', () => {
  it('twg, gh (with and without a name) and claude say who, from the account their check read', () => {
    const twg = rowViewOf(row('twg', 'ok', null, null, PILOT, confirmedAs(PILOT)));
    expect(twg).toMatchObject({ ticked: true, words: 'Signed in as A Pilot (a@x.test)', ask: null });
    const gh = { id: '42', name: 'A Pilot', login: 'apilot' };
    expect(rowViewOf(row('gh', 'ok', null, null, gh, confirmedAs(gh, 'gh'))).words).toBe('Signed in as A Pilot (apilot)');
    const nameless = { id: '42', name: 'apilot', login: 'apilot' };
    expect(rowViewOf(row('gh', 'ok', null, null, nameless, confirmedAs(nameless, 'gh'))).words).toBe('Signed in as apilot');
    const claude = { id: 'a@x.test|org-1', name: 'a@x.test', login: 'Org' };
    expect(rowViewOf(row('claude', 'ok', null, null, claude, confirmedAs(claude, 'claude'))).words).toBe('Signed in as a@x.test (Org)');
    // With what else the row says.
    expect(rowViewOf(row('twg', 'cant-read', 'ND', null, PILOT, confirmedAs(PILOT))).words).toBe("Signed in as A Pilot (a@x.test), can't read ND");
    expect(rowViewOf(row('gh', 'ok', 'no GitHub repos added yet', null, gh, confirmedAs(gh, 'gh'))).words).toBe('Signed in as A Pilot (apilot) · no GitHub repos added yet');
  });

  it('a signed-in row with no confirmed account asks Is this you, and is not ticked', () => {
    for (const tool of ['claude', 'gh', 'twg'] as const) {
      const v = rowViewOf(row(tool, 'ok', null, null, PILOT));
      expect(v).toMatchObject({ ticked: false, ask: 'first', askId: 'acc-1' });
    }
    expect(setupNeedsYou([row('twg', 'ok', null, null, PILOT)])).toBe(true);
    expect(opensOnSetup([row('claude', 'ok'), row('git', 'ok', '2.47.0'), row('gh', 'ok'), row('twg', 'ok', null, null, PILOT)])).toBe(true);
    expect(setupLine(row('twg', 'ok', null, null, PILOT))).toBe('twg    needs  Signed in as A Pilot (a@x.test)  (Is this you? Answer on the Setup screen.)');
    // Signed out or not checked: nothing to ask.
    expect(rowViewOf(row('twg', 'signed-out')).ask).toBeNull();
    expect(rowViewOf(row('git', 'ok', '2.47.0', null, PILOT)).ask).toBeNull();
  });

  it('once confirmed it ticks with no question; a different account asks again and raises one Waiting on you item', () => {
    const confirmed = confirmedAs(PILOT);
    const same = [row('twg', 'ok', null, null, PILOT, confirmed)];
    expect(rowViewOf(same[0] as SetupRow)).toMatchObject({ ticked: true, ask: null });
    expect(accountWaits(same)).toEqual([]);
    expect(waitingCount(2, same)).toBe(2);

    const changed = [row('claude', 'ok'), row('twg', 'ok', null, null, OTHER, confirmed)];
    expect(rowViewOf(changed[1] as SetupRow)).toMatchObject({ ticked: false, ask: 'changed', askId: 'acc-2', words: 'Signed in as B Other (b@x.test)' });
    expect(accountWaits(changed)).toEqual([{ tool: 'twg', id: 'acc-2', line: 'twg is now signed in as B Other, not A Pilot: is this right?' }]);
    // Counted in the header's waiting number.
    expect(waitingCount(2, changed)).toBe(3);
    // A first sign-in asks on its row only.
    expect(accountWaits([row('twg', 'ok', null, null, OTHER)])).toEqual([]);

    // Yes on it records the new account: the item goes.
    const after = [row('twg', 'ok', null, null, OTHER, confirmedAs(OTHER))];
    expect(accountWaits(after)).toEqual([]);
    expect(rowViewOf(after[0] as SetupRow).ticked).toBe(true);
  });

  it('a Switch account tab hides the question while it waits, and says what it waits for', () => {
    const waiting = rowViewOf(row('twg', 'ok', null, { action: 'switch', tab: 'Switch twg account', state: 'waiting' }, OTHER, confirmedAs(PILOT)));
    expect(waiting).toMatchObject({ words: 'Waiting for twg to report the new sign-in…', note: 'Finish in the Switch twg account tab.', ask: null });
    const gaveUp = rowViewOf(row('twg', 'ok', null, { action: 'switch', tab: 'Switch twg account', state: 'gave-up' }, PILOT));
    expect(gaveUp.note).toBe("After 10 minutes twg hasn't reported a new sign-in: Signed in as A Pilot (a@x.test).");
  });
});

describe("Up next and the Jira writes wait on twg's account (done-when 10, 11)", () => {
  it("holds until twg's first check, while it isn't confirmed, and while another account is reported", () => {
    expect(jiraHoldOf([row('twg', null)])).toBe(TWG_NOT_CHECKED);
    expect(jiraHoldOf([row('twg', 'ok', null, null, PILOT)])).toBe(TWG_NOT_CONFIRMED);
    expect(jiraHoldOf([row('twg', 'ok', null, null, OTHER, confirmedAs(PILOT))])).toBe('twg is now signed in as B Other, not A Pilot: confirm it on Setup');
    expect(jiraHoldOf([row('twg', 'ok', null, null, PILOT, confirmedAs(PILOT))])).toBeNull();
    // Signed out: the sign-in holds say that, not this.
    expect(jiraHoldOf([row('twg', 'signed-out')])).toBeNull();
    // gh's and claude's accounts hold nothing.
    expect(jiraHoldOf([row('gh', 'ok', null, null, OTHER), row('twg', 'ok', null, null, PILOT, confirmedAs(PILOT))])).toBeNull();
  });

  it('main.ts gives the hold to the Runner and Up next, and reads Up next again once it lifts', () => {
    const main = read('src', 'app', 'main.ts');
    expect(main).toContain('jiraAccountHold: () => jiraHold()');
    expect(main).toContain('accountHold: () => jiraHold()');
    const changed = main.slice(main.indexOf('function setupChanged'), main.indexOf('\n}\n', main.indexOf('function setupChanged')));
    expect(changed).toContain('runner.jiraAccountChanged()');
    expect(changed).toContain('if (upNext.heldOnAccount()) void upNext.refresh()');
  });

  it('the Jira write card says the hold and greys Write it (not Read again); with no hold it is as before', () => {
    const job = createJob({ id: 'job-1', request: 'ND-7', kind: 'ticket', ticketKey: 'ND-7', repoPath: 'C:/r', baseBranch: 'main' }, T);
    const write: JiraWrite = { id: 'claim-1', ticket: 'ND-7', kind: 'assign', value: 'acc-1', comment: null, title: 'Assign ND-7 to you', state: 'proposed', result: null };
    const draw = (w: JiraWrite, hold: string | null): string =>
      renderToStaticMarkup(createElement(AccountHoldContext.Provider, { value: hold }, createElement(JiraWritePanel, { job, write: w })));
    const held = draw(write, TWG_NOT_CONFIRMED);
    expect(held).toContain(markup(TWG_NOT_CONFIRMED));
    expect(held).toMatch(/<button type="button" class="primary" disabled="">Write it<\/button>/);
    const free = draw(write, null);
    expect(free).not.toContain(markup(TWG_NOT_CONFIRMED));
    expect(free).toMatch(/<button type="button" class="primary">Write it<\/button>/);
    const readAgain = draw({ ...write, kind: 'read', state: 'failed', result: 'no' }, TWG_NOT_CONFIRMED);
    expect(readAgain).not.toContain(markup(TWG_NOT_CONFIRMED));
    expect(read('src', 'app', 'renderer', 'main.tsx')).toContain('<AccountHoldContext.Provider value={state.jiraHold ?? null}>');
  });

  it('Up next shows the hold with Open Setup instead of a suggestion', () => {
    const upNext: UpNextView = { suggestion: null, askOthers: 0, readAt: null, reading: false, error: null, signIn: null, accountHold: TWG_NOT_CONFIRMED, product: null, repoPath: null };
    const state = { jobs: [], repos: [], upNext } as unknown as AppState;
    const html = renderToStaticMarkup(createElement(UpNextColumn, { state, openSetup: () => {} }));
    expect(html).toContain(markup(TWG_NOT_CONFIRMED));
    expect(html).toContain('Open Setup');
    expect(html).not.toContain('Not read yet.');
  });
});

describe('Waiting on you shows a changed sign-in (done-when 7)', () => {
  it('draws Your sign-ins first, with the line, Yes and Switch account, and nothing when no job or account waits', () => {
    const accounts = accountWaits([row('twg', 'ok', null, null, OTHER, confirmedAs(PILOT))]);
    const html = renderToStaticMarkup(createElement(WaitingOnYou, { waiting: [], accounts, repos: [], open: () => {} }));
    expect(html).toContain('Waiting on you');
    expect(html).toContain('Your sign-ins');
    expect(html).toContain('twg is now signed in as B Other, not A Pilot: is this right?');
    expect(html).toContain('>Yes</button>');
    expect(html).toContain('>Switch account</button>');
    expect(renderToStaticMarkup(createElement(WaitingOnYou, { waiting: [], repos: [], open: () => {} }))).toBe('');
  });

  it('the Setup row draws Is this you with Yes and Switch account', () => {
    const html = renderToStaticMarkup(createElement(Setup, { rows: [row('twg', 'ok', null, null, PILOT)], back: () => {} }));
    expect(html).toContain('Signed in as A Pilot (a@x.test)');
    expect(html).toContain('Is this you?');
    expect(html).toContain('>Switch account</button>');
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
