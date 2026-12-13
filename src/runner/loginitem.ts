// Start ARIADNE when I sign in to Windows: an installed copy's switch on the Setup screen.
//
// One owner, Windows' own setting: the HKCU Run value "ARIADNE". The installer writes it on a fresh install (on by
// default), leaves it alone on an update, and deletes it on uninstall (build/installer.nsh); this switch reads it and
// writes or deletes it with reg.exe. Nothing else remembers it, so an update can't turn it back on.

import type { Exec } from './exec.js';

export const RUN_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run';
export const RUN_VALUE = 'ARIADNE';

/** Whether reg's answer to `query <RUN_KEY> /v ARIADNE` names a value (reg exits 1 when there is none). */
export function runValueOf(code: number, stdout: string): string | null {
  if (code !== 0) return null;
  const line = stdout.split(/\r?\n/).find((l) => new RegExp(`^\\s*${RUN_VALUE}\\s+REG_\\w+`).test(l));
  return line ? line.replace(new RegExp(`^\\s*${RUN_VALUE}\\s+REG_\\w+\\s*`), '').trim() : null;
}

export class LoginItem {
  constructor(
    private readonly exec: Exec,
    /** The installed ARIADNE.exe (process.execPath in an installed copy). */
    private readonly exe: string,
  ) {}

  /** Whether ARIADNE starts at sign-in now. */
  async get(): Promise<boolean> {
    try {
      const r = await this.exec('reg', ['query', RUN_KEY, '/v', RUN_VALUE]);
      return runValueOf(r.code, r.stdout) !== null;
    } catch {
      return false;
    }
  }

  /** Turns it on (the installed exe, quoted, as the installer writes it) or off. Returns why not, or null. */
  async set(on: boolean): Promise<string | null> {
    const args = on ? ['add', RUN_KEY, '/v', RUN_VALUE, '/t', 'REG_SZ', '/d', `"${this.exe}"`, '/f'] : ['delete', RUN_KEY, '/v', RUN_VALUE, '/f'];
    try {
      const r = await this.exec('reg', args);
      if (r.code === 0) return null;
      // Deleting a value that isn't there is already off.
      if (!on && !(await this.get())) return null;
      return `Windows didn't take it: ${(r.stderr || r.stdout).trim().split(/\r?\n/)[0] ?? `reg exited ${r.code}`}`;
    } catch (err) {
      return `Windows didn't take it: ${err instanceof Error ? err.message : String(err)}`;
    }
  }
}
