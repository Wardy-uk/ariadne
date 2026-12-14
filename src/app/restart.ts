// How restart-self starts its relauncher so that it outlives the old app, pure (main.ts runs what this returns).
//
// The cause of the three silent deaths (13 Dec 17:42 and 20:28, 14 Dec 08:30), proved on Windows 14 Dec 2026 with a
// stand-in app in a job object, closing the job as its launcher's exit would: a child started with Node's
// `detached: true` is created with DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP and never CREATE_BREAKAWAY_FROM_JOB
// (libuv says so in its source), so it stays in whatever job object its parent is in. When that job has
// JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE and no breakaway, the relauncher dies the moment the job's last handle closes,
// which for a hand-started app (npm run app under wscript or cmd) is when its launcher exits, just after the old app
// quits: before the relauncher has written a thing. The same relauncher survived with the job also allowing
// JOB_OBJECT_LIMIT_SILENT_BREAKAWAY_OK, which is the job libuv itself makes, so an app that a relauncher had started
// never lost it, and every restart from one of those worked. With only kill-on-close, a relauncher started through
// Win32_Process.Create survived: WMI makes the process from its own service, outside the caller's jobs and tree.
//
// So on Windows the relauncher is started through WMI (PowerShell's [wmiclass]), the same user, session and desktop,
// with its first window hidden. The command line goes in an environment variable, the script is passed encoded, so
// nothing a path holds is ever parsed as script. Off Windows, and if WMI fails, main.ts starts it directly as before.

import type { ExecFileOptions } from 'node:child_process';

/** The environment variable that carries the relauncher's command line to the script. */
export const RELAUNCH_COMMAND_ENV = 'ARIADNE_RELAUNCH_COMMAND';

/** How long the WMI call may take before it is given up and the relauncher is started directly. */
export const WMI_LAUNCH_TIMEOUT_MS = 30_000;

/** Win32_Process.Create, with the first window hidden. Exits 0 only once the process exists. */
export const WMI_LAUNCH_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  "$si = ([wmiclass]'Win32_ProcessStartup').CreateInstance()",
  '$si.ShowWindow = 0',
  `$r = ([wmiclass]'Win32_Process').Create($env:${RELAUNCH_COMMAND_ENV}, $null, $si)`,
  'if ($r.ReturnValue -ne 0) { [Console]::Error.WriteLine("Win32_Process.Create returned " + $r.ReturnValue); exit 1 }',
].join('\n');

/**
 * One path or argument as part of a Windows command line: quoted whole. A quote inside it can't be put in one, so none
 * is accepted. Backslashes right before the closing quote are doubled (CommandLineToArgvW: `\"` is a literal quote), so
 * a path ending in a backslash doesn't swallow the argument after it.
 */
function quoted(part: string): string {
  if (part.includes('"') || /[\r\n\0]/.test(part)) throw new Error(`can't start the relauncher: "${part}" has a character a command line can't carry`);
  return `"${part}${'\\'.repeat(/\\*$/.exec(part)![0].length)}"`;
}

/** The relauncher's own command line: node, scripts/relaunch.mjs, the old app's pid, the checkout and the log file. */
export function relauncherCommandLine(nodePath: string, script: string, pid: number, checkout: string, logFile: string): string {
  return [quoted(nodePath), quoted(script), String(pid), quoted(checkout), quoted(logFile)].join(' ');
}

export interface Launcher {
  file: string;
  args: string[];
  options: ExecFileOptions & { env: NodeJS.ProcessEnv };
}

/**
 * The launcher that starts the relauncher outside the old app's job object: PowerShell calling Win32_Process.Create.
 * Null off Windows, where there is no job to break away from and the relauncher is simply started detached.
 */
export function breakawayLauncher(
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
  nodePath: string,
  script: string,
  pid: number,
  checkout: string,
  logFile: string,
): Launcher | null {
  if (platform !== 'win32') return null;
  return {
    file: 'powershell.exe',
    args: ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', Buffer.from(WMI_LAUNCH_SCRIPT, 'utf16le').toString('base64')],
    options: { env: { ...env, [RELAUNCH_COMMAND_ENV]: relauncherCommandLine(nodePath, script, pid, checkout, logFile) }, windowsHide: true, timeout: WMI_LAUNCH_TIMEOUT_MS },
  };
}

/** Today's way, kept as the fallback: Node's detached spawn (no console, no window, stays in the parent's job). */
export const DIRECT_SPAWN_OPTIONS = { detached: true, stdio: 'ignore', windowsHide: true } as const;
