// The files the engine runs besides its code: the method plugin every step loads, the approvals hook every step's
// settings point at, and safe-remove, the only way a worktree is removed. They sit beside the code: in this repo at its
// root, and in the release package at the package's root (scripts/build-engine.mjs copies them there). Found by
// walking up from this module, so the source, the app's bundle and the release package each find their own.

import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export interface EngineAssets {
  /** The folder the assets were found in: this repo's root, or the release package's. */
  root: string;
  /** The method plugin (`method/`), loaded into every step with --plugin-dir. */
  methodDir: string;
  /** `hook/permission-request.mjs`: each step's PermissionRequest hook, run on the host's node. */
  hookScript: string;
  /** `scripts/safe-remove/safe-remove.cjs`: the only way a worktree is removed. */
  safeRemove: string;
}

/** The assets under `root`, by their fixed places. */
export function assetsIn(root: string): EngineAssets {
  return {
    root,
    methodDir: join(root, 'method'),
    hookScript: join(root, 'hook', 'permission-request.mjs'),
    safeRemove: join(root, 'scripts', 'safe-remove', 'safe-remove.cjs'),
  };
}

function complete(a: EngineAssets): boolean {
  return existsSync(join(a.methodDir, '.claude-plugin', 'plugin.json')) && existsSync(a.hookScript) && existsSync(a.safeRemove);
}

/**
 * The engine's own assets: the nearest folder above `from` (this module, by default) holding all three. Throws, naming
 * where it looked, when none does: a step must never run with another copy's method or hook.
 */
export function engineAssets(from: string = moduleDir()): EngineAssets {
  let dir = from;
  for (let i = 0; i < 6; i++) {
    const found = assetsIn(dir);
    if (complete(found)) return found;
    const up = dirname(dir);
    if (up === dir) break;
    dir = up;
  }
  throw new Error(`the engine's method, hook and safe-remove aren't beside it: looked above ${from}`);
}

function moduleDir(): string {
  return dirname(fileURLToPath(import.meta.url));
}
