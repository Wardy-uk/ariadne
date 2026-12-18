#!/usr/bin/env node
'use strict';
/**
 * Remove a folder (or a git worktree) WITHOUT deleting through a link. The app removes every worktree through this
 * copy, shipped in the repo, so it works on any machine.
 *
 *   node safe-remove.cjs <path> [--worktree] [--force] [--dry-run]
 *
 * 1. Find every junction/symlink inside <path> (never descending into one).
 * 2. Remove each LINK ONLY, then prove its target still exists exactly as before.
 * 3. Re-scan: if any link remains, or the scan was incomplete, STOP.
 * 4. Only then delete: `git worktree remove <path>` (--worktree; --force passed through only now, when nothing in the
 *    tree points anywhere else, and never for the main checkout), or a plain recursive delete.
 *
 * It refuses the drive root and the home folder outright.
 */
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { findLinks } = require('./link-safe.cjs');

const argv = process.argv.slice(2);
const flags = new Set(argv.filter((a) => a.startsWith('--')));
const target = argv.find((a) => !a.startsWith('--'));
const fail = (m) => { console.error(`safe-remove: ${m}`); process.exit(1); };
if (!target) fail('usage: safe-remove.cjs <path> [--worktree] [--force] [--dry-run]');

const abs = path.resolve(target.replace(/^\/([a-zA-Z])\//, (_, d) => `${d.toUpperCase()}:/`));
const home = require('os').homedir();
const forbidden = [path.parse(abs).root, home].map((p) => path.resolve(p).toLowerCase());
if (forbidden.includes(abs.toLowerCase())) fail(`refusing to remove ${abs}`);

function snapshot(p) {
  try { const s = fs.statSync(p); return s.isDirectory() ? `dir:${fs.readdirSync(p).length}` : `file:${s.size}`; } catch { return 'absent'; }
}

let scan = findLinks(abs);
if (!scan.exists) { console.log(`${abs} does not exist — nothing to do.`); process.exit(0); }
if (scan.rootIsLink) fail(`${abs} is itself a link (-> ${scan.links[0].target}); remove the link with: cmd /c rmdir "${abs}"`);
if (!scan.complete) fail(`could not finish scanning ${abs} (${scan.errors.slice(0, 3).join('; ') || 'budget exceeded'}); nothing removed.`);
console.log(`${abs}: ${scan.entries} entries, ${scan.links.length} link(s).`);
for (const l of scan.links) console.log(`  link ${l.path} -> ${l.target}`);
if (flags.has('--dry-run')) process.exit(0);

for (const l of scan.links) {
  const resolvedTarget = path.resolve(path.dirname(l.path), l.target);
  const before = snapshot(resolvedTarget);
  try { fs.unlinkSync(l.path); } catch (e) {
    try { fs.rmdirSync(l.path); } catch (e2) { fail(`could not unlink ${l.path} (${e.code}/${e2.code}); nothing more removed.`); }
  }
  let still = true; try { fs.lstatSync(l.path); } catch { still = false; }
  if (still) fail(`${l.path} still exists after unlinking; stopping.`);
  const after = snapshot(resolvedTarget);
  if (after !== before) fail(`TARGET CHANGED while unlinking ${l.path}: ${resolvedTarget} was ${before}, now ${after}. Stopping.`);
  console.log(`  unlinked ${l.path} (target ${resolvedTarget} unchanged: ${after})`);
}

scan = findLinks(abs);
if (scan.links.length || !scan.complete) fail(`after unlinking, ${scan.links.length} link(s) remain or the scan was incomplete; nothing removed.`);

if (flags.has('--worktree')) {
  let common;
  try { common = execFileSync('git', ['-C', abs, 'rev-parse', '--path-format=absolute', '--git-common-dir'], { encoding: 'utf8' }).trim(); } catch (e) { fail(`${abs} is not a git worktree (${e.message.split('\n')[0]})`); }
  const repo = path.dirname(common);
  // Compared by real path: git reports the long form, and the path given may be an 8.3 short name or another case.
  const real = (p) => { try { return fs.realpathSync.native(p); } catch { return path.resolve(p); } };
  if (real(repo).toLowerCase() === real(abs).toLowerCase()) fail('that is the main checkout, not a linked worktree; refusing.');
  const gitArgs = ['worktree', 'remove', ...(flags.has('--force') ? ['--force'] : []), abs];
  execFileSync('git', gitArgs, { cwd: repo, stdio: 'inherit' });
  console.log(`removed worktree ${abs}`);
} else {
  fs.rmSync(abs, { recursive: true, force: false });
  console.log(`removed ${abs}`);
}
