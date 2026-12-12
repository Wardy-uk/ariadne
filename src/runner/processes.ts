// Ending a step's process, and finding one left behind by a crash. A `claude` child is not killed when the app
// dies, so on restart the runner ends any it can prove it started before resuming that session.

import { execFileSync, spawnSync } from 'node:child_process';
import { basename } from 'node:path';

/** Kills a process and its children (the shells and tools a session started). */
export function killTree(pid: number): void {
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true });
  } else {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // already gone
    }
  }
}

/** The running process's image name (e.g. "claude.exe"), or null if no such process. */
export function processImage(pid: number): string | null {
  if (process.platform === 'win32') {
    const out = execFileSync('tasklist', ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'], {
      encoding: 'utf8',
      windowsHide: true,
    });
    const m = /^"([^"]+)","(\d+)"/m.exec(out);
    return m && Number(m[2]) === pid ? (m[1] ?? null) : null;
  }
  try {
    process.kill(pid, 0);
    return basename(execFileSync('ps', ['-o', 'comm=', '-p', String(pid)], { encoding: 'utf8' }).trim());
  } catch {
    return null;
  }
}

/**
 * The process's image and start time, which together tell it from a later process given the same pid. Null if no
 * such process.
 */
export function processIdentity(pid: number): string | null {
  const image = processImage(pid);
  if (image === null) return null;
  let started = '';
  try {
    started =
      process.platform === 'win32'
        ? execFileSync(
            'powershell.exe',
            ['-NoProfile', '-NonInteractive', '-Command', `(Get-Process -Id ${pid} -ErrorAction Stop).StartTime.ToFileTimeUtc()`],
            { encoding: 'utf8', windowsHide: true },
          ).trim()
        : execFileSync('ps', ['-o', 'lstart=', '-p', String(pid)], { encoding: 'utf8' }).trim();
  } catch {
    return null;
  }
  return started === '' ? null : `${image.toLowerCase()}|${started}`;
}

/** Kills `pid` only if it is still the very process `identity` names (from processIdentity). */
export function killIfSame(pid: number, identity: string): boolean {
  if (processIdentity(pid) !== identity) return false;
  killTree(pid);
  return true;
}

/**
 * Kills `pid` only if it is still running the program the app started (`file`, e.g. "claude"), so a reused
 * pid is never killed. Returns whether it killed something.
 */
export function killIfStill(pid: number, file: string): boolean {
  const image = processImage(pid);
  if (image === null) return false;
  const want = basename(file).toLowerCase().replace(/\.exe$/, '');
  if (image.toLowerCase().replace(/\.exe$/, '') !== want) return false;
  killTree(pid);
  return true;
}
