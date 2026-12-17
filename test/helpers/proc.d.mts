// Types for proc.mjs, so the TypeScript tests can import it (tsconfig has no allowJs). Each export is the node
// function's own type, so every overload is kept.

import type * as childProcess from 'node:child_process';

export const spawn: typeof childProcess.spawn;
export const spawnSync: typeof childProcess.spawnSync;
export const execFile: typeof childProcess.execFile;
export const execFileSync: typeof childProcess.execFileSync;
