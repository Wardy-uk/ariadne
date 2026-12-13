'use strict';
/**
 * Used by safe-remove.cjs: finds every link inside a folder.
 *
 * Why: a recursive delete of a temporary git worktree once followed a node_modules JUNCTION into another checkout's
 * node_modules, whose npm-workspace links led back into that checkout, and deleted the real checkout. Deleting a tree
 * is only safe once it provably holds no link.
 *
 * findLinks walks with lstat and NEVER descends into a link. Node reports a Windows junction as a symbolic link, so
 * both are caught. The walk is bounded: running out of budget is reported as `complete: false`, which callers treat
 * as "could not prove it is safe".
 */
const fs = require('fs');
const path = require('path');

const MAX_ENTRIES = 400000;
const MAX_MS = 15000;

function findLinks(root, { maxEntries = MAX_ENTRIES, maxMs = MAX_MS } = {}) {
  const links = [];
  const errors = [];
  let st;
  try { st = fs.lstatSync(root); } catch (e) { return { exists: false, links, errors, complete: true, entries: 0 }; }
  if (st.isSymbolicLink()) return { exists: true, links: [{ path: root, target: readTarget(root) }], errors, complete: true, entries: 1, rootIsLink: true };
  if (!st.isDirectory()) return { exists: true, links, errors, complete: true, entries: 1 };
  const t0 = Date.now();
  let entries = 0;
  const stack = [root];
  while (stack.length) {
    if (entries > maxEntries || Date.now() - t0 > maxMs) return { exists: true, links, errors, complete: false, entries };
    const dir = stack.pop();
    let list;
    try { list = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { errors.push(`${dir}: ${e.code || e.message}`); continue; }
    for (const d of list) {
      entries++;
      const p = path.join(dir, d.name);
      if (d.isSymbolicLink()) { links.push({ path: p, target: readTarget(p) }); continue; }
      if (d.isDirectory()) stack.push(p);
    }
  }
  return { exists: true, links, errors, complete: errors.length === 0, entries };
}

function readTarget(p) {
  try { return fs.readlinkSync(p); } catch { return '(unreadable)'; }
}

module.exports = { findLinks };
