// ARIADNE's own updates, the pure part (src/core/appupdate.ts): the update source, which release is newer, the
// release's manifest, what startup does with a staged update, and the words.

import { describe, expect, it } from 'vitest';
import {
  CHECK_EVERY_MS,
  DEFAULT_UPDATE_SOURCE,
  versionLabel,
  type InstallAttempt,
  MANIFEST_NAME,
  type StagedUpdate,
  bannerShowsUpdate,
  canRestartToInstall,
  ghWhy,
  installAtStart,
  installerName,
  newerThan,
  parseManifest,
  parseSource,
  pickRelease,
  updateLine,
} from '../../src/core/appupdate.js';

const GITHUB = { text: 'Wardy-uk/ariadne', host: 'github.com', owner: 'Wardy-uk', repo: 'ariadne' };
const release = (tag: string, extra: Record<string, unknown> = {}) => ({
  tagName: tag,
  isDraft: false,
  isPrerelease: false,
  assets: [{ name: installerName(tag.replace(/^v/, '')) }, { name: MANIFEST_NAME }],
  ...extra,
});

describe('how often an installed copy looks for a release', () => {
  it('every hour, so a release published after startup is found the same day (23 Dec 2026: 0.1.3 waited for the daily check)', () => {
    expect(CHECK_EVERY_MS).toBe(60 * 60 * 1000);
  });
});

describe('the version beside the About button', () => {
  it('is the running version with a v; nothing when there is none', () => {
    expect(versionLabel('0.1.3')).toBe('v0.1.3');
    expect(versionLabel('')).toBeNull();
    expect(versionLabel(undefined)).toBeNull();
  });
});

describe('the update source', () => {
  it('defaults to Wardy-uk/ariadne', () => {
    expect(DEFAULT_UPDATE_SOURCE).toBe('Wardy-uk/ariadne');
  });

  it('takes OWNER/REPO, and HOST/OWNER/REPO as written (gh --repo takes it as it is)', () => {
    expect(parseSource('Wardy-uk/ariadne')).toEqual(GITHUB);
    expect(parseSource(' other-org/ariadne ')).toEqual({ text: 'other-org/ariadne', host: 'github.com', owner: 'other-org', repo: 'ariadne' });
    expect(parseSource('github.nurtur.example/Labs/ariadne')).toEqual({ text: 'github.nurtur.example/Labs/ariadne', host: 'github.nurtur.example', owner: 'Labs', repo: 'ariadne' });
  });

  it('refuses anything that could be a flag, a path or a URL, saying why', () => {
    for (const bad of ['', 'ariadne', '-R/x', 'a/b/c/d', 'https://github.com/a/b', 'a b/c', 'a/--json', '../x/y', 'a/b;rm']) {
      const parsed = parseSource(bad);
      expect('why' in parsed, bad).toBe(true);
    }
    expect(parseSource(42)).toEqual({ why: expect.stringMatching(/empty/) });
  });
});

describe('which release is newer', () => {
  it('compares versions by number, a v prefix allowed, a prerelease below its release', () => {
    expect(newerThan('0.2.0', '0.1.0')).toBe(true);
    expect(newerThan('v0.10.0', '0.9.9')).toBe(true);
    expect(newerThan('1.0.0', '0.99.99')).toBe(true);
    expect(newerThan('0.1.0', '0.1.0')).toBe(false);
    expect(newerThan('0.1.0', '0.2.0')).toBe(false);
    expect(newerThan('0.2.0', '0.2.0-beta.1')).toBe(true);
    expect(newerThan('0.2.0-beta.1', '0.2.0')).toBe(false);
    expect(newerThan('not-a-version', '0.1.0')).toBe(false);
  });

  it('picks a newer release with its installer and manifest', () => {
    expect(pickRelease(release('v0.2.0'), '0.1.0')).toEqual({ tag: 'v0.2.0', version: '0.2.0', installer: 'ARIADNE-Setup-0.2.0.exe', manifest: 'ARIADNE-release.json' });
  });

  it('downloads nothing for the same version, an older one, a draft or a prerelease', () => {
    expect(pickRelease(release('v0.1.0'), '0.1.0')).toEqual({ none: '0.1.0 is the newest', newest: '0.1.0' });
    expect(pickRelease(release('v0.0.9'), '0.1.0')).toMatchObject({ none: expect.any(String) });
    expect(pickRelease(release('v0.2.0', { isDraft: true }), '0.1.0')).toEqual({ none: 'v0.2.0 is a draft' });
    expect(pickRelease(release('v0.2.0', { isPrerelease: true }), '0.1.0')).toEqual({ none: 'v0.2.0 is a prerelease' });
    expect(pickRelease(release('v0.2.0-rc.1'), '0.1.0')).toEqual({ none: 'v0.2.0-rc.1 is a prerelease' });
  });

  it("downloads nothing from a release missing its installer or manifest, or whose tag isn't a version", () => {
    expect(pickRelease(release('v0.2.0', { assets: [{ name: MANIFEST_NAME }] }), '0.1.0')).toEqual({ none: 'v0.2.0 has no ARIADNE-Setup-0.2.0.exe', missing: true });
    expect(pickRelease(release('v0.2.0', { assets: [{ name: 'ARIADNE-Setup-0.2.0.exe' }] }), '0.1.0')).toEqual({ none: 'v0.2.0 has no ARIADNE-release.json', missing: true });
    expect(pickRelease(release('latest'), '0.1.0')).toMatchObject({ none: expect.stringMatching(/isn't a version/) });
    expect(pickRelease({}, '0.1.0')).toMatchObject({ none: expect.any(String) });
  });

  it('marks a newer release it cannot install as missing, a tag newer than its installer included, and never one that is not newer', () => {
    expect(pickRelease(release('v0.2.0', { assets: [{ name: 'ARIADNE-Setup-0.1.9.exe' }, { name: MANIFEST_NAME }] }), '0.1.0')).toEqual({
      none: 'v0.2.0 has no ARIADNE-Setup-0.2.0.exe',
      missing: true,
    });
    // Not newer, a draft or a prerelease: not a failure, whatever it carries.
    for (const r of [release('v0.1.0', { assets: [] }), release('v0.2.0', { isDraft: true, assets: [] }), release('v0.2.0', { isPrerelease: true, assets: [] })]) {
      expect(pickRelease(r, '0.1.0')).not.toHaveProperty('missing');
    }
    expect(updateLine({ kind: 'failed', why: 'v0.2.0 has no ARIADNE-Setup-0.2.0.exe' })).toBe("Couldn't check for updates: v0.2.0 has no ARIADNE-Setup-0.2.0.exe");
  });
});

describe("the release's manifest", () => {
  const sha = 'a'.repeat(128);
  it('reads a version, a plain file name and a hex SHA-512', () => {
    expect(parseManifest(JSON.stringify({ version: '0.2.0', file: 'ARIADNE-Setup-0.2.0.exe', sha512: sha.toUpperCase() }))).toEqual({
      version: '0.2.0',
      file: 'ARIADNE-Setup-0.2.0.exe',
      sha512: sha,
    });
  });
  it('refuses anything else', () => {
    for (const bad of ['', 'nope', '{}', JSON.stringify({ version: '0.2.0', file: '../x.exe', sha512: sha }), JSON.stringify({ version: '0.2.0', file: 'a.exe', sha512: 'abc' })]) {
      expect(parseManifest(bad), bad).toBeNull();
    }
  });
});

describe('an update at startup', () => {
  const staged = (version: string): StagedUpdate => ({ version, file: `C:/data/updates/${version}/ARIADNE-Setup-${version}.exe`, sha512: 'x', source: 'Wardy-uk/ariadne', at: 't' });
  const attempt = (version: string): InstallAttempt => ({ version, at: 't', log: 'C:/data/logs/update.log' });

  it('installs a staged update newer than the running copy', () => {
    expect(installAtStart(staged('0.2.0'), null, '0.1.0')).toEqual({ act: 'install', staged: staged('0.2.0') });
  });

  it("doesn't install again after an install of that version came back on the old one: it says so", () => {
    expect(installAtStart(staged('0.2.0'), attempt('0.2.0'), '0.1.0')).toEqual({ act: 'failed', attempt: attempt('0.2.0') });
    expect(installAtStart(null, attempt('0.2.0'), '0.1.0')).toEqual({ act: 'failed', attempt: attempt('0.2.0') });
  });

  it('installs a staged version newer than a failed attempt: a release that fixes the broken one', () => {
    expect(installAtStart(staged('0.2.1'), attempt('0.2.0'), '0.1.0')).toEqual({ act: 'install', staged: staged('0.2.1') });
    // An older or the same staged version still counts as the failure.
    expect(installAtStart(staged('0.1.5'), attempt('0.2.0'), '0.1.0')).toEqual({ act: 'failed', attempt: attempt('0.2.0') });
  });

  it('tidies away an update that has installed, or is stale', () => {
    expect(installAtStart(staged('0.2.0'), attempt('0.2.0'), '0.2.0')).toEqual({ act: 'clean' });
    expect(installAtStart(staged('0.1.0'), null, '0.2.0')).toEqual({ act: 'clean' });
    expect(installAtStart(null, null, '0.1.0')).toEqual({ act: 'none' });
  });
});

describe('the words', () => {
  it("says gh's failure in one line, naming what to do", () => {
    expect(ghWhy(GITHUB, { spawnError: 'spawn gh ENOENT' })).toBe("gh isn't installed: install it on the Setup screen");
    expect(ghWhy(GITHUB, { code: 4, stderr: 'To get started with GitHub CLI, please run:  gh auth login\n' })).toBe(
      "gh isn't signed in to github.com: sign in on the Setup screen",
    );
    const ghe = { text: 'git.corp.example/Labs/ariadne', host: 'git.corp.example', owner: 'Labs', repo: 'ariadne' };
    expect(ghWhy(ghe, { code: 4, stderr: 'You are not logged into any GitHub hosts. To log in, run: gh auth login' })).toBe(
      "gh isn't signed in to git.corp.example: sign in on the Setup screen (gh auth login --hostname git.corp.example)",
    );
    expect(ghWhy(GITHUB, { code: 1, stderr: 'GraphQL: Could not resolve to a Repository with the name \'Wardy-uk/ariadne\'.' })).toBe(
      "gh can't see Wardy-uk/ariadne: ask for read access to it",
    );
    expect(ghWhy(GITHUB, { code: 1, stderr: 'release not found' })).toBe('Wardy-uk/ariadne has no release yet');
    const other = ghWhy(GITHUB, { code: 1, stderr: 'something odd\nsecond line' });
    expect(other).toBe("gh couldn't read Wardy-uk/ariadne's releases: something odd");
    expect(other).not.toContain('\n');
  });

  it("puts the banner's note up only from ready on, and offers Restart to install for ready and Try again", () => {
    expect(updateLine({ kind: 'ready', version: '0.2.0' })).toBe('ARIADNE 0.2.0 is ready');
    expect(updateLine({ kind: 'waiting', version: '0.2.0', running: 1 })).toBe('ARIADNE 0.2.0: waiting for 1 running step to finish');
    expect(updateLine({ kind: 'waiting', version: '0.2.0', running: 2 })).toBe('ARIADNE 0.2.0: waiting for 2 running steps to finish');
    expect(updateLine({ kind: 'install-failed', version: '0.2.0', log: 'x' })).toBe("The update to 0.2.0 didn't install");
    expect(updateLine({ kind: 'failed', why: "gh can't see a/b" })).toBe("Couldn't check for updates: gh can't see a/b");
    for (const kind of ['off', 'idle', 'checking'] as const) expect(bannerShowsUpdate({ kind })).toBe(false);
    expect(bannerShowsUpdate({ kind: 'current', newest: '0.1.0', why: '' })).toBe(false);
    expect(bannerShowsUpdate({ kind: 'ready', version: '0.2.0' })).toBe(true);
    expect(bannerShowsUpdate({ kind: 'waiting', version: '0.2.0', running: 1 })).toBe(true);
    expect(canRestartToInstall({ kind: 'ready', version: '0.2.0' })).toBe(true);
    expect(canRestartToInstall({ kind: 'install-failed', version: '0.2.0', log: 'x' })).toBe(true);
    expect(canRestartToInstall({ kind: 'waiting', version: '0.2.0', running: 1 })).toBe(false);
  });
});
