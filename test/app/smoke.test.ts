// The app's half of the installer smoke check (src/app/smoke.ts, the --smoke-check flag): the flag, the verdict on a first
// run, its one line, and that main.ts reads the flag in one place and its verdict path only writes that line and quits.

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { SMOKE_FLAG, SMOKE_LIMIT_MS, SMOKE_TIMEOUT_LINE, type SmokeSeen, isSmokeCheck, smokeLine, smokeVerdict } from '../../src/app/smoke.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

/** A first run as it should be. */
const GOOD: SmokeSeen = { tools: ['claude', 'git', 'gh', 'twg'], repoCount: 0, reposError: null, setupOpens: true, boxMode: 'add-repo', setupRows: 4 };

describe('isSmokeCheck', () => {
  it('finds the flag, and only that flag', () => {
    expect(SMOKE_FLAG).toBe('--smoke-check');
    expect(isSmokeCheck(['ARIADNE.exe', '--smoke-check'])).toBe(true);
    expect(isSmokeCheck(['ARIADNE.exe'])).toBe(false);
    expect(isSmokeCheck(['ARIADNE.exe', '--updated'])).toBe(false);
    expect(isSmokeCheck(['ARIADNE.exe', '--smoke-checks', 'smoke-check'])).toBe(false);
  });
});

describe('smokeVerdict', () => {
  it('is ok for a first run: the four tools, no repos, no error, Setup opening, Add a repo, four rows drawn', () => {
    expect(smokeVerdict(GOOD)).toEqual({ ok: true });
    expect(smokeLine({ ok: true })).toBe('smoke-check: ok');
  });

  it.each<[string, Partial<SmokeSeen>, RegExp]>([
    ['a missing tool row', { tools: ['claude', 'git', 'gh'] }, /the Setup tools are claude, git, gh, not claude, git, gh, twg/],
    ['an extra tool row', { tools: ['claude', 'git', 'gh', 'twg', 'az'] }, /the Setup tools are claude, git, gh, twg, az, not/],
    ['no tool rows', { tools: [] }, /the Setup tools are none, not/],
    ['a repo present', { repoCount: 1 }, /lists 1 repo\(s\), not 0/],
    ['a repos error', { reposError: 'repos.json doesn\'t parse: x' }, /repos\.json: repos\.json doesn't parse: x/],
    ['Setup not opening', { setupOpens: false }, /does not open on Setup/],
    ['the box not on Add a repo', { boxMode: 'new-job' }, /offers new-job, not add-repo/],
    ['no Setup rows drawn', { setupRows: 0 }, /the Setup screen drew 0 rows, not 4/],
  ])('fails, naming the cause, for %s', (_name, change, reason) => {
    const verdict = smokeVerdict({ ...GOOD, ...change });
    expect(verdict.ok).toBe(false);
    if (verdict.ok) return;
    expect(verdict.reasons).toHaveLength(1);
    expect(verdict.reasons[0]).toMatch(reason);
    expect(smokeLine(verdict)).toBe(`smoke-check: FAIL ${verdict.reasons[0]}`);
  });

  it('names every broken rule, joined in one line', () => {
    const verdict = smokeVerdict({ ...GOOD, repoCount: 2, setupRows: 0 });
    if (verdict.ok) throw new Error('expected a failure');
    expect(verdict.reasons).toHaveLength(2);
    expect(smokeLine(verdict)).toMatch(/^smoke-check: FAIL .*; the Setup screen drew 0 rows, not 4$/);
  });

  it('has a timeout line the check reads as a failure, and a limit under the check\'s own', () => {
    expect(SMOKE_TIMEOUT_LINE).toMatch(/^smoke-check: FAIL /);
    expect(SMOKE_LIMIT_MS).toBe(90_000);
  });
});

describe('the flag in main.ts', () => {
  // LF whatever the checkout's line endings, so the function's end is found.
  const main = readFileSync(join(ROOT, 'src', 'app', 'main.ts'), 'utf8').replace(/\r\n/g, '\n');
  const code = main.replace(/^\s*(\/\/|\/\*|\*).*$/gm, '');
  const start = main.indexOf('function smokeWatch()');
  const watch = main.slice(start, main.indexOf('\n}\n', start) + 2);

  it('is read in one place, and a start without it takes the old path', () => {
    expect(code.match(/isSmokeCheck\(/g)).toHaveLength(1);
    expect(code).toMatch(/const smoke = isSmokeCheck\(process\.argv\)/);
    expect(code.match(/\bsmoke\b/g)?.length).toBeGreaterThan(1);
    // The calls a normal start makes stay, behind `if (!smoke)`.
    expect(code).toMatch(/if \(!smoke\) \{\s*void upNext\.refresh\(\);[\s\S]*?void savedSearches\.refresh\(\);[\s\S]*?updater\?\.start\(\);\s*\}/);
    expect(code).toMatch(/const smokeSetup = smoke \? smokeWatch\(\) : null;/);
  });

  it('its verdict path only reads state, writes its line to the relaunch log and quits', () => {
    expect(start).toBeGreaterThan(-1);
    expect(watch).toMatch(/relaunchLog\(line\)/);
    expect(watch).toMatch(/if \(ok\) \{\s*relaunchLog\(line\);\s*quit\(\);\s*\} else smokeExit\(line\);/);
    expect(watch).toMatch(/smokeVerdict\(/);
    // No job, Jira, twg, runner, project or answer call.
    for (const forbidden of ['runner.', 'projects.', 'upNext.', 'feedback.', 'reporter.', 'store.', 'setup.', 'dispatch', 'answer', 'twg', 'jira', 'Jira', 'startClaude', 'fetch(']) {
      expect(watch, forbidden).not.toContain(forbidden);
    }
  });

  it('smoke.ts is pure: no electron and no node: import', () => {
    const smoke = readFileSync(join(ROOT, 'src', 'app', 'smoke.ts'), 'utf8');
    expect(smoke).not.toMatch(/from 'electron'|from 'node:|require\(/);
  });
});
