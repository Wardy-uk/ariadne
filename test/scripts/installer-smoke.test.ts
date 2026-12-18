// The installer smoke check CI runs on the real installer (scripts/installer-smoke-lib.mjs), here on a fake installer
// and file system: it passes an installer that behaves, and fails one that drops a file, deletes data on a silent
// uninstall, turns start at login back on in an update, or deletes through a junction. It refuses outside CI and on a
// machine that already has ARIADNE data.

import { describe, expect, it } from 'vitest';
import { INSTALLED_FILES, NEVER_INSTALLED, type SmokeTools, UNINSTALLER, logProblems, runSmoke } from '../../scripts/installer-smoke-lib.mjs';

type Fault =
  | 'drops-hook'
  | 'silent-uninstall-deletes'
  | 'update-turns-login-on'
  | 'delete-follows-junction'
  | 'asar'
  | 'no-start-menu'
  | 'app-exits-1'
  | 'app-no-ok-line'
  | 'app-fail-line'
  | 'app-log-error'
  | 'app-hangs'
  | 'app-stalled';

/** A fake Windows: files as a set of paths (folders implied), one junction, a Run value, and an NSIS-like installer. */
function world(fault: Fault | null = null, opts: { ci?: boolean; existing?: boolean } = {}) {
  const files = new Map<string, string>();
  const junctions = new Map<string, string>();
  let runKey: string | null = null;
  const said: string[] = [];
  const ran: string[][] = [];
  /** What the installed app was started with, and what the machine looked like at that moment. */
  const launched: { file: string; args: string[]; env: Record<string, string>; timeoutMs: number; firstRunFiles: string[]; markers: boolean; ranBefore: number }[] = [];
  const LOCAL = 'C:/Users/ci/AppData/Local';
  const ROAMING = 'C:/Users/ci/AppData/Roaming';
  const startMenu = `${ROAMING}/Microsoft/Windows/Start Menu/Programs/ARIADNE.lnk`;
  if (opts.existing) files.set(`${LOCAL}/work-loop/jobs.sqlite`, 'real');
  const under = (dir: string) => (p: string) => p === dir || p.startsWith(`${dir}/`);
  const removeUnder = (dir: string, throughJunctions: boolean): void => {
    for (const p of [...files.keys()]) if (under(dir)(p)) files.delete(p);
    for (const [link, target] of [...junctions]) {
      if (!under(dir)(link)) continue;
      if (throughJunctions) for (const p of [...files.keys()]) if (under(target)(p)) files.delete(p);
      junctions.delete(link);
    }
  };
  const tools: SmokeTools = {
    async run(file, args) {
      ran.push([file, ...args]);
      const d = args.find((a) => a.startsWith('/D='))?.slice(3) ?? args.find((a) => a.startsWith('_?='))?.slice(3) ?? '';
      if (file.endsWith('ARIADNE-Setup-0.2.0.exe')) {
        for (const f of INSTALLED_FILES) if (!(fault === 'drops-hook' && f.includes('hook'))) files.set(`${d}/${f}`, 'x');
        if (fault === 'asar') files.set(`${d}/resources/app.asar`, 'x');
        files.set(`${d}/${UNINSTALLER}`, 'x');
        if (fault !== 'no-start-menu') files.set(startMenu, 'x');
        if (!args.includes('--updated') || fault === 'update-turns-login-on') runKey = `"${d}/ARIADNE.exe"`;
        return 0;
      }
      if (file.endsWith(UNINSTALLER)) {
        for (const f of INSTALLED_FILES) files.delete(`${d}/${f}`);
        files.delete(startMenu);
        runKey = null;
        if (args.includes('--delete-ariadne-data') || fault === 'silent-uninstall-deletes') {
          removeUnder(`${LOCAL}/work-loop`, fault === 'delete-follows-junction');
          removeUnder(`${ROAMING}/work-loop`, false);
        }
        return 0;
      }
      if (file.endsWith('ARIADNE.exe')) return 0;
      return 1;
    },
    // The installed app on a first run: --smoke-check writes one line to <LOCALAPPDATA>/work-loop/logs/relaunch.log.
    async launch(file, args, env, timeoutMs) {
      const first = env.LOCALAPPDATA ?? '';
      launched.push({
        file,
        args,
        env,
        timeoutMs,
        firstRunFiles: [...files.keys()].filter((p) => p.startsWith(`${first}/`) && !p.endsWith('/.keep')),
        markers: [...files.keys()].some((p) => p.endsWith('smoke-marker.txt')),
        ranBefore: ran.length,
      });
      if (fault === 'app-hangs') return -1;
      const log = `${first}/work-loop/logs/relaunch.log`;
      const lines =
        fault === 'app-no-ok-line'
          ? []
          : fault === 'app-fail-line'
            ? ['smoke-check: FAIL the Setup screen drew 0 rows, not 4']
            : ['smoke-check: ok'];
      if (fault === 'app-log-error') lines.unshift('2026-12-17T10:00:00.000Z  uncaught exception while quitting: boom');
      if (fault === 'app-stalled') lines.unshift('2026-12-17T10:00:00.000Z  main process stalled: its event loop was blocked for about 4 s');
      if (lines.length > 0) files.set(log, `${lines.join('\n')}\n`);
      return fault === 'app-exits-1' ? 1 : fault === 'app-fail-line' ? 1 : 0;
    },
    readLog: (p) => files.get(p) ?? '',
    exists: (p) => files.has(p) || [...files.keys()].some((f) => f.startsWith(`${p}/`)) || junctions.has(p),
    mkdir: (p) => {
      files.set(`${p}/.keep`, '');
    },
    write: (p, text) => {
      files.set(p, text);
    },
    read: (p) => files.get(p) ?? '',
    junction: (link, target) => {
      junctions.set(link, target);
    },
    runKey: () => runKey,
    deleteRunKey: () => {
      runKey = null;
    },
    say: (line) => said.push(line),
    join: (...parts) => parts.join('/'),
    ci: opts.ci ?? true,
    tmp: 'C:/ci-tmp/ariadne-smoke-1',
    localAppData: LOCAL,
    appData: ROAMING,
  };
  return { tools, said, ran, files, launched };
}

const INSTALLER = 'C:/repo/release/installer/ARIADNE-Setup-0.2.0.exe';

describe('the installer smoke check', () => {
  it('passes an installer that installs, keeps data on a silent uninstall and deletes it, safely, only when asked', async () => {
    const w = world();
    expect(await runSmoke(INSTALLER, w.tools)).toBe(0);
    expect(w.said.filter((l) => l.startsWith('FAIL'))).toEqual([]);
    expect(w.said.at(-1)).toBe('the installer smoke check passed');
    // Silently, into the scratch folder; the uninstaller in place, waited for.
    expect(w.ran[0]).toEqual([INSTALLER, '/S', '/D=C:/ci-tmp/ariadne-smoke-1/ARIADNE']);
    expect(w.ran).toContainEqual([INSTALLER, '/S', '--updated', '/D=C:/ci-tmp/ariadne-smoke-1/ARIADNE']);
    expect(w.ran).toContainEqual([`C:/ci-tmp/ariadne-smoke-1/ARIADNE/${UNINSTALLER}`, '/S', '_?=C:/ci-tmp/ariadne-smoke-1/ARIADNE']);
    expect(w.ran).toContainEqual([`C:/ci-tmp/ariadne-smoke-1/ARIADNE/${UNINSTALLER}`, '/S', '--delete-ariadne-data', '_?=C:/ci-tmp/ariadne-smoke-1/ARIADNE']);
    expect(w.said).toContain('ok    a silent uninstall kept C:/Users/ci/AppData/Local/work-loop');
    expect(w.said).toContain('ok    the folder the junction pointed at is untouched');
  });

  it.each<[Fault, RegExp]>([
    ['drops-hook', /installed resources\/app\/hook\/permission-request\.mjs/],
    ['asar', /not installed: resources\/app\.asar/],
    ['no-start-menu', /the Start menu entry ARIADNE is there/],
    ['silent-uninstall-deletes', /a silent uninstall kept/],
    ['update-turns-login-on', /stays off after an update/],
    ['delete-follows-junction', /the folder the junction pointed at is untouched/],
  ])('fails an installer that %s', async (fault, line) => {
    const w = world(fault);
    expect(await runSmoke(INSTALLER, w.tools)).toBe(1);
    expect(w.said.filter((l) => l.startsWith('FAIL')).join('\n')).toMatch(line);
  });

  it('starts the installed app on a first run: its own exe, --smoke-check, an empty scratch LOCALAPPDATA, after the install and before the update', async () => {
    const w = world();
    expect(await runSmoke(INSTALLER, w.tools)).toBe(0);
    const dir = 'C:/ci-tmp/ariadne-smoke-1/ARIADNE';
    expect(w.launched).toHaveLength(1);
    const l = w.launched[0]!;
    expect(l.file).toBe(`${dir}/ARIADNE.exe`);
    expect(l.args).toEqual(['--smoke-check']);
    expect(l.env).toEqual({ LOCALAPPDATA: 'C:/ci-tmp/ariadne-smoke-1/first-run' });
    expect(l.timeoutMs).toBeGreaterThan(90_000);
    // After the fresh install, before the update: the ran list at that moment holds the install and nothing later.
    expect(w.ran.slice(0, l.ranBefore)).toEqual([[INSTALLER, '/S', `/D=${dir}`]]);
    expect(w.ran.slice(l.ranBefore).some((r) => r.includes('--updated'))).toBe(true);
    expect(w.said).toContain('ok    no error in the app\'s log');
    expect(w.said.at(-1)).toBe('the installer smoke check passed');
  });

  it('is a first run: the launch sees an empty data folder, no marker data and nothing of a checkout beside the exe', async () => {
    const w = world();
    expect(await runSmoke(INSTALLER, w.tools)).toBe(0);
    const l = w.launched[0]!;
    expect(l.firstRunFiles).toEqual([]);
    expect(l.markers).toBe(false);
    // The app's data folder is under the scratch LOCALAPPDATA, never the machine's own.
    expect(l.env.LOCALAPPDATA).not.toBe('C:/Users/ci/AppData/Local');
    // Nothing a checkout has was installed beside the exe, and the marker data is made after the launch.
    for (const f of NEVER_INSTALLED) expect(w.said).toContain(`ok    not installed: ${f}`);
    expect(w.files.has('C:/ci-tmp/ariadne-smoke-1/ARIADNE/resources/app/repos.json')).toBe(false);
    expect(w.files.has('C:/ci-tmp/ariadne-smoke-1/ARIADNE/resources/app/node_modules/.keep')).toBe(false);
  });

  it.each<[Fault, RegExp]>([
    ['app-exits-1', /the installed app started on a first run and quit \(exit 1\)/],
    ['app-no-ok-line', /the app reached the Setup screen/],
    ['app-fail-line', /the app's own check failed: smoke-check: FAIL the Setup screen drew 0 rows, not 4/],
    ['app-log-error', /an error in the app's log: .*uncaught exception while quitting: boom/],
    ['app-hangs', /the installed app started on a first run and quit \(timed out after 120 s\)/],
  ])('fails when the launched app is a fault: %s', async (fault, line) => {
    const w = world(fault);
    expect(await runSmoke(INSTALLER, w.tools)).toBe(1);
    expect(w.said.filter((l) => l.startsWith('FAIL')).join('\n')).toMatch(line);
    expect(w.said.at(-1)).toMatch(/the installer smoke check failed: \d+ step\(s\)/);
    // The uninstall steps still follow the failed launch.
    expect(w.ran.some((r) => r[0]!.endsWith(UNINSTALLER) && r.includes('--delete-ariadne-data'))).toBe(true);
  });

  it('does not fail on a stalled line alone', async () => {
    const w = world('app-stalled');
    expect(await runSmoke(INSTALLER, w.tools)).toBe(0);
    expect(w.said.filter((l) => l.startsWith('FAIL'))).toEqual([]);
    expect(logProblems('2026-12-17T10:00:00Z  main process stalled: its event loop was blocked for about 4 s\nsmoke-check: ok\n')).toEqual([]);
    expect(logProblems('smoke-check: FAIL something error\n')).toEqual([]);
    expect(logProblems("the window icon couldn't load\nan unhandled rejection: x\nfine\n")).toHaveLength(2);
  });

  it("refuses outside CI, and on a machine that already has ARIADNE data, touching nothing", async () => {
    const outside = world(null, { ci: false });
    expect(await runSmoke(INSTALLER, outside.tools)).toBe(1);
    expect(outside.ran).toEqual([]);
    expect(outside.said[0]).toMatch(/only in CI/);
    const existing = world(null, { existing: true });
    expect(await runSmoke(INSTALLER, existing.tools)).toBe(1);
    expect(existing.ran).toEqual([]);
    expect(existing.files.get('C:/Users/ci/AppData/Local/work-loop/jobs.sqlite')).toBe('real');
  });
});
