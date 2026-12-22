// The safe-remove shipped in the repo (scripts/safe-remove/), which the app and the dev host remove worktrees through,
// so it works on any machine: it unlinks a link before removing the worktree, leaving the link's target as it was,
// and refuses the drive root and the home folder.

import { spawnSync } from '../helpers/proc.mjs';
import { shortPathOf } from '../helpers/shortpath.js';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, rmdirSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, parse } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.setConfig({ testTimeout: 30_000 });

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const SAFE_REMOVE = join(ROOT, 'scripts', 'safe-remove', 'safe-remove.cjs');
const read = (...parts: string[]): string => readFileSync(join(ROOT, ...parts), 'utf8');

function safeRemove(...args: string[]) {
  return spawnSync(process.execPath, [SAFE_REMOVE, ...args], { encoding: 'utf8' });
}
function git(cwd: string, ...args: string[]): void {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
}

describe('the shipped safe-remove', () => {
  it('is what the app and the dev host remove worktrees through, not a hook in the home folder', () => {
    const main = read('src', 'app', 'main.ts');
    const host = read('src', 'host.ts');
    expect(main).toContain("safeRemove: join(root, 'scripts', 'safe-remove', 'safe-remove.cjs')");
    expect(host).toContain("safeRemove: fileURLToPath(new URL('../scripts/safe-remove/safe-remove.cjs', import.meta.url))");
    for (const text of [main, host]) expect(text).not.toMatch(/'\.claude',\s*'hooks'|\.claude[/\\]hooks/);
    expect(read('scripts', 'safe-remove', 'safe-remove.cjs')).toContain("require('./link-safe.cjs')");
  });

  it('refuses the drive root and the home folder', () => {
    for (const path of [homedir(), parse(tmpdir()).root]) {
      const r = safeRemove(path, '--worktree', '--dry-run');
      expect(r.status, path).toBe(1);
      expect(r.stderr).toMatch(/refusing to remove/);
    }
  });

  describe("on an engineer's data folder holding a junction, as the uninstaller deletes it", () => {
    let scratch: string;
    let data: string;
    let outside: string;
    let link: string;
    beforeEach(() => {
      scratch = realpathSync(mkdtempSync(join(tmpdir(), 'safe-remove-data-')));
      // A data folder as ARIADNE leaves it: a job folder whose node_modules links to a folder outside the data.
      data = join(scratch, 'work-loop');
      outside = join(scratch, 'another-checkout');
      mkdirSync(join(outside, 'src'), { recursive: true });
      writeFileSync(join(outside, 'src', 'keep.txt'), 'keep\n');
      mkdirSync(join(data, 'work', 'jobs', 'job-1', 'node_modules'), { recursive: true });
      writeFileSync(join(data, 'jobs.sqlite'), 'db');
      writeFileSync(join(data, 'repos.json'), '{}');
      link = join(data, 'work', 'jobs', 'job-1', 'node_modules', 'linked');
      symlinkSync(outside, link, 'junction');
    });
    afterEach(() => {
      if (existsSync(link)) {
        try {
          unlinkSync(link);
        } catch {
          rmdirSync(link);
        }
      }
      rmSync(scratch, { recursive: true, force: true });
    });

    it('deletes the data folder and leaves the folder outside, and its files, untouched', () => {
      // As build/installer.nsh runs it: the folder, no --worktree.
      const r = safeRemove(data);
      expect(r.status, r.stderr).toBe(0);
      expect(r.stdout).toMatch(/unlinked .*linked/);
      expect(existsSync(data)).toBe(false);
      expect(readFileSync(join(outside, 'src', 'keep.txt'), 'utf8')).toBe('keep\n');
    });
    // The same run on the installed ARIADNE.exe as node is the CI smoke check's (scripts/installer-smoke-lib.mjs:
    // --delete-ariadne-data through a junction), on the real installed copy; test/runner/installed.test.ts runs the
    // hook on Electron as node here.
  });

  describe('on a worktree holding a link', () => {
    let scratch: string;
    let worktree: string;
    let target: string;
    beforeEach(() => {
      scratch = realpathSync(mkdtempSync(join(tmpdir(), 'safe-remove-')));
      const repo = join(scratch, 'repo');
      mkdirSync(repo);
      git(repo, 'init', '-q', '-b', 'main');
      writeFileSync(join(repo, 'README.md'), 'x\n');
      git(repo, 'add', '.');
      git(repo, '-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '-m', 'one');
      worktree = join(scratch, 'wt');
      git(repo, 'worktree', 'add', '-q', '-b', 'wt', worktree);
      target = join(scratch, 'target');
      mkdirSync(target);
      writeFileSync(join(target, 'keep.txt'), 'keep\n');
      mkdirSync(join(worktree, 'node_modules'));
      symlinkSync(target, join(worktree, 'node_modules', 'linked'), 'junction');
    });
    afterEach(() => {
      // The link first, by itself, so the clean-up never deletes through it.
      const link = join(worktree, 'node_modules', 'linked');
      if (existsSync(link)) {
        try {
          unlinkSync(link);
        } catch {
          rmdirSync(link);
        }
      }
      rmSync(scratch, { recursive: true, force: true });
    });

    it('only lists the link on --dry-run', () => {
      const r = safeRemove(worktree, '--worktree', '--force', '--dry-run');
      expect(r.status, r.stderr).toBe(0);
      expect(r.stdout).toMatch(/1 link\(s\)/);
      expect(lstatSync(join(worktree, 'node_modules', 'linked')).isSymbolicLink()).toBe(true);
    });

    it('unlinks the link, then removes the worktree, leaving the target as it was', () => {
      const r = safeRemove(worktree, '--worktree', '--force');
      expect(r.status, r.stderr).toBe(0);
      expect(r.stdout).toMatch(/unlinked .*linked/);
      expect(existsSync(worktree)).toBe(false);
      expect(readFileSync(join(target, 'keep.txt'), 'utf8')).toBe('keep\n');
    });

    // The script's own guard refuses it ("refusing", its wording), not git's, whose message differs between versions.
    const refusesMain = (path: string): void => {
      const r = safeRemove(path, '--worktree', '--force');
      expect(r.status, r.stderr).toBe(1);
      expect(r.stderr).toMatch(/refusing/);
      expect(existsSync(join(scratch, 'repo', 'README.md'))).toBe(true);
      expect(existsSync(join(scratch, 'repo', '.git'))).toBe(true);
    };

    it('refuses the main checkout', () => {
      refusesMain(join(scratch, 'repo'));
    });

    it('refuses the main checkout given in another form: a different case, or an 8.3 short name', ({ skip }) => {
      if (process.platform === 'win32') refusesMain(join(scratch, 'repo').toUpperCase());
      const short = shortPathOf(join(scratch, 'repo'));
      if (short === null) return skip();
      refusesMain(short);
    });
  });
});
