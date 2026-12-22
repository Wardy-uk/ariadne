// A timestamped copy of a settings or project file, made before the app writes over it, so any change made from the
// window, ctl or the MCP server can be undone by hand. Copies go under <data>/backups/<kind>/, never beside the file
// (a .json in projects/ would be read as a project).

import { randomBytes } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync } from 'node:fs';
import { basename, join } from 'node:path';

export function backupsDir(dataDir: string, kind: string): string {
  return join(dataDir, 'backups', kind);
}

/**
 * Copies `file` to `<dir>/<name>.<yyyymmdd-hhmmss>-<4 hex>.bak` and returns the copy's path, or null when there is no
 * file yet (nothing to keep). Throws if the copy fails, so the write it guards doesn't happen without one.
 */
export function backupFile(file: string, dir: string, now: Date = new Date()): string | null {
  if (!existsSync(file)) return null;
  mkdirSync(dir, { recursive: true });
  const stamp = now.toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
  const copy = join(dir, `${basename(file)}.${stamp}-${randomBytes(2).toString('hex')}.bak`);
  copyFileSync(file, copy);
  return copy;
}
