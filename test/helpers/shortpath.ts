// A folder's 8.3 short name, for tests of code that compares a path with what git reports. GitHub's windows-latest runner
// puts its temp folder under C:\Users\RUNNER~1, while git (and realpathSync.native) answer with the long form.

import { execFileSync } from './proc.mjs';

/**
 * `folder` as its 8.3 short name (Windows), or null where there isn't one: off Windows, or a volume with short names
 * switched off, where the short form is the long one. The caller skips its test on null.
 */
export function shortPathOf(folder: string): string | null {
  if (process.platform !== 'win32') return null;
  try {
    const out = execFileSync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', '(New-Object -ComObject Scripting.FileSystemObject).GetFolder($env:SHORT_OF).ShortPath'],
      { encoding: 'utf8', env: { ...process.env, SHORT_OF: folder } },
    ) as string;
    const short = out.trim();
    return short !== '' && short.toLowerCase() !== folder.toLowerCase() ? short : null;
  } catch {
    return null;
  }
}
