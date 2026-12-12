// Where Browse… opens for a brief: the vault's Projects folder, a default in code rather than a setting.

import { join } from 'node:path';

/** The vault's Projects folder under the user's home, when it exists; else null (the picker opens where it likes). */
export function briefsDir(home: string, exists: (path: string) => boolean): string | null {
  const dir = join(home, 'Documents', 'Nicks knowledge base', 'Projects');
  return exists(dir) ? dir : null;
}
