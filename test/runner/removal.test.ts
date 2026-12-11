// The app removes a worktree only through safe-remove.js --worktree. A repo's setup (npm ci in an npm workspace)
// leaves links in node_modules, and rm -rf, git clean or git worktree remove can delete through them: it has deleted
// NEURO's main checkout before. This reads the app's own source, so no new removal can slip in another way.

import { readFileSync, readdirSync } from 'node:fs';
import { join, sep } from 'node:path';
import { describe, expect, it } from 'vitest';

function sources(dir: string): { file: string; text: string }[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const path = join(dir, e.name);
    if (e.isDirectory()) return sources(path);
    if (!/\.(ts|mjs|js)$/.test(e.name)) return [];
    // Code only: the comments that warn against these removals name them.
    const code = readFileSync(path, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
    return [{ file: path.split(sep).join('/'), text: code }];
  });
}

const app = [...sources('src'), ...sources('hook')];

describe('removing a worktree', () => {
  it('goes only through safe-remove.js --worktree', () => {
    const removals = app.filter((s) => /safe-remove|safeRemove/.test(s.text) && /'--worktree'/.test(s.text)).map((s) => s.file);
    expect(removals).toEqual(['src/runner/worktree.ts']);
  });

  it('never by git worktree remove, git clean, rm -rf or rmdir', () => {
    for (const { file, text } of app) {
      expect(text, file).not.toMatch(/'worktree',\s*'remove'|worktree remove/);
      expect(text, file).not.toMatch(/'clean',\s*'-/);
      expect(text, file).not.toMatch(/rm -r|rmdir \/s|\brmdir\b.*\/s/i);
    }
  });

  it('never by a recursive delete, except the PR step deleting its own temp folder', () => {
    const recursive = app.filter((s) => /\brmSync\([^)]*recursive:\s*true/.test(s.text)).map((s) => s.file);
    expect(recursive).toEqual(['src/runner/pr.ts']);
    expect(readFileSync('src/runner/pr.ts', 'utf8')).toMatch(/const dir = mkdtempSync\([\s\S]*rmSync\(dir, \{ recursive: true/);
  });
});
