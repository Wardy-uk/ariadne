// The handover files in a job's worktree, and what the runner reads from them when a step ends.
// The machine decides whether what it found is enough; this only reports.

import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { type DataGuards, NO_GUARDS, assessDataRequest, fixOffered, parseGuards } from '../core/datacard.js';
import { type DeliveryRead, deliveryMissing, parseDelivery } from '../core/delivery.js';
import type { StepCheck } from '../core/machine.js';
import type { Job, StepName, Triage } from '../core/job.js';
import { contractCheckOf, parseBriefRepos } from '../core/multimethod.js';
import { parseQuestions } from '../core/questions.js';
import { parseVerdict } from '../core/triage.js';
import { parseProposedRisk } from '../core/risk.js';
import type { RepoTests } from '../core/repotests.js';
import { type JobLimits, type JobMeasure, type RepoMeasure, type SizeLimits, jobMeasureOf, jobTotalMeasure, measureList, measureListByRepo, parseFileList, stoppedForSize } from '../core/size.js';
import { oneLine, shortTitle } from '../core/title.js';
import type { Workspace } from '../store/store.js';
import type { Exec } from './exec.js';
import { HANDOVER_DIR, hasChanges, mergeDone, measureWork } from './worktree.js';

export type HandoverFile =
  | 'brief.md'
  | 'done-when.md'
  | 'plan.md'
  | 'summary.md'
  | 'findings.md'
  | 'question.md'
  | 'stop.md'
  | 'found.md'
  | 'finding.md'
  | 'verdict.md'
  | 'handoff.md'
  | 'update.md'
  | 'data-request.md'
  | 'delivery.md'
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

/**
 * The builder's Done-when report (`delivery.md`) read against the branch's real diff (`changed`: git's file list, never the agent's
 * word). A build that left none can't end (`{ error }`); a fix that left none keeps the earlier report (null). Reads only.
 */
export function readDelivery(folder: string, step: StepName, changed: readonly string[]): DeliveryRead | null {
  const md = readHandover(folder, 'delivery.md');
  if (md === null) return step === 'build' ? { error: deliveryMissing(step) } : null;
  return parseDelivery(md, changed);
}

/** `<data>/data-guards.json`: no file is no guards. One that doesn't read is `{ error }`, never "no guards". */
export function readDataGuards(dataDir: string): DataGuards | { error: string } {
  const file = join(dataDir, 'data-guards.json');
  return existsSync(file) ? parseGuards(readFileSync(file, 'utf8')) : NO_GUARDS;
}

/**
 * What the step's data-request.md asks for (a step that needs live data writes it and ends its turn), held to the SQL
 * rules and to data-guards.json, read fresh each time; null when the step wrote none. A guards file that doesn't
 * read refuses the request, saying so, rather than letting it through.
 */
export function readDataRequest(folder: string, dataDir: string, job: Job): StepCheck['dataRequest'] {
  const text = readHandover(folder, 'data-request.md');
  if (text === null) return null;
  const guards = readDataGuards(dataDir);
  if ('error' in guards) return { refused: [`${guards.error}: fix data-guards.json, then Resume`] };
  return assessDataRequest(text, guards, fixOffered(job));
}

/** The handover files the job screen shows, in its order. */
export const SHOWN_HANDOVER: HandoverFile[] = ['question.md', 'stop.md', 'finding.md', 'verdict.md', 'handoff.md', 'brief.md', 'done-when.md', 'plan.md', 'findings.md', 'summary.md', 'update.md', 'data-request.md'];

export function handoverPath(worktree: string, file: HandoverFile): string {
  return join(worktree, HANDOVER_DIR, file);
}

export function readHandover(worktree: string, file: HandoverFile): string | null {
  const path = handoverPath(worktree, file);
  return existsSync(path) ? readFileSync(path, 'utf8') : null;
}

/** Writes a handover file the app makes itself (a lean job's brief), making the folder if the worktree has none yet. */
export function writeHandover(worktree: string, file: HandoverFile, text: string): void {
  const path = handoverPath(worktree, file);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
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

/**
 * brief.md's `Outcome: answer | change | handoff` and `Why: <one line>`, allowing markdown around them: understand's
 * triage. The first such line wins. A brief with no Outcome, or one that isn't one of the three, reads as a code change,
 * so a brief written before triage still runs.
 */
export function parseTriage(brief: string): Triage {
  const first = (pattern: RegExp): string | null => pattern.exec(brief)?.[1]?.replace(/^[\s*_`]+|[\s*_`]+$/g, '') || null;
  const outcome = first(/^[ \t*_>-]*outcome[ \t*_]*:[ \t*_]*(.+?)[ \t*_\r]*$/im)?.toLowerCase() ?? '';
  const why = first(/^[ \t*_>-]*why[ \t*_]*:[ \t*_]*(.+?)[ \t*_\r]*$/im);
  const kind = outcome.startsWith('answer') ? 'answer' : outcome.startsWith('hand') ? 'handoff' : 'change';
  return { outcome: kind, why: oneLine(why ?? '') };
}

/** A file's `Summary: <one line>` (finding.md, handoff.md), or the first line of text when it has none. */
export function parseSummaryLine(md: string): string {
  const m = /^[ \t*_>-]*summary[ \t*_]*:[ \t*_]*(.+?)[ \t*_\r]*$/im.exec(md);
  const line = m?.[1] ?? md.split(/\r?\n/).map((l) => l.replace(/^[#>*_\s-]+/, '').trim()).find((l) => l !== '') ?? '';
  return oneLine(line) || 'no summary given';
}

/** handoff.md's `Limit: <which limit>`, or a plain "too big for ARIADNE" when it names none. */
export function parseHandoffLimit(md: string): string {
  const m = /^[ \t*_>-]*limit[ \t*_]*:[ \t*_]*(.+?)[ \t*_\r]*$/im.exec(md);
  return oneLine(m?.[1] ?? '') || 'too big for ARIADNE';
}

function lastMatch(text: string, pattern: RegExp): string | null {
  let last: string | null = null;
  for (const m of text.matchAll(pattern)) last = m[1] ?? null;
  return last;
}

/** One repo of a multi-repo job, for a step's checks: its name, its own workspace, its own size limits and its `test` command (null: none). */
export interface RepoCheckInput {
  name: string;
  w: Workspace;
  limits: SizeLimits;
  testCommand: string | null;
}

/** A multi-repo job's repos (the primary first) and its whole-job limits (D41, MR5). */
export interface MultiCheck {
  repos: RepoCheckInput[];
  job: JobLimits;
}

/**
 * The repo names the method's checks need (D41, MR6): every repo ARIADNE knows, for understand's `## Repos`, and, for a multi-repo
 * job's review and recheck, the job's own repos (the primary first), for the contract check. Null for a single-repo job's review.
 */
export interface MethodRepos {
  known: readonly string[];
  job: readonly string[] | null;
}

function sizeOfList(list: ReturnType<typeof parseFileList>, limits: SizeLimits | null, multi: MultiCheck | null): NonNullable<StepCheck['size']> | null {
  if (limits === null || list === null) return null;
  if (multi === null || multi.repos.length === 0) return { measure: measureList(list, limits), limits };
  const job = measureListByRepo(list, multi.repos.map((r) => ({ name: r.name, limits: r.limits })), multi.job);
  return { measure: jobTotalMeasure(job), limits, job };
}

/**
 * What the step left behind, for the machine to judge. `limits` (a repo's size limits, null for a job with no repo) are
 * what the brief's, plan's and diff's size is measured against: the machine holds the measure to them. For a multi-repo job
 * (`multi`: its handover files are read from `w`, the job folder, and its git checks run in each repo's own worktree) each
 * repo is measured against its own limits and the job as a whole against `multi.job`, and each repo's `test` command is read
 * for itself. With no `multi` nothing here is different from a single-repo job's.
 */
export async function gatherCheck(exec: Exec, step: StepName, w: Workspace, limits: SizeLimits | null = null, multi: MultiCheck | null = null, names: MethodRepos | null = null): Promise<StepCheck> {
  switch (step) {
    case 'understand': {
      const brief = readHandover(w.worktree, 'brief.md');
      const stop = readHandover(w.worktree, 'stop.md');
      const found = readHandover(w.worktree, 'found.md');
      const finding = readHandover(w.worktree, 'finding.md');
      const handoff = readHandover(w.worktree, 'handoff.md');
      // A triage's one result. Read only where the file exists, so every other job's check keeps the shape it had.
      const verdict = readHandover(w.worktree, 'verdict.md');
      const list = brief === null ? null : parseFileList(brief);
      // A `## Repos` section is understand's proposal: only one that can't be used shows here (a brief with none reads as before).
      const repos = brief === null || names === null ? null : parseBriefRepos(brief, names.known);
      return {
        ...(repos !== null && 'error' in repos ? { reposError: repos.error } : {}),
        ...(verdict === null ? {} : { verdict: parseVerdict(verdict) }),
        finding: finding === null ? null : { summary: parseSummaryLine(finding) },
        // Only the marked `## Questions for Nick` section counts, read here from the step's own file and never answered from it.
        questions: finding === null ? null : parseQuestions(finding),
        handoff: handoff === null ? null : { summary: parseSummaryLine(handoff), limit: parseHandoffLimit(handoff) },
        triage: brief === null ? null : parseTriage(brief),
        size: sizeOfList(list, limits, multi),
        foundRepo: found === null ? null : parseFound(found),
        stopReason: stop === null ? null : stop.trim().replace(/\s+/g, ' ').slice(0, 300) || 'no reason given',
        briefExists: brief !== null,
        doneWhenExists: readHandover(w.worktree, 'done-when.md') !== null,
        visibleChange: brief === null ? null : parseVisibleChange(brief),
        ...(brief === null ? {} : parseTitle(brief)),
      };
    }
    case 'plan': {
      const plan = readHandover(w.worktree, 'plan.md');
      const list = plan === null ? null : parseFileList(plan);
      return {
        planExists: plan !== null,
        size: sizeOfList(list, limits, multi),
        proposedRisk: plan === null ? null : parseProposedRisk(plan),
      };
    }
    case 'plan-phase':
      // plan-phase's plan.md is also checked against its project: the runner does that, as it needs the data folder.
      return { planExists: readHandover(w.worktree, 'plan.md') !== null };
    case 'build':
    case 'fix': {
      if (multi !== null && multi.repos.length > 0) return gatherBuildCheck(exec, step, w, limits, multi);
      const changed = await hasChanges(exec, w);
      // The real diff against the base, whatever the agent said it did: the tripwire's measure.
      // A build that wrote nothing: if its summary.md says it stopped for size, the stop says so (src/core/size.ts `stoppedForSize`).
      const sizeStop = step === 'build' && !changed && stoppedForSize(readHandover(w.worktree, 'summary.md'));
      return { hasChanges: changed, ...(sizeStop ? { sizeStop: true } : {}), size: limits !== null && changed ? { measure: await measureWork(exec, w, limits), limits } : null };
    }
    case 'review':
    case 'recheck': {
      const findings = readHandover(w.worktree, 'findings.md');
      const contract = findings === null || names?.job == null ? null : contractCheckOf(findings, names.job);
      return {
        findingsExists: findings !== null,
        openFindings: findings === null ? null : parseOpenFindings(findings),
        findingsText: findings,
        ...(contract === null ? {} : { contract: { present: contract.present, problem: contract.problem } }),
      };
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

/**
 * A multi-repo job's build or fix: each repo's real diff in its own worktree against its own base commit and limits, the job's
 * changes being any repo's, and each repo's test command. The primary's limits stand for `size.limits`.
 */
async function gatherBuildCheck(exec: Exec, step: StepName, w: Workspace, limits: SizeLimits | null, multi: MultiCheck): Promise<StepCheck> {
  const changed = (await Promise.all(multi.repos.map((r) => hasChanges(exec, r.w)))).some((c) => c);
  const repoTests: RepoTests[] = multi.repos.map((r) => ({ repo: r.name, command: r.testCommand }));
  if (limits === null || !changed) {
    const sizeStop = step === 'build' && !changed && stoppedForSize(readHandover(w.worktree, 'summary.md'));
    return { hasChanges: changed, ...(sizeStop ? { sizeStop: true } : {}), size: null, repoTests };
  }
  const parts: RepoMeasure[] = [];
  for (const r of multi.repos) parts.push({ repo: r.name, limits: r.limits, measure: await measureWork(exec, r.w, r.limits) });
  const job: JobMeasure = jobMeasureOf(parts, multi.job);
  return { hasChanges: changed, size: { measure: jobTotalMeasure(job), limits, job }, repoTests };
}

/** The most of brief.md or plan.md copied into a handoff.md the app writes. */
const HANDOFF_COPY_MAX = 6000;

/** A markdown text without one `## <heading>` section (up to the next `## ` heading). */
export function withoutSection(md: string, heading: string): string {
  const out: string[] = [];
  let skipping = false;
  for (const line of md.split(/\r?\n/)) {
    if (/^##\s/.test(line)) skipping = new RegExp(`^##\\s+${heading}\\b`, 'i').test(line);
    if (!skipping) out.push(line);
  }
  return out.join('\n').trimEnd();
}

/** handoff.md's `## Branch`: where the work is, so proper dev can pick it up. Written by the app, never the agent. */
export function branchSection(branch: { name: string; sha: string | null } | null, repo: string | null): string {
  if (branch === null) return '## Branch\n\nNo work was started on a branch: there is nothing to keep, only this investigation.';
  return [
    '## Branch',
    '',
    `Repo: ${repo ?? 'the job\'s repo'}`,
    `Branch: ${branch.name}`,
    `Commit: ${branch.sha ?? 'not read'}`,
    '',
    'The work so far is committed on this branch in the repo\'s checkout, and kept. Nothing was pushed.',
  ].join('\n');
}

/**
 * Writes the job's handoff.md when it ended handed off: the agent's own (the `## Branch` section replaced by the app's
 * true one), or, when the agent wrote none (the size tripwire handed it off), one built from the brief, the plan, the
 * limit and the branch. Where in the code it lives, what is involved and a suggested approach come from the brief and plan.
 */
export function writeHandoff(folder: string, job: Job, branch: { name: string; sha: string | null } | null, repo: string | null): void {
  const section = branchSection(branch, repo);
  const existing = readHandover(folder, 'handoff.md');
  if (existing !== null) {
    writeFileSync(handoverPath(folder, 'handoff.md'), `${withoutSection(existing, 'Branch')}\n\n${section}\n`);
    return;
  }
  const outcome = job.outcome?.kind === 'handoff' ? job.outcome : null;
  const cut = (text: string | null): string => (text === null ? '' : text.length > HANDOFF_COPY_MAX ? `${text.slice(0, HANDOFF_COPY_MAX)}\n\n(cut here: the whole file is in the job's folder)` : text);
  const brief = readHandover(folder, 'brief.md');
  const plan = readHandover(folder, 'plan.md');
  const text = [
    `Summary: ${outcome?.summary ?? 'handed off'}`,
    `Limit: ${outcome?.limit ?? 'too big for ARIADNE'}`,
    '',
    '## Where',
    '',
    brief === null ? 'No brief was written.' : "From the brief (understand's notes on where this lives), below.",
    '',
    "## What's involved",
    '',
    cut(brief) || 'No brief was written.',
    '',
    '## Suggested approach',
    '',
    plan === null ? 'No plan was written: ARIADNE stopped before planning. Start from the brief.' : cut(plan),
    '',
    "## Why it's too big",
    '',
    outcome?.limit ?? 'It is past one of ARIADNE\'s size limits.',
    '',
    section,
    '',
  ].join('\n');
  writeFileSync(handoverPath(folder, 'handoff.md'), text);
}
