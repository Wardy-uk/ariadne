// The handover files in a job's worktree, and what the runner reads from them when a step ends.
// The machine decides whether what it found is enough; this only reports.

import { copyFileSync, existsSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import type { StepCheck } from '../core/machine.js';
import type { StepName } from '../core/job.js';
import { oneLine, shortTitle } from '../core/title.js';
import type { Workspace } from '../store/store.js';
import type { Exec } from './exec.js';
import { HANDOVER_DIR, hasChanges, mergeDone } from './worktree.js';

export type HandoverFile =
  | 'brief.md'
  | 'done-when.md'
  | 'plan.md'
  | 'summary.md'
  | 'findings.md'
  | 'question.md'
  | 'stop.md'
  | 'found.md'
  | 'update.md'
  | 'friction.md';

/**
 * A step's friction note (`friction.md`: cards it kept hitting, unclear parts of the brief, workarounds; or `none`),
 * read and removed at once, so a resumed step's next note isn't the same one counted twice. Null when there is none.
 */
export function takeFriction(folder: string): string | null {
  const text = readHandover(folder, 'friction.md');
  removeHandover(folder, 'friction.md');
  return text === null || text.trim() === '' ? null : text.trim();
}

/** The handover files the job screen shows, in its order. */
export const SHOWN_HANDOVER: HandoverFile[] = ['question.md', 'stop.md', 'brief.md', 'done-when.md', 'plan.md', 'findings.md', 'summary.md', 'update.md'];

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

/** An investigation's found.md: `Repo: <name or clone URL>` and `Why: <one line>`. Null without a Repo line. */
export function parseFound(found: string): { repo: string; why: string } | null {
  const repo = lastMatch(found, /^[\s*_>-]*repo[\s*_]*:[\s*_]*(.+?)[\s*_]*$/gim);
  const why = lastMatch(found, /^[\s*_>-]*why[\s*_]*:[\s*_]*(.+?)[\s*_]*$/gim);
  return repo ? { repo: repo.replace(/^`|`$/g, ''), why: why ?? '' } : null;
}

/**
 * brief.md's `Title: <under 60 characters>` and `Summary: <one line>`, allowing markdown around them. The first such
 * line wins: the skill puts them at the top, and a later line (code quoted in the brief) mustn't replace them. A title
 * is cut under 60 characters at a word, whatever was written; null where a line is missing or empty.
 */
export function parseTitle(brief: string): { title: string | null; summary: string | null } {
  const first = (pattern: RegExp): string | null => {
    // The lazy value can take a bold label's own closing `**` when nothing follows the colon (`**Title:**`): strip
    // markdown left at either end, so a label alone reads as missing, not as the title "*".
    const v = pattern.exec(brief)?.[1]?.replace(/^[\s*_`]+|[\s*_`]+$/g, '');
    return v ? v : null;
  };
  // Spaces and tabs only around the value: `\s` would run on to the next line when one is left empty.
  const title = first(/^[ \t*_>-]*title[ \t*_]*:[ \t*_]*(.+?)[ \t*_\r]*$/im);
  const summary = first(/^[ \t*_>-]*summary[ \t*_]*:[ \t*_]*(.+?)[ \t*_\r]*$/im);
  return { title: title ? shortTitle(title) : null, summary: summary ? oneLine(summary) : null };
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
      const found = readHandover(w.worktree, 'found.md');
      return {
        foundRepo: found === null ? null : parseFound(found),
        stopReason: stop === null ? null : stop.trim().replace(/\s+/g, ' ').slice(0, 300) || 'no reason given',
        briefExists: brief !== null,
        doneWhenExists: readHandover(w.worktree, 'done-when.md') !== null,
        visibleChange: brief === null ? null : parseVisibleChange(brief),
        ...(brief === null ? {} : parseTitle(brief)),
      };
    }
    case 'plan':
    case 'plan-phase':
      // plan-phase's plan.md is also checked against its project: the runner does that, as it needs the data folder.
      return { planExists: readHandover(w.worktree, 'plan.md') !== null };
    case 'build':
    case 'fix':
      return { hasChanges: await hasChanges(exec, w) };
    case 'review':
    case 'recheck': {
      const findings = readHandover(w.worktree, 'findings.md');
      return { findingsExists: findings !== null, openFindings: findings === null ? null : parseOpenFindings(findings) };
    }
    case 'update':
      // The step's folder carries the trunk commit being merged as its base.
      return { mergeDone: await mergeDone(exec, w, w.baseCommit) };
    case 'open-pr':
    case 'check-pr':
    case 'leave-update':
      return {};
  }
}
