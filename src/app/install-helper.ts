// Starts the install helper (src/runner/appupdate.ts's INSTALL_SCRIPT, a hidden PowerShell) so that it outlives the app.
//
// A child made with Node's `detached: true` stays in the app's job object and dies with it when the app quits (the proof
// is in src/app/restart.ts). The install helper started that way never wrote a line: on 23 Dec 2026 Restart to install
// shut ARIADNE down and nothing installed. So on Windows it is started through WMI, as restart-self's relauncher is:
// PowerShell calling Win32_Process.Create, which makes the process from the WMI service, outside the app's jobs.
//
// A WMI-made process does not inherit the app's environment, so the helper's four values go in its script as quoted
// literals (a quote doubled, a line break refused), never as text PowerShell parses. Off Windows, and if WMI fails, it is
// started directly as before.

import { execFile as realExecFile, spawn } from 'node:child_process';
import { RELAUNCH_COMMAND_ENV, WMI_LAUNCH_SCRIPT, WMI_LAUNCH_TIMEOUT_MS, type Launcher } from './restart.js';
import { INSTALL_SCRIPT, installHelperArgs, installHelperEnv } from '../runner/appupdate.js';

/** What the helper is given: the quitting app's pid, the staged installer, the update log, and the app to start if the install fails. */
export interface HelperTarget {
  pid: number;
  installer: string;
  log: string;
  appExe: string;
}

/** One value as a PowerShell single-quoted literal: nothing in it is expanded, and a quote is doubled. */
function literal(value: string): string {
  if (/[\r\n\0]/.test(value)) throw new Error(`can't start the install helper: "${value}" has a character a script can't carry`);
  return `'${value.replace(/'/g, "''")}'`;
}

/** The helper's script: its four values set as environment variables, then INSTALL_SCRIPT, which reads them. */
function helperScript(t: HelperTarget): string {
  return [
    `$env:ARIADNE_OLD_PID = ${literal(String(t.pid))}`,
    `$env:ARIADNE_INSTALLER = ${literal(t.installer)}`,
    `$env:ARIADNE_UPDATE_LOG = ${literal(t.log)}`,
    `$env:ARIADNE_APP_EXE = ${literal(t.appExe)}`,
    INSTALL_SCRIPT,
  ].join('\n');
}

/**
 * The launcher that starts the install helper outside the app's job object. Null off Windows, where there is no job to
 * break away from.
 */
export function installLauncher(platform: NodeJS.Platform, env: NodeJS.ProcessEnv, t: HelperTarget): Launcher | null {
  if (platform !== 'win32') return null;
  const flags = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden'];
  const command = ['powershell.exe', ...flags, '-EncodedCommand', Buffer.from(helperScript(t), 'utf16le').toString('base64')].join(' ');
  return {
    file: 'powershell.exe',
    args: ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', Buffer.from(WMI_LAUNCH_SCRIPT, 'utf16le').toString('base64')],
    options: { env: { ...env, [RELAUNCH_COMMAND_ENV]: command }, windowsHide: true, timeout: WMI_LAUNCH_TIMEOUT_MS },
  };
}

/** What starting the helper uses; tests give their own. */
export interface InstallHelperTools {
  execFile: (file: string, args: string[], options: Launcher['options'], done: (err: Error | null, stdout: string, stderr: string) => void) => unknown;
  /** The direct start: resolves to why it couldn't, or null once it has. */
  spawnDirect: (t: HelperTarget, env: NodeJS.ProcessEnv) => Promise<string | null>;
}

const REAL_TOOLS: InstallHelperTools = {
  execFile: (file, args, options, done) => realExecFile(file, args, options, (err, out, stderr) => done(err, String(out), String(stderr))),
  spawnDirect: (t, env) =>
    new Promise((resolve) => {
      const child = spawn('powershell.exe', installHelperArgs(), {
        env: installHelperEnv(env, t),
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
      });
      child.once('error', (err) => resolve(err.message));
      child.once('spawn', () => {
        child.unref();
        resolve(null);
      });
    }),
};

/**
 * Starts the install helper. Resolves to why it couldn't, or null once it has: the caller then quits. Through WMI on
 * Windows; directly where that isn't there or fails.
 */
export function startInstallHelper(t: HelperTarget, platform: NodeJS.Platform, env: NodeJS.ProcessEnv, tools: InstallHelperTools = REAL_TOOLS): Promise<string | null> {
  let launcher: Launcher | null;
  try {
    launcher = installLauncher(platform, env, t);
  } catch (err) {
    return Promise.resolve(err instanceof Error ? err.message : String(err));
  }
  if (launcher === null) return tools.spawnDirect(t, env);
  const l = launcher;
  return new Promise((resolve) => {
    tools.execFile(l.file, l.args, l.options, (err) => {
      if (!err) return resolve(null);
      void tools.spawnDirect(t, env).then(resolve);
    });
  });
}
