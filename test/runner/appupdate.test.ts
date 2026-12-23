// ARIADNE's own updates (src/runner/appupdate.ts and its use in main.ts): found and downloaded only through the
// engineer's own gh, from the update source setting, checked against the release's manifest before anything is staged,
// at startup and every hour in an installed copy only; and the install helper that runs the installer once the app is gone.

import { spawn, spawnSync } from '../helpers/proc.mjs';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MANIFEST_NAME, type StagedUpdate, installerName, updateLine } from '../../src/core/appupdate.js';
import {
  AppUpdater,
  INSTALL_SCRIPT,
  type InstallHold,
  installHelperArgs,
  installHelperEnv,
  readUpdateSource,
  restartToInstall,
  updatesDir,
  writeUpdateSource,
} from '../../src/runner/appupdate.js';
import { type UpgradeControl, control } from '../../src/control.js';
import type { Exec, ExecResult } from '../../src/runner/exec.js';
import type { Runner } from '../../src/runner/runner.js';
import type { Store } from '../../src/store/store.js';

vi.setConfig({ testTimeout: 30_000 });

let data: string;
beforeEach(() => {
  data = mkdtempSync(join(tmpdir(), 'appupdate-'));
});
afterEach(() => {
  rmSync(data, { recursive: true, force: true });
});

interface Release {
  tag: string;
  draft?: boolean;
  prerelease?: boolean;
  /** The installer's bytes as published. */
  body?: string;
  /** The SHA-512 the manifest claims (default: the body's). */
  claims?: string;
  /** The asset names the release lists (default: the installer and the manifest for the tag's version). */
  assets?: string[];
  /** `release download` exits 1 with this message. */
  downloadFail?: string;
}

/**
 * A fake gh, by repo: `release view --repo <r> --json ...` answers that repo's newest release (or fails like gh), and
 * `release download <tag> --repo <r> --pattern ... --dir <d>` writes the matching assets into <d>. Every call is kept.
 */
function fakeGh(releases: Record<string, Release | { fail: string; code?: number }>) {
  const calls: { file: string; args: string[] }[] = [];
  const exec: Exec = async (file, args): Promise<ExecResult> => {
    calls.push({ file, args });
    if (file !== 'gh') throw new Error(`spawn ${file} ENOENT`);
    const repo = args[args.indexOf('--repo') + 1] ?? '';
    const r = releases[repo];
    if (!r) return { code: 1, stdout: '', stderr: `GraphQL: Could not resolve to a Repository with the name '${repo}'.` };
    if ('fail' in r) return { code: r.code ?? 1, stdout: '', stderr: r.fail };
    const version = r.tag.replace(/^v/, '');
    if (args[0] === 'release' && args[1] === 'view') {
      return {
        code: 0,
        stdout: JSON.stringify({ tagName: r.tag, isDraft: r.draft ?? false, isPrerelease: r.prerelease ?? false, assets: (r.assets ?? [installerName(version), MANIFEST_NAME]).map((name) => ({ name })) }),
        stderr: '',
      };
    }
    if (args[0] === 'release' && args[1] === 'download') {
      if (r.downloadFail !== undefined) return { code: 1, stdout: '', stderr: r.downloadFail };
      const dir = args[args.indexOf('--dir') + 1] ?? '';
      const body = r.body ?? `installer ${version}`;
      const sha512 = r.claims ?? createHash('sha512').update(body).digest('hex');
      writeFileSync(join(dir, installerName(version)), body);
      writeFileSync(join(dir, MANIFEST_NAME), JSON.stringify({ version, file: installerName(version), sha512 }));
      return { code: 0, stdout: '', stderr: '' };
    }
    return { code: 1, stdout: '', stderr: 'unknown command' };
  };
  return { exec, calls };
}

const updater = (exec: Exec, version = '0.1.0') => new AppUpdater({ exec, dataDir: data, version, now: () => '2026-12-13T10:00:00.000Z' });

describe('finding and downloading an update through gh', () => {
  it('asks gh for the newest release of the source, downloads its installer and manifest with gh, and stages it', async () => {
    const gh = fakeGh({ 'Wardy-uk/ariadne': { tag: 'v0.2.0' } });
    const u = updater(gh.exec);
    expect(await u.check()).toEqual({ kind: 'ready', version: '0.2.0' });

    const dir = join(updatesDir(data), '0.2.0');
    expect(gh.calls).toEqual([
      { file: 'gh', args: ['release', 'view', '--repo', 'Wardy-uk/ariadne', '--json', 'tagName,isDraft,isPrerelease,assets'] },
      {
        file: 'gh',
        args: ['release', 'download', 'v0.2.0', '--repo', 'Wardy-uk/ariadne', '--pattern', 'ARIADNE-Setup-0.2.0.exe', '--pattern', 'ARIADNE-release.json', '--dir', dir, '--clobber'],
      },
    ]);
    // gh is the only program run: no other network call, no token read.
    expect(gh.calls.every((c) => c.file === 'gh')).toBe(true);
    expect(gh.calls.some((c) => c.args.includes('auth') || c.args.includes('token'))).toBe(false);
    expect(u.staged()).toMatchObject({ version: '0.2.0', file: join(dir, 'ARIADNE-Setup-0.2.0.exe'), source: 'Wardy-uk/ariadne' });
  });

  it('runs gh with the environment it is given, adding nothing (no GH_TOKEN)', async () => {
    const seen: (NodeJS.ProcessEnv | undefined)[] = [];
    const gh = fakeGh({ 'Wardy-uk/ariadne': { tag: 'v0.1.0' } });
    const env = { PATH: 'x' };
    const u = new AppUpdater({ exec: (f, a, o) => (seen.push(o?.env), gh.exec(f, a, o)), dataDir: data, version: '0.1.0', env });
    await u.check();
    expect(seen).toEqual([env]);
    expect(env).toEqual({ PATH: 'x' });
  });

  it('downloads nothing when the newest release is the same version, an older one, a draft or a prerelease', async () => {
    for (const r of [{ tag: 'v0.1.0' }, { tag: 'v0.0.9' }, { tag: 'v0.2.0', draft: true }, { tag: 'v0.2.0', prerelease: true }]) {
      const gh = fakeGh({ 'Wardy-uk/ariadne': r });
      const state = await updater(gh.exec).check();
      expect(state.kind, JSON.stringify(r)).toBe('current');
      expect(gh.calls.map((c) => c.args[1])).toEqual(['view']);
      expect(existsSync(join(updatesDir(data), 'staged.json'))).toBe(false);
    }
  });

  describe('a failure leaves the running app as it was, and the update card says why', () => {
    const failsWith = async (release: Release, why: RegExp) => {
      const gh = fakeGh({ 'Wardy-uk/ariadne': release });
      const u = updater(gh.exec);
      const state = await u.check();
      expect(state).toEqual({ kind: 'failed', why: expect.stringMatching(why) });
      if (state.kind !== 'failed') throw new Error('expected a failure');
      expect(updateLine(state)).toBe(`Couldn't check for updates: ${state.why}`);
      expect(u.staged()).toBeNull();
      expect(existsSync(join(updatesDir(data), 'staged.json'))).toBe(false);
      expect(u.view()).toMatchObject({ state, current: '0.1.0' });
      return gh;
    };

    it('a newer release with no installer is a failure naming it, not "up to date"; nothing is downloaded', async () => {
      const gh = await failsWith({ tag: 'v0.2.0', assets: [MANIFEST_NAME] }, /^v0\.2\.0 has no ARIADNE-Setup-0\.2\.0\.exe$/);
      expect(gh.calls.map((c) => c.args[1])).toEqual(['view']);
    });

    it('a newer release with no manifest is a failure naming it', async () => {
      const gh = await failsWith({ tag: 'v0.2.0', assets: [installerName('0.2.0')] }, /^v0\.2\.0 has no ARIADNE-release\.json$/);
      expect(gh.calls.map((c) => c.args[1])).toEqual(['view']);
    });

    it("a tag newer than its installer (v0.2.0 carrying only the 0.1.9 installer) is the same failure", async () => {
      const gh = await failsWith({ tag: 'v0.2.0', assets: [installerName('0.1.9'), MANIFEST_NAME] }, /^v0\.2\.0 has no ARIADNE-Setup-0\.2\.0\.exe$/);
      expect(gh.calls.map((c) => c.args[1])).toEqual(['view']);
    });

    it("a failed download says gh's reason on one line and keeps nothing", async () => {
      const gh = await failsWith(
        { tag: 'v0.2.0', downloadFail: 'error connecting to api.github.com\ncheck your internet connection' },
        /^gh couldn't read Wardy-uk\/ariadne's releases: error connecting to api\.github\.com$/,
      );
      expect(gh.calls.map((c) => c.args[1])).toEqual(['view', 'download']);
      expect(existsSync(join(updatesDir(data), '0.2.0', 'ARIADNE-Setup-0.2.0.exe'))).toBe(false);
    });

    it('the same newer-but-uninstallable release after a failed install still shows the failed install', async () => {
      const first = updater(fakeGh({ 'Wardy-uk/ariadne': { tag: 'v0.2.0' } }).exec);
      await first.check();
      const s = first.staged();
      if (!s) throw new Error('expected a staged update');
      first.recordAttempt(s);
      const back = updater(fakeGh({ 'Wardy-uk/ariadne': { tag: 'v0.2.1', assets: [] } }).exec);
      expect(back.atStart().act).toBe('failed');
      expect(await back.check()).toMatchObject({ kind: 'install-failed', version: '0.2.0' });
    });
  });

  it("doesn't stage a download whose checksum doesn't match the manifest, and says so in one line", async () => {
    const gh = fakeGh({ 'Wardy-uk/ariadne': { tag: 'v0.2.0', body: 'tampered', claims: 'f'.repeat(128) } });
    const u = updater(gh.exec);
    const state = await u.check();
    expect(state).toEqual({ kind: 'failed', why: "the download of ARIADNE-Setup-0.2.0.exe doesn't match its checksum, so it wasn't kept" });
    expect(u.staged()).toBeNull();
    expect(existsSync(join(updatesDir(data), '0.2.0', 'ARIADNE-Setup-0.2.0.exe'))).toBe(false);
  });

  it('stages nothing and says why when gh is missing, signed out, or can\'t see the repo', async () => {
    const missing: Exec = async () => {
      throw new Error('spawn gh ENOENT');
    };
    expect(await updater(missing).check()).toEqual({ kind: 'failed', why: "gh isn't installed: install it on the Setup screen" });
    const signedOut = fakeGh({ 'Wardy-uk/ariadne': { fail: 'To get started with GitHub CLI, please run:  gh auth login', code: 4 } });
    expect(await updater(signedOut.exec).check()).toEqual({ kind: 'failed', why: "gh isn't signed in to github.com: sign in on the Setup screen" });
    const unseen = fakeGh({});
    expect(await updater(unseen.exec).check()).toEqual({ kind: 'failed', why: "gh can't see Wardy-uk/ariadne: ask for read access to it" });
    for (const gh of [signedOut, unseen]) expect(gh.calls.map((c) => c.args[1])).toEqual(['view']);
    expect(existsSync(join(updatesDir(data), 'staged.json'))).toBe(false);
  });

  it('runs one check at a time', async () => {
    const gh = fakeGh({ 'Wardy-uk/ariadne': { tag: 'v0.1.0' } });
    const u = updater(gh.exec);
    await Promise.all([u.check(), u.check(), u.check()]);
    expect(gh.calls).toHaveLength(1);
  });
});

describe('the update source setting', () => {
  it('uses the default with no update.json', async () => {
    expect(readUpdateSource(data)).toEqual({ source: expect.objectContaining({ text: 'Wardy-uk/ariadne' }), text: 'Wardy-uk/ariadne', error: null });
  });

  it('moves the next check and download to another repo once it changes, with no restart', async () => {
    const gh = fakeGh({ 'Wardy-uk/ariadne': { tag: 'v0.1.0' }, 'other-org/ariadne': { tag: 'v0.3.0' } });
    const u = updater(gh.exec);
    expect((await u.check()).kind).toBe('current');
    // Edited by hand, as an engineer (or a release's note) would.
    writeFileSync(join(data, 'update.json'), JSON.stringify({ source: 'other-org/ariadne' }));
    expect(await u.check()).toEqual({ kind: 'ready', version: '0.3.0' });
    const repos = gh.calls.map((c) => c.args[c.args.indexOf('--repo') + 1]);
    expect(repos).toEqual(['Wardy-uk/ariadne', 'other-org/ariadne', 'other-org/ariadne']);
    expect(u.staged()?.source).toBe('other-org/ariadne');
  });

  it('passes HOST/OWNER/REPO to gh as written, and sets it through setSource (ctl upgrade source)', async () => {
    const gh = fakeGh({ 'github.nurtur.example/Labs/ariadne': { tag: 'v0.1.0' } });
    const u = updater(gh.exec);
    expect(u.setSource('github.nurtur.example/Labs/ariadne')).toBeNull();
    expect(JSON.parse(readFileSync(join(data, 'update.json'), 'utf8'))).toEqual({ source: 'github.nurtur.example/Labs/ariadne' });
    await u.check();
    expect(gh.calls[0]?.args).toContain('github.nurtur.example/Labs/ariadne');
    expect(u.view()).toMatchObject({ source: 'github.nurtur.example/Labs/ariadne', sourceError: null, current: '0.1.0' });
  });

  it("refuses a source that isn't one, and checks nothing while update.json holds one", async () => {
    const gh = fakeGh({});
    const u = updater(gh.exec);
    expect(u.setSource('not a repo')).toMatch(/isn't an update source/);
    expect(writeUpdateSource(data, '--repo=x/y')).toMatch(/isn't an update source/);
    writeFileSync(join(data, 'update.json'), JSON.stringify({ source: 'https://github.com/a/b' }));
    expect(await u.check()).toEqual({ kind: 'failed', why: expect.stringMatching(/isn't an update source/) });
    expect(gh.calls).toEqual([]);
  });

  it('ctl upgrade shows the source and state, sets the source and checks; a checkout says it updates with npm run update', async () => {
    const gh = fakeGh({ 'Wardy-uk/ariadne': { tag: 'v0.1.0' }, 'other-org/ariadne': { tag: 'v0.3.0' } });
    const u = updater(gh.exec);
    const upgrade: UpgradeControl = { view: () => u.view(), check: () => u.check(), setSource: (t) => u.setSource(t), restart: () => 'nothing to install yet' };
    const run = control({} as Runner, {} as Store, () => {}, undefined, undefined, undefined, undefined, upgrade);
    expect(await run('upgrade')).toMatch(/^version 0\.1\.0\nsource  Wardy-uk\/ariadne\nstate   .*\nchecked not yet$/);
    expect(await run('upgrade source not a repo')).toMatch(/isn't an update source/);
    expect(await run('upgrade source other-org/ariadne')).toContain('source  other-org/ariadne');
    expect(await run('upgrade check')).toMatch(/state   .*0\.3\.0/);
    expect(gh.calls[0]?.args).toContain('other-org/ariadne');
    expect(await run('upgrade restart')).toBe('nothing to install yet');
    expect(await run('upgrade now')).toMatch(/^usage: upgrade/);
    const checkout = control({} as Runner, {} as Store, () => {});
    expect(await checkout('upgrade')).toMatch(/npm run update/);
  });
});

describe('when checks run', () => {
  it('checks at start, then again after an hour', async () => {
    vi.useFakeTimers();
    try {
      const gh = fakeGh({ 'Wardy-uk/ariadne': { tag: 'v0.1.0' } });
      const u = updater(gh.exec);
      u.start();
      await vi.advanceTimersByTimeAsync(0);
      expect(gh.calls).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(59 * 60 * 1000);
      expect(gh.calls).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(60 * 1000);
      expect(gh.calls).toHaveLength(2);
      u.stop();
      await vi.advanceTimersByTimeAsync(48 * 60 * 60 * 1000);
      expect(gh.calls).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('only in an installed copy: main.ts makes the updater only when app.isPackaged, and a checkout shows off', () => {
    const main = readFileSync('src/app/main.ts', 'utf8');
    expect(main).toContain('const installed = app.isPackaged;');
    expect(main).toMatch(/const updater: AppUpdater \| null = installed \? new AppUpdater\(/);
    expect(main).toContain("return { state: { kind: 'off' }");
    expect(main).toContain('updater?.start();');
  });
});

describe('installing on the next restart, never mid-job', () => {
  const stageNewer = async (): Promise<AppUpdater> => {
    const gh = fakeGh({ 'Wardy-uk/ariadne': { tag: 'v0.2.0' } });
    const u = updater(gh.exec);
    await u.check();
    return u;
  };

  it('installs a staged newer version at the next start; a start back on the old version after that says it failed, once', async () => {
    const before = await stageNewer();
    expect(before.view().state).toEqual({ kind: 'ready', version: '0.2.0' });
    const next = updater(fakeGh({}).exec);
    const decided = next.atStart();
    expect(decided).toMatchObject({ act: 'install', staged: { version: '0.2.0' } });
    if (decided.act !== 'install') throw new Error('expected an install');
    next.recordAttempt(decided.staged);

    // The installer failed: the app came back on 0.1.0. It says so and doesn't install again by itself.
    const back = updater(fakeGh({}).exec);
    expect(back.atStart()).toMatchObject({ act: 'failed', attempt: { version: '0.2.0' } });
    expect(back.view().state).toMatchObject({ kind: 'install-failed', version: '0.2.0' });
    expect(updater(fakeGh({}).exec).atStart().act).toBe('failed');
    // Try again forgets the attempt: the staged update may install.
    back.forgetAttempt();
    expect(back.view().state).toEqual({ kind: 'ready', version: '0.2.0' });
    expect(updater(fakeGh({}).exec).atStart().act).toBe('install');
  });

  it("a leftover that can't be deleted at start (EPERM while a scanner holds the installer) doesn't stop ARIADNE starting", async () => {
    await stageNewer();
    const same = new AppUpdater({
      exec: fakeGh({}).exec,
      dataDir: data,
      version: '0.2.0',
      removeFiles: () => {
        throw Object.assign(new Error("EPERM, Permission denied: 'ARIADNE-Setup-0.2.0.exe'"), { code: 'EPERM' });
      },
    });
    expect(same.atStart().act).toBe('clean');
    expect(same.view().state).toEqual({ kind: 'idle' });
  });

  it('after a failed install, still finds a newer release (a fix for the broken one) at the next check', async () => {
    const first = updater(fakeGh({ 'Wardy-uk/ariadne': { tag: 'v0.2.0' } }).exec);
    await first.check();
    const s = first.staged();
    if (!s) throw new Error('expected a staged update');
    first.recordAttempt(s);
    // The 0.2.0 install failed: the app is back on 0.1.0, and 0.2.1 has since been released to fix it.
    const gh = fakeGh({ 'Wardy-uk/ariadne': { tag: 'v0.2.1' } });
    const back = updater(gh.exec);
    expect(back.atStart().act).toBe('failed');
    const state = await back.check();
    expect(gh.calls.map((c) => c.args[1])).toEqual(['view', 'download']);
    expect(state).toEqual({ kind: 'ready', version: '0.2.1' });
    // And the next start installs 0.2.1: the failed 0.2.0 attempt doesn't hold back a newer staged version.
    expect(updater(fakeGh({}).exec).atStart()).toMatchObject({ act: 'install', staged: { version: '0.2.1' } });
  });

  it('after a failed install, a check that finds nothing newer than the broken version keeps saying it failed, and fetches nothing', async () => {
    const first = await stageNewer();
    const s = first.staged();
    if (!s) throw new Error('expected a staged update');
    first.recordAttempt(s);
    for (const gh of [fakeGh({ 'Wardy-uk/ariadne': { tag: 'v0.2.0' } }), fakeGh({ 'Wardy-uk/ariadne': { tag: 'v0.1.0' } }), fakeGh({})]) {
      const back = updater(gh.exec);
      expect(back.atStart().act).toBe('failed');
      expect(await back.check()).toMatchObject({ kind: 'install-failed', version: '0.2.0' });
      expect(gh.calls.map((c) => c.args[1])).toEqual(['view']);
      expect(back.view().checkedAt).not.toBeNull();
    }
    // Still never retried by itself (done-when 19).
    expect(updater(fakeGh({}).exec).atStart().act).toBe('failed');
  });

  it('tidies the update away once the new version is running', async () => {
    const u = await stageNewer();
    const s = u.staged();
    if (!s) throw new Error('expected a staged update');
    u.recordAttempt(s);
    const after = updater(fakeGh({}).exec, '0.2.0');
    expect(after.atStart()).toEqual({ act: 'clean' });
    expect(existsSync(join(updatesDir(data), 'staged.json'))).toBe(false);
    expect(existsSync(join(updatesDir(data), 'attempt.json'))).toBe(false);
    expect(existsSync(updatesDir(data)) ? readdirSync(updatesDir(data)) : []).toEqual([]);
  });

  it('main.ts decides before the runner starts, and quits for the installer without starting it', () => {
    const main = readFileSync('src/app/main.ts', 'utf8');
    const start = main.indexOf('async function startUp(): Promise<void> {');
    const decide = main.indexOf('updater.atStart()', start);
    const install = main.indexOf('await startInstaller(decided.staged)', start);
    const runnerStart = main.indexOf('await runner.start();', start);
    expect(start).toBeGreaterThan(0);
    expect(decide).toBeGreaterThan(start);
    expect(install).toBeGreaterThan(decide);
    expect(runnerStart).toBeGreaterThan(install);
    expect(main.slice(install, runnerStart)).toMatch(/quit\(\);\s*return;/);
  });

  it("Restart to install waits for running steps through the runner's hold, then starts the installer: one function, main.ts only calls it", () => {
    const lib = readFileSync('src/runner/appupdate.ts', 'utf8');
    const body = lib.slice(lib.indexOf('export function restartToInstall('), lib.indexOf('export const INSTALL_SCRIPT'));
    expect(body).toMatch(/hold\s*\.restartWhenIdle\('update'/);
    expect(body.indexOf('restartWhenIdle')).toBeLessThan(body.indexOf('d.startInstaller(staged)'));
    expect(body.indexOf('d.startInstaller(staged)')).toBeLessThan(body.indexOf('d.quit()'));
    const main = readFileSync('src/app/main.ts', 'utf8');
    const wrapper = main.slice(main.indexOf('function restartToInstall()'), main.indexOf('function restartToInstall()') + 700);
    expect(wrapper).toContain('restartToInstallWith({');
    expect(wrapper).toContain('hold: runner,');
    // Both the window's Restart to install and `ctl upgrade restart` go through that wrapper; neither starts the installer.
    expect(main).toContain('restart: () => restartToInstall()');
    expect(main).toContain('ipcMain.handle(CHANNELS.updateRestart, (): string | null => restartToInstall());');
    expect(main).not.toMatch(/restartWhenIdle\('update'/);
  });

  it('quitting (the tray, ctl quit) never starts the installer', () => {
    const main = readFileSync('src/app/main.ts', 'utf8');
    const quit = main.slice(main.indexOf('function quit(): void {'), main.indexOf('function restartFrom('));
    expect(quit).not.toMatch(/startInstaller|restartToInstall|powershell/i);
    expect(main).toContain('quit: () => quit()');
    // The only callers of startInstaller: startup (before the runner) and Restart to install (after the wait).
    expect(main.match(/startInstaller\(/g)).toHaveLength(3);
  });
});

describe('Restart to install, never mid-step', () => {
  /** A hold like the runner's: waits until the test says no step runs, and reports how many do meanwhile. */
  function fakeHold() {
    const log: string[] = [];
    let report: (running: number) => void = () => {};
    let done: () => void = () => {};
    const hold: InstallHold = {
      restartWhenIdle: (holder, waiting) => {
        log.push(`hold ${holder}`);
        report = waiting;
        return new Promise<void>((resolve) => (done = resolve));
      },
      releaseHold: (holder) => void log.push(`release ${holder}`),
    };
    return { hold, log, steps: (n: number) => report(n), idle: () => done() };
  }
  const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

  async function setup(opts: { starts?: string | null; quitting?: boolean; stage?: boolean } = {}) {
    const u = updater(fakeGh({ 'Wardy-uk/ariadne': { tag: 'v0.2.0' } }).exec);
    if (opts.stage !== false) await u.check();
    const h = fakeHold();
    const calls: string[] = [];
    const notified: string[] = [];
    const state = { restarting: false };
    const deps = {
      updater: u,
      hold: h.hold,
      startInstaller: async (s: StagedUpdate) => (calls.push(`install ${s.version}`), opts.starts ?? null),
      quit: () => void calls.push('quit'),
      isQuitting: () => opts.quitting === true,
      notify: (why: string) => void notified.push(why),
      state,
    };
    return { u, h, calls, notified, state, press: () => restartToInstall(deps), deps };
  }

  it('starts no installer while steps run, says how many, and installs then quits only once none does', async () => {
    const t = await setup();
    expect(t.press()).toBeNull();
    t.h.steps(2);
    await settle();
    expect(t.u.view().state).toEqual({ kind: 'waiting', version: '0.2.0', running: 2 });
    expect(updateLine(t.u.view().state)).toBe('ARIADNE 0.2.0: waiting for 2 running steps to finish');
    expect(t.calls).toEqual([]);
    t.h.steps(1);
    await settle();
    expect(t.u.view().state).toEqual({ kind: 'waiting', version: '0.2.0', running: 1 });
    expect(t.calls).toEqual([]);

    t.h.idle();
    await settle();
    expect(t.calls).toEqual(['install 0.2.0', 'quit']);
    expect(t.h.log).toEqual(['hold update']);
    expect(t.notified).toEqual([]);
    expect(t.u.attempt()).toBeNull();
  });

  it('a second press while it waits does nothing: one hold, one install', async () => {
    const t = await setup();
    expect(t.press()).toBeNull();
    expect(t.press()).toBeNull();
    t.h.idle();
    await settle();
    expect(t.h.log).toEqual(['hold update']);
    expect(t.calls).toEqual(['install 0.2.0', 'quit']);
  });

  it('when the installer cannot start: no quit, the hold is released, the state is ready again, and the why is notified', async () => {
    const t = await setup({ starts: 'spawn powershell.exe ENOENT' });
    t.press();
    t.h.idle();
    await settle();
    expect(t.calls).toEqual(['install 0.2.0']);
    expect(t.h.log).toEqual(['hold update', 'release update']);
    expect(t.u.view().state).toEqual({ kind: 'ready', version: '0.2.0' });
    expect(t.notified).toEqual(['spawn powershell.exe ENOENT']);
    expect(t.state.restarting).toBe(false);
    // And it can be pressed again.
    expect(t.press()).toBeNull();
    expect(t.state.restarting).toBe(true);
  });

  it('a hold that fails is given up the same way', async () => {
    const t = await setup();
    t.deps.hold.restartWhenIdle = () => Promise.reject(new Error('the app is stopping'));
    t.press();
    await settle();
    expect(t.calls).toEqual([]);
    expect(t.notified).toEqual(['the app is stopping']);
    expect(t.u.view().state).toEqual({ kind: 'ready', version: '0.2.0' });
  });

  it("with no staged update it says so and touches nothing; with no updater it says it is an installed copy's", async () => {
    const none = await setup({ stage: false });
    expect(none.press()).toBe('No update is ready: Check now looks for one.');
    expect(none.h.log).toEqual([]);
    expect(none.state.restarting).toBe(false);
    expect(none.u.view().state).toEqual({ kind: 'idle' });
    const checkout = await setup();
    expect(restartToInstall({ ...checkout.deps, updater: null })).toBe('ARIADNE updates itself only as an installed copy.');
    expect(checkout.h.log).toEqual([]);
    expect(checkout.calls).toEqual([]);
  });

  it('if the app is already quitting when the install fails to start, nothing is released or notified', async () => {
    const t = await setup({ starts: 'no', quitting: true });
    t.press();
    t.h.idle();
    await settle();
    expect(t.calls).toEqual(['install 0.2.0']);
    expect(t.h.log).toEqual(['hold update']);
    expect(t.notified).toEqual([]);
  });

  it('Try again after a failed install forgets the attempt first, so the staged update installs', async () => {
    const t = await setup();
    const staged = t.u.staged();
    if (!staged) throw new Error('expected a staged update');
    t.u.recordAttempt(staged);
    const back = updater(fakeGh({}).exec);
    expect(back.atStart().act).toBe('failed');
    const again = { ...t.deps, updater: back };
    expect(restartToInstall(again)).toBeNull();
    expect(back.attempt()).toBeNull();
    t.h.idle();
    await settle();
    expect(t.calls).toEqual(['install 0.2.0', 'quit']);
  });
});

describe('no token anywhere', () => {
  it('no source or script reads gh auth token or sets GH_TOKEN, and only the release workflow names a token', () => {
    const files = (dir: string): string[] =>
      readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(join(dir, e.name)) : /\.(ts|tsx|mjs|cjs|js|nsh)$/.test(e.name) ? [join(dir, e.name)] : []));
    for (const file of [...files('src'), ...files('scripts'), ...files('hook'), ...files('build'), 'electron-builder.cjs']) {
      const text = readFileSync(file, 'utf8');
      expect(text, file).not.toMatch(/auth['",\s]+token|auth token/);
      expect(text, file).not.toMatch(/GH_TOKEN|GITHUB_TOKEN/);
    }
  });
});

describe('the install helper', () => {
  it('is a hidden PowerShell with its script encoded, everything it is given in its environment', () => {
    const args = installHelperArgs();
    expect(args.slice(0, 7)).toEqual(['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-EncodedCommand']);
    expect(Buffer.from(args[7] ?? '', 'base64').toString('utf16le')).toBe(INSTALL_SCRIPT);
    expect(INSTALL_SCRIPT).toContain('"/S","--updated","--force-run"');
    expect(INSTALL_SCRIPT).not.toMatch(/C:\\|Users/);
    expect(installHelperEnv({ A: '1' }, { pid: 7, installer: 'i.exe', log: 'u.log', appExe: 'a.exe' })).toEqual({
      A: '1',
      ARIADNE_OLD_PID: '7',
      ARIADNE_INSTALLER: 'i.exe',
      ARIADNE_UPDATE_LOG: 'u.log',
      ARIADNE_APP_EXE: 'a.exe',
    });
  });

  it.runIf(process.platform === 'win32')('waits for the old app to exit, then runs the installer silently as an update and logs its exit code', async () => {
    const scratch = join(data, 'helper');
    mkdirSync(scratch);
    // The "installer": records its arguments and when it ran. The "old app": a node that exits after 1.5 s.
    const installer = join(scratch, 'fake-installer.cmd');
    writeFileSync(installer, '@echo off\r\necho %* > "%~dp0args.txt"\r\nexit /b 0\r\n');
    const old = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 1500)'], { stdio: 'ignore' });
    let oldExitedAt = 0;
    old.on('exit', () => (oldExitedAt = Date.now()));
    const log = join(scratch, 'update.log');
    const helper = spawn('powershell.exe', installHelperArgs(), {
      env: installHelperEnv(process.env, { pid: old.pid ?? 0, installer, log, appExe: process.execPath }),
      stdio: 'ignore',
    });
    const code = await new Promise<number | null>((done) => helper.on('exit', done));
    expect(code).toBe(0);
    expect(oldExitedAt).toBeGreaterThan(0);
    const args = readFileSync(join(scratch, 'args.txt'), 'utf8').trim();
    expect(args).toBe('/S --updated --force-run');
    const text = readFileSync(log, 'utf8');
    expect(text).toMatch(/installing .*fake-installer\.cmd/);
    expect(text).toMatch(/the installer ended with exit code 0/);
    // The installer ran only after the old app had gone.
    const installingAt = Date.parse(/^(\S+)\s+installing/m.exec(text)?.[1] ?? '');
    expect(installingAt).toBeGreaterThanOrEqual(oldExitedAt - 50);
  });

  it.runIf(process.platform === 'win32')('starts the old app again when the installer fails', async () => {
    const scratch = join(data, 'helper-fails');
    mkdirSync(scratch);
    const installer = join(scratch, 'failing-installer.cmd');
    writeFileSync(installer, '@echo off\r\nexit /b 2\r\n');
    // The "old app" started again: records that it ran.
    const app = join(scratch, 'app.cmd');
    writeFileSync(app, '@echo off\r\necho started > "%~dp0started.txt"\r\n');
    const log = join(scratch, 'update.log');
    const r = spawnSync('powershell.exe', installHelperArgs(), {
      env: installHelperEnv(process.env, { pid: 999_999, installer, log, appExe: app }),
      encoding: 'utf8',
      timeout: 25_000,
    });
    expect(r.status).toBe(2);
    expect(readFileSync(log, 'utf8')).toMatch(/exit code 2[\s\S]*starting the old ARIADNE again/);
    const end = Date.now() + 10_000;
    while (!existsSync(join(scratch, 'started.txt')) && Date.now() < end) await new Promise((res) => setTimeout(res, 100));
    expect(existsSync(join(scratch, 'started.txt'))).toBe(true);
  });
});
