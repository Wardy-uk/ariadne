// The update check CI runs after a release (scripts/update-e2e-lib.mjs), here on a fake installer, fake gh and a fake file
// system: it passes when the previous release installs, finds the new one, and ends on it; it fails with the step said
// when any of that doesn't hold; and with no previous release it says so and passes. And the update CLI it runs
// (src/app/update-cli.ts), built as build-app.mjs builds it and run against a fake gh on PATH.

import { spawnSync } from '../helpers/proc.mjs';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { build } from 'esbuild';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { type UpdateE2eTools, runUpdateE2e } from '../../scripts/update-e2e-lib.mjs';

vi.setConfig({ testTimeout: 60_000 });

type Fault = 'wrong-previous-version' | 'check-finds-nothing' | 'check-finds-other-version' | 'never-updates' | 'installer-exit-2' | 'cli-fails';

interface Release {
  tagName: string;
  draft?: boolean;
  prerelease?: boolean;
}

const LOCAL = 'C:/Users/ci/AppData/Local';
const ROAMING = 'C:/Users/ci/AppData/Roaming';
const TMP = 'C:/ci-tmp/ariadne-update-1';
const DIR = `${TMP}/ARIADNE`;
const DATA = `${LOCAL}/work-loop`;
const UNINSTALLER = `${DIR}/Uninstall ARIADNE.exe`;

/** A fake Windows with gh, an NSIS-like installer, and an app whose update check and install helper behave (or don't). */
function world(releases: Release[], opts: { fault?: Fault; ci?: boolean; existing?: boolean; tmp?: string; installedHasCli?: boolean; fallbackCli?: string | null } = {}) {
  const files = new Map<string, string>();
  /** Every file the check wrote itself, kept even once the uninstall has deleted it. */
  const wrote = new Map<string, string>();
  const said: string[] = [];
  const ran: { file: string; args: string[]; env?: Record<string, string> }[] = [];
  let sleeps = 0;
  let installDueAt: number | null = null;
  const to = '0.2.0';
  if (opts.existing) files.set(`${DATA}/jobs.sqlite`, 'real');
  const under = (dir: string) => (p: string) => p === dir || p.startsWith(`${dir}/`);
  const installTo = (version: string) => {
    files.set(`${DIR}/resources/app/package.json`, JSON.stringify({ version }));
    mkdirTo(`${DATA}/logs`);
    files.set(`${DATA}/logs/update.log`, `the installer ended with exit code ${opts.fault === 'installer-exit-2' ? 2 : 0}\n`);
  };
  const mkdirTo = (p: string) => void files.set(`${p}/.keep`, '');

  const tools: UpdateE2eTools = {
    async run(file, args, env) {
      ran.push({ file, args, ...(env ? { env } : {}) });
      if (file === 'gh' && args[0] === 'release' && args[1] === 'list') {
        const filtered = releases.filter((r) => !(args.includes('--exclude-drafts') && r.draft) && !(args.includes('--exclude-pre-releases') && r.prerelease));
        return { code: 0, stdout: JSON.stringify(filtered.map((r) => ({ tagName: r.tagName }))) };
      }
      if (file === 'gh' && args[0] === 'release' && args[1] === 'download') {
        const pattern = args[args.indexOf('--pattern') + 1] ?? '';
        files.set(`${args[args.indexOf('--dir') + 1]}/${pattern}`, 'installer');
        return { code: 0, stdout: '' };
      }
      if (file.endsWith('ARIADNE-Setup-0.1.0.exe')) {
        installTo(opts.fault === 'wrong-previous-version' ? '0.0.9' : '0.1.0');
        files.delete(`${DATA}/logs/update.log`);
        files.delete(`${DATA}/logs/.keep`);
        files.set(`${DIR}/ARIADNE.exe`, 'x');
        files.set(UNINSTALLER, 'x');
        if (opts.installedHasCli !== false) files.set(`${DIR}/resources/app/dist/app/update-cli.mjs`, 'cli');
        return { code: 0, stdout: '' };
      }
      if (file === UNINSTALLER) {
        for (const p of [...files.keys()]) if (under(DIR)(p) || (args.includes('--delete-ariadne-data') && under(DATA)(p))) files.delete(p);
        return { code: 0, stdout: '' };
      }
      if (file === `${DIR}/ARIADNE.exe`) {
        const install = args.includes('--install');
        const state =
          opts.fault === 'check-finds-nothing'
            ? { kind: 'current', newest: '0.1.0', why: '0.1.0 is the newest' }
            : { kind: 'ready', version: opts.fault === 'check-finds-other-version' ? '0.1.5' : to };
        if (opts.fault === 'cli-fails') return { code: 1, stdout: 'not json\n' };
        if (install && state.kind === 'ready') installDueAt = sleeps + 2;
        return { code: 0, stdout: `noise\n${JSON.stringify({ version: '0.1.0', state, staged: null, decided: { act: state.kind === 'ready' ? 'install' : 'none' } })}\n` };
      }
      return { code: 0, stdout: '' };
    },
    exists: (p) => files.has(p) || [...files.keys()].some((f) => f.startsWith(`${p}/`)),
    mkdir: mkdirTo,
    write: (p, text) => (files.set(p, text), void wrote.set(p, text)),
    read: (p) => files.get(p) ?? '',
    copy: (from, toPath) => void files.set(toPath, files.get(from) ?? 'built-cli'),
    async sleep() {
      sleeps++;
      if (installDueAt !== null && sleeps >= installDueAt && opts.fault !== 'never-updates') {
        installDueAt = null;
        installTo(to);
      }
    },
    say: (line) => void said.push(line),
    join: (...parts) => parts.join('/'),
    ci: opts.ci ?? true,
    tmp: opts.tmp ?? TMP,
    localAppData: LOCAL,
    appData: ROAMING,
    fallbackCli: opts.fallbackCli ?? null,
  };
  return { tools, said, ran, files, wrote, sleeps: () => sleeps };
}

const NEW = 'owner/ariadne';
const BOTH: Release[] = [{ tagName: 'v0.2.0' }, { tagName: 'v0.1.0' }];
const failures = (said: string[]) => said.filter((l) => l.startsWith('FAIL'));

describe('after a release, the previous one updates itself to it', () => {
  it('installs the previous release, points it at this repo, runs the update check, installs, ends on the new version, and cleans up', async () => {
    const w = world(BOTH);
    expect(await runUpdateE2e('v0.2.0', NEW, w.tools)).toBe(0);
    expect(failures(w.said)).toEqual([]);
    expect(w.said.at(-1)).toBe('the update from v0.1.0 to v0.2.0 passed');

    const gh = w.ran.filter((r) => r.file === 'gh');
    expect(gh[0]?.args).toEqual(['release', 'list', '--repo', NEW, '--exclude-drafts', '--exclude-pre-releases', '--json', 'tagName', '--limit', '20']);
    expect(gh[1]?.args).toEqual(['release', 'download', 'v0.1.0', '--repo', NEW, '--pattern', 'ARIADNE-Setup-0.1.0.exe', '--dir', `${TMP}/previous`, '--clobber']);
    // The previous release's installer, silently, into a folder with no space in it, /D= last.
    expect(w.ran.find((r) => r.file.endsWith('ARIADNE-Setup-0.1.0.exe'))?.args).toEqual(['/S', `/D=${DIR}`]);
    expect(JSON.parse(w.wrote.get(`${DATA}/update.json`) ?? '')).toEqual({ source: NEW });
    // The update check, then the install, each run as the installed exe as node on the install's own script and the app's data.
    const cli = `${DIR}/resources/app/dist/app/update-cli.mjs`;
    const runs = w.ran.filter((r) => r.file === `${DIR}/ARIADNE.exe`);
    expect(runs.map((r) => r.args)).toEqual([[cli, DATA], [cli, DATA, '--install']]);
    expect(runs.every((r) => r.env?.['ELECTRON_RUN_AS_NODE'] === '1')).toBe(true);
    // (The installed version read 0.2.0 before the uninstall took the install away.)
    expect(w.said).toContain('ok    the installed version is 0.2.0 after the update (it reads 0.2.0)');
    // Any ARIADNE.exe the installer started is ended, then it is uninstalled with its data.
    const end = w.ran.findIndex((r) => r.file === 'taskkill');
    expect(w.ran[end]?.args).toEqual(['/F', '/IM', 'ARIADNE.exe']);
    expect(w.ran.slice(end + 1).map((r) => r.args)).toEqual([['/S', '--delete-ariadne-data', `_?=${DIR}`]]);
    expect(w.files.has(`${DATA}/update.json`)).toBe(false);
  });

  it('uses a built update-cli.mjs when the previous release predates it, and says so', async () => {
    const w = world(BOTH, { installedHasCli: false, fallbackCli: 'C:/repo/dist/app/update-cli.mjs' });
    expect(await runUpdateE2e('v0.2.0', NEW, w.tools)).toBe(0);
    expect(w.said.some((l) => /v0\.1\.0 has no update-cli\.mjs: using the one built from v0\.2\.0/.test(l))).toBe(true);
    const fails = world(BOTH, { installedHasCli: false });
    expect(await runUpdateE2e('v0.2.0', NEW, fails.tools)).toBe(1);
    expect(failures(fails.said).join('\n')).toMatch(/predates update-cli\.mjs/);
    expect(fails.ran.at(-1)?.args).toEqual(['/S', '--delete-ariadne-data', `_?=${DIR}`]);
  });

  it.each<[Fault, RegExp]>([
    ['wrong-previous-version', /the installed version is 0\.1\.0 \(it reads 0\.0\.9\)/],
    ['check-finds-nothing', /the update check found 0\.2\.0/],
    ['check-finds-other-version', /the update check found 0\.2\.0/],
    ['cli-fails', /the update check found 0\.2\.0/],
    ['never-updates', /the installed version is 0\.2\.0 after the update \(it reads 0\.1\.0\)/],
    ['installer-exit-2', /the install helper logged the installer's exit code \(2\)/],
  ])('returns 1 and says which step when %s', async (fault, line) => {
    const w = world(BOTH, { fault });
    expect(await runUpdateE2e('v0.2.0', NEW, w.tools)).toBe(1);
    expect(failures(w.said).join('\n')).toMatch(line);
    // However it failed, the machine is left clean: the app ended and uninstalled, the data deleted.
    expect(w.ran.some((r) => r.file === 'taskkill')).toBe(true);
    expect(w.ran.at(-1)?.args).toEqual(['/S', '--delete-ariadne-data', `_?=${DIR}`]);
    expect(w.files.has(`${DATA}/update.json`)).toBe(false);
  });

  it('waits up to three minutes for the install, polling, and stops there', async () => {
    const w = world(BOTH, { fault: 'never-updates' });
    await runUpdateE2e('v0.2.0', NEW, w.tools);
    expect(w.sleeps()).toBeGreaterThanOrEqual(36);
    expect(w.sleeps()).toBeLessThan(60);
  });
});

describe('with no previous release', () => {
  it.each<[string, Release[]]>([
    ['the only release is this one', [{ tagName: 'v0.2.0' }]],
    ['there are no releases', []],
    ['the others are a draft and a prerelease', [{ tagName: 'v0.2.0' }, { tagName: 'v0.1.9', draft: true }, { tagName: 'v0.1.10', prerelease: true }]],
  ])('says so, installs and runs nothing else, and passes when %s', async (_name, releases) => {
    const w = world(releases);
    expect(await runUpdateE2e('v0.2.0', NEW, w.tools)).toBe(0);
    expect(w.said).toContain('no previous release: nothing to update from');
    expect(w.ran.map((r) => `${r.file} ${r.args[0]} ${r.args[1]}`)).toEqual(['gh release list']);
    // Drafts and prereleases are left out by asking gh to (the fake honours the flags, so this is what keeps them out).
    expect(w.ran[0]?.args).toEqual(expect.arrayContaining(['--exclude-drafts', '--exclude-pre-releases']));
    expect([...w.files.keys()]).toEqual([]);
  });

  it('never picks the tag just published, or a tag that is not a version, as the previous release', async () => {
    const w = world([{ tagName: 'v0.2.0' }, { tagName: 'nightly' }, { tagName: 'v0.1.0' }]);
    expect(await runUpdateE2e('v0.2.0', NEW, w.tools)).toBe(0);
    expect(w.ran.find((r) => r.args[1] === 'download')?.args[2]).toBe('v0.1.0');
  });
});

describe('it refuses an unsafe machine', () => {
  it('outside CI: runs nothing', async () => {
    const w = world(BOTH, { ci: false });
    expect(await runUpdateE2e('v0.2.0', NEW, w.tools)).toBe(1);
    expect(w.ran).toEqual([]);
    expect(w.said[0]).toMatch(/only in CI/);
  });

  it("with ARIADNE data already there: touches nothing, an engineer's data included", async () => {
    const w = world(BOTH, { existing: true });
    expect(await runUpdateE2e('v0.2.0', NEW, w.tools)).toBe(1);
    expect(w.ran).toEqual([]);
    expect(w.files.get(`${DATA}/jobs.sqlite`)).toBe('real');
    expect(w.said[0]).toMatch(/never touches an engineer's data/);
  });

  it('with a space in the scratch folder, or a tag or repo that is not one', async () => {
    for (const [tag, repo, tmp] of [['v0.2.0', NEW, 'C:/Users/a b/tmp'], ['latest', NEW, TMP], ['v0.2.0', '--repo=x', TMP], ['v0.2.0', 'a/b/c', TMP]] as const) {
      const w = world(BOTH, { tmp });
      expect(await runUpdateE2e(tag, repo, w.tools), `${tag} ${repo} ${tmp}`).toBe(1);
      expect(w.ran).toEqual([]);
    }
  });
});

describe('the previous release is older than the tag just published', () => {
  it('never picks a release newer than this tag (a patch released after a later version)', async () => {
    const w = world([{ tagName: 'v0.1.1' }, { tagName: 'v0.2.0' }, { tagName: 'v0.1.0' }]);
    await runUpdateE2e('v0.1.1', NEW, w.tools);
    expect(w.ran.find((r) => r.args[1] === 'download')?.args[2]).toBe('v0.1.0');
  });

  it('says there is no previous release when every other release is newer', async () => {
    const w = world([{ tagName: 'v0.1.0' }, { tagName: 'v0.2.0' }]);
    expect(await runUpdateE2e('v0.1.0', NEW, w.tools)).toBe(0);
    expect(w.said.join('\n')).toContain('no previous release: nothing to update from');
    expect(w.ran.find((r) => r.args[1] === 'download')).toBeUndefined();
  });
});

describe('the workflow and scripts name no token', () => {
  it("neither script reads one, and the real script only passes the workflow's environment on", () => {
    for (const file of ['scripts/update-e2e-lib.mjs', 'scripts/update-e2e.mjs', 'src/app/update-cli.ts']) {
      expect(readFileSync(file, 'utf8'), file).not.toMatch(/GH_TOKEN|GITHUB_TOKEN|auth['",\s]+token|auth token/);
    }
    expect(readFileSync('scripts/update-e2e.mjs', 'utf8')).toContain('env: { ...process.env, ...(env ?? {}) }');
  });
});

describe('the update CLI (dist/app/update-cli.mjs)', () => {
  let root: string;
  let cli: string;
  let bin: string;
  let config: string;
  let imports: string[] = [];
  const installDir = () => join(root, 'install');

  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), 'update-cli-'));
    // Built as scripts/build-app.mjs builds it, into a fake install: <install>/resources/app/dist/app/update-cli.mjs.
    cli = join(installDir(), 'resources', 'app', 'dist', 'app', 'update-cli.mjs');
    const result = await build({ bundle: true, sourcemap: false, logLevel: 'silent', metafile: true, entryPoints: ['src/app/update-cli.ts'], outfile: cli, platform: 'node', format: 'esm', target: 'node24' });
    imports = Object.values(result.metafile.outputs).flatMap((o) => o.imports.map((i) => i.path));
    writeFileSync(join(installDir(), 'resources', 'app', 'package.json'), JSON.stringify({ version: '0.1.0' }));
    // A fake gh: a copy of node named gh, with a preload (through NODE_OPTIONS) that answers gh's release commands and
    // exits. It only acts when the program running is named gh, so the CLI's own node is untouched.
    bin = join(root, 'bin');
    mkdirSync(bin);
    copyFileSync(process.execPath, join(bin, process.platform === 'win32' ? 'gh.exe' : 'gh'));
    writeFileSync(join(bin, 'fake-gh.cjs'), FAKE_GH);
    config = join(root, 'gh.json');
  });
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  /** Runs the CLI against the fake gh, for a newest release as given. */
  function runCli(release: { tag: string; assets?: string[] } | null, extra: string[] = [], data = join(root, `data-${Math.random().toString(36).slice(2)}`)) {
    writeFileSync(config, JSON.stringify({ ...(release ?? { tag: 'v0.1.0' }), log: join(root, 'gh-calls.log') }));
    rmSync(join(root, 'gh-calls.log'), { force: true });
    const r = spawnSync(process.execPath, [cli, data, ...extra], {
      encoding: 'utf8',
      env: { ...process.env, PATH: `${bin}${delimiter}${process.env['PATH'] ?? ''}`, FAKE_GH_CONFIG: config, NODE_OPTIONS: `--require=${join(bin, 'fake-gh.cjs').replace(/\\/g, '/')}` },
    });
    const calls = existsSync(join(root, 'gh-calls.log')) ? readFileSync(join(root, 'gh-calls.log'), 'utf8').trim().split('\n').map((l) => JSON.parse(l) as string[]) : [];
    return { ...r, data, calls, json: r.stdout.trim().split('\n').filter((l) => l.startsWith('{')) };
  }

  it('is built by npm run app:build as a node ESM bundle that imports nothing from electron', () => {
    expect(readFileSync('scripts/build-app.mjs', 'utf8')).toContain("entryPoints: ['src/app/update-cli.ts'], outfile: `${out}/update-cli.mjs`, platform: 'node', format: 'esm'");
    expect(imports.filter((p) => /electron/.test(p))).toEqual([]);
    expect(readFileSync('src/app/update-cli.ts', 'utf8')).not.toMatch(/from 'electron'|require\('electron'\)/);
  });

  it("finds the newer release through gh and prints one JSON line: ready for 0.2.0, startup would install it, a staged update on disk; and spawns nothing", () => {
    const r = runCli({ tag: 'v0.2.0' });
    expect(r.stderr).toBe('');
    expect(r.status).toBe(0);
    expect(r.json).toHaveLength(1);
    const out = JSON.parse(r.json[0] ?? '{}');
    expect(out).toMatchObject({ version: '0.1.0', state: { kind: 'ready', version: '0.2.0' }, decided: { act: 'install' }, staged: { version: '0.2.0' } });
    const dir = join(r.data, 'updates', '0.2.0');
    expect(out.staged.file).toBe(join(dir, 'ARIADNE-Setup-0.2.0.exe'));
    expect(readFileSync(out.staged.file, 'utf8')).toBe('installer 0.2.0');
    expect(out.staged.sha512).toBe(createHash('sha512').update('installer 0.2.0').digest('hex'));
    expect(existsSync(join(r.data, 'updates', 'staged.json'))).toBe(true);
    // Only gh's two release calls; no install: no attempt recorded, no install log, nothing started.
    expect(r.calls.map((c) => c.slice(0, 2))).toEqual([['release', 'view'], ['release', 'download']]);
    expect(existsSync(join(r.data, 'updates', 'attempt.json'))).toBe(false);
    expect(existsSync(join(r.data, 'logs'))).toBe(false);
  });

  it('reads the update source from update.json in the data folder it is given', () => {
    const data = join(root, 'data-source');
    mkdirSync(data);
    writeFileSync(join(data, 'update.json'), JSON.stringify({ source: 'other-org/other-repo' }));
    const r = runCli({ tag: 'v0.2.0' }, [], data);
    expect(r.status).toBe(0);
    expect(r.calls[0]).toContain('other-org/other-repo');
  });

  it('a release with no installer is a failed check with the reason, exit code 1, nothing staged', () => {
    const r = runCli({ tag: 'v0.2.0', assets: ['ARIADNE-release.json'] });
    expect(r.status).toBe(1);
    expect(JSON.parse(r.json[0] ?? '{}')).toMatchObject({ state: { kind: 'failed', why: 'v0.2.0 has no ARIADNE-Setup-0.2.0.exe' }, staged: null, decided: { act: 'none' } });
    expect(r.calls.map((c) => c[1])).toEqual(['view']);
  });

  it('with --install and nothing to install, says so, exits 1 and starts nothing', () => {
    const r = runCli({ tag: 'v0.1.0' }, ['--install']);
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/nothing to install/);
    expect(JSON.parse(r.json[0] ?? '{}')).toMatchObject({ state: { kind: 'current' }, decided: { act: 'none' } });
    expect(existsSync(join(r.data, 'updates', 'attempt.json'))).toBe(false);
  });

  it("with --install and an update, does what startup does: records the attempt, then starts the install helper for this process's pid", () => {
    const source = readFileSync('src/app/update-cli.ts', 'utf8');
    const record = source.indexOf('updater.recordAttempt(decided.staged)');
    const startAt = source.indexOf('startInstallHelper(');
    expect(record).toBeGreaterThan(source.indexOf('if (install)'));
    expect(startAt).toBeGreaterThan(record);
    expect(source).toContain('startInstallHelper({ pid: process.pid, installer: decided.staged.file, log: updateLogFile(dataDir), appExe: process.execPath }, process.platform, process.env)');
    // Through WMI, outside the app's job object; the direct detached start is only the fallback (src/app/install-helper.ts).
    expect(readFileSync('src/app/install-helper.ts', 'utf8')).toContain('detached: true,');
  });
});

/** The fake gh's preload: acts only when the program running is named gh. */
const FAKE_GH = `
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
if (path.basename(process.execPath).toLowerCase().startsWith('gh')) {
  const cfg = JSON.parse(fs.readFileSync(process.env.FAKE_GH_CONFIG, 'utf8'));
  const args = [path.basename(process.argv[1] || ''), ...process.argv.slice(2)];
  fs.appendFileSync(cfg.log, JSON.stringify(args) + '\\n');
  const version = cfg.tag.replace(/^v/, '');
  const setup = 'ARIADNE-Setup-' + version + '.exe';
  if (args[0] === 'release' && args[1] === 'view') {
    const names = cfg.assets || [setup, 'ARIADNE-release.json'];
    console.log(JSON.stringify({ tagName: cfg.tag, isDraft: false, isPrerelease: false, assets: names.map((name) => ({ name })) }));
  } else if (args[0] === 'release' && args[1] === 'download') {
    const dir = args[args.indexOf('--dir') + 1];
    const body = 'installer ' + version;
    fs.writeFileSync(path.join(dir, setup), body);
    fs.writeFileSync(path.join(dir, 'ARIADNE-release.json'), JSON.stringify({ version, file: setup, sha512: createHash('sha512').update(body).digest('hex') }));
  } else {
    console.error('unknown command');
    process.exit(1);
  }
  process.exit(0);
}
`;
