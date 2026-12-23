// How the install helper (the hidden PowerShell that runs the installer once the app has quit) is started. A child made
// with Node's `detached: true` stays in the app's job object and dies with it (src/app/restart.ts has the proof), so the
// helper started that way never wrote a line: 23 Dec 2026, Restart to install shut ARIADNE down and nothing installed.
// It is now started through WMI, as restart-self's relauncher is. The real launch needs Windows and a real process tree.

import { describe, expect, it } from 'vitest';
import { RELAUNCH_COMMAND_ENV, WMI_LAUNCH_SCRIPT } from '../../src/app/restart.js';
import { installLauncher, startInstallHelper } from '../../src/app/install-helper.js';
import { INSTALL_SCRIPT } from '../../src/runner/appupdate.js';

const TARGET = {
  pid: 4242,
  installer: "C:\\Users\\Pilot\\AppData\\Local\\work-loop\\updates\\0.1.4\\ARIADNE-Setup-0.1.4.exe",
  log: 'C:\\Users\\Pilot\\AppData\\Local\\work-loop\\logs\\update.log',
  appExe: "C:\\Users\\Pilot\\AppData\\Local\\Programs\\work-loop\\ARIADNE.exe",
};

/** The script the helper's PowerShell would run, decoded from its command line. */
function helperScript(commandLine: string): string {
  const encoded = /-EncodedCommand (\S+)$/.exec(commandLine)?.[1];
  expect(encoded).toBeDefined();
  return Buffer.from(encoded!, 'base64').toString('utf16le');
}

describe('the install helper is started outside the old app\'s job', () => {
  it('on Windows, through PowerShell calling Win32_Process.Create, with the helper\'s values in its script, not its environment', () => {
    const l = installLauncher('win32', { PATH: 'C:\\x' }, TARGET);
    expect(l).not.toBeNull();
    expect(l!.file).toBe('powershell.exe');
    expect(Buffer.from(l!.args[l!.args.length - 1]!, 'base64').toString('utf16le')).toBe(WMI_LAUNCH_SCRIPT);
    const commandLine = l!.options.env[RELAUNCH_COMMAND_ENV]!;
    expect(commandLine.startsWith('powershell.exe ')).toBe(true);
    const script = helperScript(commandLine);
    expect(script).toContain(`$env:ARIADNE_OLD_PID = '4242'`);
    expect(script).toContain(`$env:ARIADNE_INSTALLER = '${TARGET.installer}'`);
    expect(script).toContain(`$env:ARIADNE_UPDATE_LOG = '${TARGET.log}'`);
    expect(script).toContain(`$env:ARIADNE_APP_EXE = '${TARGET.appExe}'`);
    expect(script.endsWith(INSTALL_SCRIPT)).toBe(true);
    expect(l!.options.windowsHide).toBe(true);
  });

  it("a quote in a path is doubled, so a path is never parsed as script; a line break is refused", () => {
    const l = installLauncher('win32', {}, { ...TARGET, installer: "C:\\O'Brien\\ARIADNE-Setup.exe" });
    expect(helperScript(l!.options.env[RELAUNCH_COMMAND_ENV]!)).toContain(`$env:ARIADNE_INSTALLER = 'C:\\O''Brien\\ARIADNE-Setup.exe'`);
    expect(() => installLauncher('win32', {}, { ...TARGET, log: 'C:\\a\nb' })).toThrow(/character/);
  });

  it('off Windows there is no job to break away from: no launcher', () => {
    expect(installLauncher('linux', {}, TARGET)).toBeNull();
  });
});

describe('starting the install helper', () => {
  const ok = (spawned: string[]) => ({
    execFile: (file: string, _args: string[], _options: unknown, done: (err: Error | null, out: string, stderr: string) => void) => {
      spawned.push(`wmi:${file}`);
      done(null, '', '');
    },
    spawnDirect: () => {
      spawned.push('direct');
      return Promise.resolve(null);
    },
  });

  it('through WMI when that works, and not also directly', async () => {
    const spawned: string[] = [];
    expect(await startInstallHelper(TARGET, 'win32', {}, ok(spawned))).toBeNull();
    expect(spawned).toEqual(['wmi:powershell.exe']);
  });

  it('directly when WMI fails, and says nothing went wrong if that starts', async () => {
    const spawned: string[] = [];
    const tools = { ...ok(spawned), execFile: (_f: string, _a: string[], _o: unknown, done: (err: Error | null, out: string, stderr: string) => void) => done(new Error('boom'), '', 'no WMI') };
    expect(await startInstallHelper(TARGET, 'win32', {}, tools)).toBeNull();
    expect(spawned).toEqual(['direct']);
  });

  it('says why when neither starts', async () => {
    const tools = {
      execFile: (_f: string, _a: string[], _o: unknown, done: (err: Error | null, out: string, stderr: string) => void) => done(new Error('boom'), '', ''),
      spawnDirect: () => Promise.resolve('spawn EPERM'),
    };
    expect(await startInstallHelper(TARGET, 'win32', {}, tools)).toBe('spawn EPERM');
  });
});
