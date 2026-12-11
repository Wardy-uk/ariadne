// The app's own PR steps. GitHub or Azure DevOps is decided per repo from its origin URL.
// open-pr commits what the builder left uncommitted, pushes the branch and opens the PR.
// check-pr only reads: is the branch on the remote, and is a PR already open from it?

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Job } from '../core/job.js';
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

export function prTitle(job: Job): string {
  const first = job.request.split(/\r?\n/)[0]?.trim() ?? '';
  const title = job.ticketKey && !first.includes(job.ticketKey) ? `${job.ticketKey}: ${first}` : first;
  return title.slice(0, 200);
}

export function prBody(job: Job, openFindings: number, findings: string | null): string {
  const parts = [job.request.trim()];
  if (job.ticketKey) parts.push(`Ticket: ${job.ticketKey}`);
  if (openFindings > 0) {
    parts.push(
      `## Open findings\n\nThe review left ${openFindings} finding(s) open, and Nick chose to open the PR anyway. ` +
        `The reviewer's findings:\n\n${findings?.trim() ?? '(findings.md was missing)'}`,
    );
  }
  parts.push('Opened by the work-loop app.');
  return parts.join('\n\n');
}

/** Opens the PR and returns its URL. */
export async function openPr(exec: Exec, w: Workspace, job: Job, pushBranch: boolean, openFindings: number): Promise<string> {
  const host = await remoteHost(exec, w);
  const title = prTitle(job);
  await run(exec, 'git', ['add', '-A'], w.worktree);
  if ((await run(exec, 'git', ['status', '--porcelain'], w.worktree)) !== '') {
    await run(exec, 'git', ['commit', '-m', title], w.worktree);
  }
  if (pushBranch) await run(exec, 'git', ['push', '-u', 'origin', w.branch], w.worktree);
  const body = prBody(job, openFindings, readHandover(w.worktree, 'findings.md'));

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

interface AzPr {
  pullRequestId: number;
  repository: { webUrl: string };
}

function azPrUrl(pr: AzPr): string {
  return `${pr.repository.webUrl}/pullrequest/${pr.pullRequestId}`;
}

function az(exec: Exec, cwd: string, args: string[]): Promise<string> {
  return process.platform === 'win32' ? run(exec, 'cmd.exe', ['/d', '/c', 'az', ...args], cwd) : run(exec, 'az', args, cwd);
}
