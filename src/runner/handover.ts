// The handover files in a job's worktree, and what the runner reads from them when a step ends.
// The machine decides whether what it found is enough; this only reports.

import { copyFileSync, existsSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import type { StepCheck } from '../core/machine.js';
import type { StepName } from '../core/job.js';
import type { Workspace } from '../store/store.js';
import type { Exec } from './exec.js';
import { HANDOVER_DIR, hasChanges } from './worktree.js';

export type HandoverFile = 'brief.md' | 'done-when.md' | 'plan.md' | 'summary.md' | 'findings.md' | 'question.md' | 'stop.md';

export function handoverPath(worktree: string, file: HandoverFile): string {
  return join(worktree, HANDOVER_DIR, file);
}

export function readHandover(worktree: string, file: HandoverFile): string | null {
  const path = handoverPath(worktree, file);
  return existsSync(path) ? readFileSync(path, 'utf8') : null;
}

export function removeHandover(worktree: string, file: HandoverFile): void {
  rmSync(handoverPath(worktree, file), { force: true });
}

/** Copies a handover file from one step's folder to another's, if it exists. */
export function copyHandover(fromWorktree: string, toWorktree: string, file: HandoverFile): void {
  const from = handoverPath(fromWorktree, file);
  if (existsSync(from)) copyFileSync(from, handoverPath(toWorktree, file));
}

/** `Visible change: yes|no`, allowing markdown around it. The last such line wins. Null if none. */
export function parseVisibleChange(brief: string): boolean | null {
  const value = lastMatch(brief, /^[\s*_>-]*visible change[\s*_]*:[\s*_]*(yes|no)\b/gim);
  return value === null ? null : value.toLowerCase() === 'yes';
}

/** `Open findings: N`, allowing markdown around it. The last such line wins. Null if none. */
export function parseOpenFindings(findings: string): number | null {
  const value = lastMatch(findings, /^[\s*_>-]*open findings[\s*_]*:[\s*_]*(\d+)\b/gim);
  return value === null ? null : Number(value);
}

function lastMatch(text: string, pattern: RegExp): string | null {
  let last: string | null = null;
  for (const m of text.matchAll(pattern)) last = m[1] ?? null;
  return last;
}

/** What the step left behind, for the machine to judge. */
export async function gatherCheck(exec: Exec, step: StepName, w: Workspace): Promise<StepCheck> {
  switch (step) {
    case 'understand': {
      const brief = readHandover(w.worktree, 'brief.md');
      const stop = readHandover(w.worktree, 'stop.md');
      return {
        stopReason: stop === null ? null : stop.trim().replace(/\s+/g, ' ').slice(0, 300) || 'no reason given',
        briefExists: brief !== null,
        doneWhenExists: readHandover(w.worktree, 'done-when.md') !== null,
        visibleChange: brief === null ? null : parseVisibleChange(brief),
      };
    }
    case 'plan':
      return { planExists: readHandover(w.worktree, 'plan.md') !== null };
    case 'build':
    case 'fix':
      return { hasChanges: await hasChanges(exec, w) };
    case 'review':
    case 'recheck': {
      const findings = readHandover(w.worktree, 'findings.md');
      return { findingsExists: findings !== null, openFindings: findings === null ? null : parseOpenFindings(findings) };
    }
    case 'open-pr':
    case 'check-pr':
      return {};
  }
}
