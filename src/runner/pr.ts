// The app's own PR steps. GitHub or Azure DevOps is decided per repo from its origin URL.
// open-pr commits what the builder left uncommitted, pushes the branch and opens the PR.
// check-pr only reads: is the branch on the remote, and is a PR already open from it?

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type Job, isSha } from '../core/job.js';
import type { Workspace } from '../store/store.js';
import { type Exec, run } from './exec.js';
import { readHandover } from './handover.js';

export type PrHost = 'github' | 'azure-devops';

export function hostOf(remoteUrl: string): PrHost | null {
  if (/github\.com[/:]/i.test(remoteUrl)) return 'github';
  if (/dev\.azure\.com|\.visualstudio\.com/i.test(remoteUrl)) return 'azure-devops';
  return null;
}

async function remoteHost(exec: Exec, w: Workspace): Promise<PrHost> {
  const r = await exec('git', ['remote', 'get-url', 'origin'], { cwd: w.worktree });
  if (r.code !== 0) throw new Error('the repo has no origin remote to open a PR on');
  const host = hostOf(r.stdout.trim());
  if (host === null) throw new Error(`can't tell GitHub from Azure DevOps for origin ${r.stdout.trim()}`);
  return host;
}

/** The PR is built from the job's handover files. Any of them may be missing: the PR still opens. */
export interface PrHandover {
  /** The builder's summary.md: `# <title>`, then a few lines on what changed. */
  summary: string | null;
  doneWhen: string | null;
  findings: string | null;
}

/** GitHub cuts titles at 72; Nick's limit is under 70. */
export const TITLE_MAX = 69;

const firstLine = (text: string): string => text.split(/\r?\n/)[0]?.trim() ?? '';

/** `# <title>` from the top of summary.md, or null. */
function summaryTitle(summary: string | null): string | null {
  const m = /^\s*#\s+(.+?)\s*$/m.exec(summary ?? '');
  return m?.[1] ?? null;
}

/** Cuts at the last word that fits, with an ellipsis, so the title stays under 70 characters. */
export function shorten(text: string, max = TITLE_MAX): string {
  if (text.length <= max) return text;
  const cut = text.slice(0, max - 1);
  const space = cut.lastIndexOf(' ');
  return `${(space > max / 2 ? cut.slice(0, space) : cut).replace(/[\s,.;:-]+$/, '')}…`;
}

/** The ticket key, then the builder's title from summary.md, or else the request's first line. Under 70 characters. */
export function prTitle(job: Job, summary: string | null): string {
  const text = summaryTitle(summary) ?? firstLine(job.request);
  const title = job.ticketKey && !text.includes(job.ticketKey) ? `${job.ticketKey}: ${text}` : text;
  return shorten(title);
}

export interface Finding {
  number: number;
  title: string;
  status: 'open' | 'cleared';
}

/** The findings' headings, `## 1. <what is wrong> (open|cleared)`, as the method's review and recheck write them. */
export function parseFindings(findings: string): Finding[] {
  const out: Finding[] = [];
  for (const m of findings.matchAll(/^#{2,3}\s+(\d+)\.\s+(.+?)\s*\((open|cleared)\)\s*$/gim)) {
    out.push({ number: Number(m[1]), title: m[2] ?? '', status: (m[3] ?? '').toLowerCase() as Finding['status'] });
  }
  return out;
}

/** The reviewer's last `Tests: <command> <result>` line, or null. */
export function parseTests(findings: string): string | null {
  let last: string | null = null;
  for (const m of findings.matchAll(/^[\s*_>-]*tests[\s*_]*:[\s*_]*(.+?)\s*$/gim)) last = m[1] ?? null;
  return last;
}

/** Drops a leading `# Heading` line: the PR puts its own heading over each part. */
function withoutHeading(text: string): string {
  return text.trim().replace(/^#\s+.*(\r?\n)+/, '').trim();
}

function reviewSection(openFindings: number, findings: string | null): string {
  if (findings === null) return 'No review record (findings.md was missing).';
  const all = parseFindings(findings);
  const cleared = all.filter((f) => f.status === 'cleared');
  const lines: string[] = [];
  if (openFindings > 0) {
    lines.push(`**${openFindings} finding(s) left open.** Nick chose to open the PR anyway. The reviewer's findings:`);
    lines.push(findings.trim());
    return lines.join('\n\n');
  }
  if (all.length === 0) return 'Passed the independent review with no findings.';
  lines.push(`Passed the independent review. ${cleared.length} finding(s) raised and fixed, each cleared by a fresh reviewer:`);
  lines.push(cleared.map((f) => `${f.number}. ${f.title}`).join('\n'));
  return lines.join('\n\n');
}

export function prBody(job: Job, openFindings: number, h: PrHandover): string {
  const parts: string[] = [];
  // The builder's summary, with the request under it; with no summary, the request is the summary.
  parts.push(h.summary ? withoutHeading(h.summary) : job.request.trim());
  const meta = [...(h.summary ? [`**Request:** ${firstLine(job.request)}`] : [])];
  if (job.ticketKey) meta.push(`**Ticket:** ${job.ticketKey}`);
  if (meta.length > 0) parts.push(meta.join('\n'));
  parts.push(`## Done when\n\n${h.doneWhen ? withoutHeading(h.doneWhen) : 'done-when.md was missing.'}`);
  parts.push(`## Review\n\n${reviewSection(openFindings, h.findings)}`);
  const tests = h.findings === null ? null : parseTests(h.findings);
  parts.push(`## Tests\n\n${tests ?? 'The review recorded no test run.'}`);
  parts.push('Opened by ARIADNE.');
  return parts.join('\n\n');
}

/** Opens the PR and returns its URL. */
export async function openPr(exec: Exec, w: Workspace, job: Job, pushBranch: boolean, openFindings: number): Promise<string> {
  const host = await remoteHost(exec, w);
  const h: PrHandover = {
    summary: readHandover(w.worktree, 'summary.md'),
    doneWhen: readHandover(w.worktree, 'done-when.md'),
    findings: readHandover(w.worktree, 'findings.md'),
  };
  const title = prTitle(job, h.summary);
  await run(exec, 'git', ['add', '-A'], w.worktree);
  if ((await run(exec, 'git', ['status', '--porcelain'], w.worktree)) !== '') {
    await run(exec, 'git', ['commit', '-m', title], w.worktree);
  }
  if (pushBranch) await run(exec, 'git', ['push', '-u', 'origin', w.branch], w.worktree);
  const body = prBody(job, openFindings, h);

  if (host === 'github') {
    const out = await run(
      exec,
      'gh',
      ['pr', 'create', '--head', w.branch, '--base', w.baseBranch, '--title', title, '--body', body],
      w.worktree,
    );
    const url = out.split(/\r?\n/).reverse().find((l) => /^https?:\/\//.test(l.trim()));
    if (!url) throw new Error(`gh pr create gave no PR link: ${out.slice(0, 200)}`);
    return url.trim();
  }

  // Azure DevOps: az is a .cmd on Windows, so it runs through cmd. Title and description go in files
  // (az reads "@file" for any argument), so no text from the job is parsed by cmd.
  const dir = mkdtempSync(join(tmpdir(), 'work-loop-pr-'));
  try {
    writeFileSync(join(dir, 'title.txt'), title);
    writeFileSync(join(dir, 'description.md'), body);
    const out = await az(exec, w.worktree, [
      'repos', 'pr', 'create', '--source-branch', w.branch, '--target-branch', w.baseBranch,
      '--title', `@${join(dir, 'title.txt')}`, '--description', `@${join(dir, 'description.md')}`, '--output', 'json',
    ]);
    return azPrUrl(JSON.parse(out) as AzPr);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export async function checkPr(exec: Exec, w: Workspace): Promise<{ branchPushed: boolean; prUrl: string | null }> {
  const host = await remoteHost(exec, w);
  const heads = await run(exec, 'git', ['ls-remote', '--heads', 'origin', w.branch], w.worktree);
  const branchPushed = heads !== '';
  if (!branchPushed) return { branchPushed, prUrl: null };
  if (host === 'github') {
    const out = await run(exec, 'gh', ['pr', 'list', '--head', w.branch, '--state', 'open', '--json', 'url'], w.worktree);
    const prs = JSON.parse(out || '[]') as { url: string }[];
    return { branchPushed, prUrl: prs[0]?.url ?? null };
  }
  const out = await az(exec, w.worktree, ['repos', 'pr', 'list', '--source-branch', w.branch, '--status', 'active', '--output', 'json']);
  const prs = JSON.parse(out || '[]') as AzPr[];
  return { branchPushed, prUrl: prs[0] ? azPrUrl(prs[0]) : null };
}

/**
 * Whether a PR has merged, and its merge commit: `gh pr view <url> --json state,mergeCommit`. GitHub only (Azure DevOps
 * PRs aren't read yet). Throws with why when gh fails, or a merged PR gives no merge commit.
 */
export async function prMergeState(exec: Exec, cwd: string | undefined, url: string): Promise<{ merged: boolean; sha: string | null }> {
  if (hostOf(url) !== 'github') throw new Error(`only GitHub PRs can be read for their merge, not ${url}`);
  // `--` so a URL can never be read as an option.
  const out = await run(exec, 'gh', ['pr', 'view', '--json', 'state,mergeCommit', '--', url], cwd);
  const pr = JSON.parse(out || '{}') as { state?: unknown; mergeCommit?: { oid?: unknown } | null };
  if (pr.state !== 'MERGED') return { merged: false, sha: null };
  const sha = pr.mergeCommit?.oid;
  if (typeof sha !== 'string' || !isSha(sha)) throw new Error(`gh says ${url} is merged, but gives no merge commit`);
  return { merged: true, sha };
}

/** The merge commit of a merged PR, or why it can't be read. */
export async function mergeShaOf(exec: Exec, cwd: string | undefined, url: string): Promise<string> {
  const state = await prMergeState(exec, cwd, url);
  if (!state.merged || state.sha === null) throw new Error(`${url} isn't merged on GitHub yet, so there is no merge commit to deploy`);
  return state.sha;
}

interface AzPr {
  pullRequestId: number;
  repository: { webUrl: string };
}

function azPrUrl(pr: AzPr): string {
  return `${pr.repository.webUrl}/pullrequest/${pr.pullRequestId}`;
}

/** az is a .cmd on Windows, so it runs through cmd. Nothing cmd treats specially may reach its arguments. */
export function az(exec: Exec, cwd: string, args: string[]): Promise<string> {
  return process.platform === 'win32' ? run(exec, 'cmd.exe', ['/d', '/c', 'az', ...args], cwd) : run(exec, 'az', args, cwd);
}
