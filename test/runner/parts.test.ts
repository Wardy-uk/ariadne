import { describe, expect, it } from 'vitest';
import { createJob } from '../../src/core/job.js';
import { childEnv, parseEvent, stepArgs } from '../../src/runner/claude.js';
import type { Exec } from '../../src/runner/exec.js';
import { parseOpenFindings, parseVisibleChange } from '../../src/runner/handover.js';
import { hostOf, openPr, prBody, prTitle } from '../../src/runner/pr.js';
import { summarise } from '../../src/runner/approvals.js';

describe('handover files', () => {
  it('reads "Visible change" with or without markdown, the last line winning', () => {
    expect(parseVisibleChange('Visible change: yes')).toBe(true);
    expect(parseVisibleChange('**Visible change:** No\n')).toBe(false);
    expect(parseVisibleChange('Visible change: yes\n...\n- Visible change: no')).toBe(false);
    expect(parseVisibleChange('Nothing visible here')).toBeNull();
  });

  it('reads "Open findings" as a count, or null when it is missing', () => {
    expect(parseOpenFindings('1. x (open)\n\nOpen findings: 2')).toBe(2);
    expect(parseOpenFindings('**Open findings**: 0')).toBe(0);
    expect(parseOpenFindings('Open findings: two')).toBeNull();
  });
});

describe('claude runs', () => {
  it('starts a new session with its id chosen up front, or resumes one', () => {
    const base = { prompt: 'p', sessionId: 'S', settingsFile: 'f.json', strictMcp: true };
    const fresh = stepArgs({ ...base, resume: false });
    expect(fresh).toEqual(expect.arrayContaining(['-p', 'p', '--session-id', 'S', '--settings', 'f.json', '--strict-mcp-config']));
    expect(fresh).not.toContain('--resume');
    expect(stepArgs({ ...base, resume: true })).toEqual(expect.arrayContaining(['--resume', 'S']));
    expect(stepArgs({ ...base, resume: true, strictMcp: false })).not.toContain('--strict-mcp-config');
  });

  it('passes on no variable that would put claude on a key or another provider', () => {
    const env = childEnv({
      PATH: 'x',
      ANTHROPIC_API_KEY: 'k',
      ANTHROPIC_AUTH_TOKEN: 't',
      CLAUDE_CODE_OAUTH_TOKEN: 'o',
      CLAUDE_CODE_USE_BEDROCK: '1',
      CLAUDE_CODE_ENTRYPOINT: 'cli',
    });
    expect(env).toEqual({ PATH: 'x', CLAUDE_CODE_ENTRYPOINT: 'cli' });
  });

  it('reads the init and result events and ignores the rest', () => {
    expect(parseEvent('{"type":"system","subtype":"init","session_id":"S","apiKeySource":"none"}')).toEqual({
      type: 'init',
      sessionId: 'S',
      apiKeySource: 'none',
    });
    expect(
      parseEvent('{"type":"result","subtype":"success","is_error":false,"result":"ok","num_turns":3,"duration_ms":10,"total_cost_usd":0.2}'),
    ).toEqual({
      type: 'result',
      result: { subtype: 'success', isError: false, text: 'ok', numTurns: 3, durationMs: 10, costUsd: 0.2 },
    });
    expect(parseEvent('{"type":"assistant"}')).toBeNull();
    expect(parseEvent('not json')).toBeNull();
  });

  it('shows an approval as the tool and what it acts on', () => {
    expect(summarise('Bash', { command: 'npm test', description: 'run tests' })).toBe('Bash: npm test');
    expect(summarise('Write', { file_path: 'a.ts', content: '...' })).toBe('Write: a.ts');
  });
});

describe('PRs', () => {
  const job = createJob({ id: 'j', request: 'Fix the import\nMore detail', kind: 'ticket', ticketKey: 'ND-1', repoPath: '.', baseBranch: 'main' }, 'T');
  const w = { jobId: 'j', worktree: 'W', branch: 'work-loop/j', baseBranch: 'main', baseCommit: 'abc' };

  it('tells GitHub from Azure DevOps by the origin URL', () => {
    expect(hostOf('https://github.com/Wardy-uk/x.git')).toBe('github');
    expect(hostOf('git@github.com:Wardy-uk/x.git')).toBe('github');
    expect(hostOf('https://org@dev.azure.com/org/proj/_git/repo')).toBe('azure-devops');
    expect(hostOf('https://org.visualstudio.com/proj/_git/repo')).toBe('azure-devops');
    expect(hostOf('C:/scratch/remote.git')).toBeNull();
  });

  it('titles the PR with the ticket and the first line of the request', () => {
    expect(prTitle(job)).toBe('ND-1: Fix the import');
  });

  it('lists the open findings in the description only when Nick chose to open the PR with them', () => {
    expect(prBody(job, 0, 'Open findings: 0')).not.toContain('Open findings');
    const body = prBody(job, 2, '1. Null check missing (open)\n\nOpen findings: 2');
    expect(body).toContain('left 2 finding(s) open');
    expect(body).toContain('1. Null check missing (open)');
  });

  it('on GitHub, commits what is left, pushes the branch and opens the PR', async () => {
    const calls: string[] = [];
    const fake: Exec = async (file, args) => {
      calls.push([file, ...args].join(' '));
      if (args[0] === 'remote') return { code: 0, stdout: 'https://github.com/Wardy-uk/x.git\n', stderr: '' };
      if (args[0] === 'status') return { code: 0, stdout: ' M a.ts\n', stderr: '' };
      if (file === 'gh') return { code: 0, stdout: 'https://github.com/Wardy-uk/x/pull/7\n', stderr: '' };
      return { code: 0, stdout: '', stderr: '' };
    };
    expect(await openPr(fake, w, job, true, 0)).toBe('https://github.com/Wardy-uk/x/pull/7');
    expect(calls).toContain('git commit -m ND-1: Fix the import');
    expect(calls).toContain('git push -u origin work-loop/j');
    expect(calls.find((c) => c.startsWith('gh pr create'))).toContain('--head work-loop/j --base main');
  });

  it('does not push when carrying on from a branch already pushed', async () => {
    const calls: string[] = [];
    const fake: Exec = async (file, args) => {
      calls.push([file, ...args].join(' '));
      if (args[0] === 'remote') return { code: 0, stdout: 'https://github.com/Wardy-uk/x.git', stderr: '' };
      if (file === 'gh') return { code: 0, stdout: 'https://github.com/Wardy-uk/x/pull/8', stderr: '' };
      return { code: 0, stdout: '', stderr: '' };
    };
    await openPr(fake, w, job, false, 0);
    expect(calls.some((c) => c.startsWith('git push'))).toBe(false);
    expect(calls.some((c) => c.startsWith('git commit'))).toBe(false);
  });

  it('refuses a repo whose origin is neither GitHub nor Azure DevOps', async () => {
    const fake: Exec = async () => ({ code: 0, stdout: 'C:/scratch/remote.git', stderr: '' });
    await expect(openPr(fake, w, job, true, 0)).rejects.toThrow("can't tell GitHub from Azure DevOps");
  });
});

describe('permissions and repo settings', () => {
  it('writes an absolute Windows path in the POSIX form rules match against', async () => {
    const { absoluteRulePath } = await import('../../src/runner/permissions.js');
    expect(absoluteRulePath(String.raw`C:\Users\N\work-loop\worktrees\job-1`)).toBe('//c/Users/N/work-loop/worktrees/job-1');
    expect(absoluteRulePath('/home/n/job-1/')).toBe('//home/n/job-1');
  });

  it('asks before anything on the never-trust list in every step, and lets only builders run any command', async () => {
    const { stepPermissions } = await import('../../src/runner/permissions.js');
    const input = { jobWorktree: 'C:/w/job-1', reviewerAllow: ['Bash(npm test *)'] };
    for (const step of ['understand', 'plan', 'build', 'fix', 'review', 'recheck'] as const) {
      const p = stepPermissions(step, input);
      expect(p.ask).toEqual(expect.arrayContaining(['Bash(git push *)', 'Bash(rm *)', 'Bash(gh *)', 'Bash(az *)']));
      expect(p.allow.includes('Bash')).toBe(step === 'build' || step === 'fix');
    }
    const review = stepPermissions('review', input);
    expect(review.allow).toContain('Bash(npm test *)');
    expect(review.deny).toEqual(['Read(//c/w/job-1/**)', 'Edit(//c/w/job-1/**)']);
    expect(review.blockReadsOutsideWorkingDirectories).toBe(true);
  });

  it('finds a repo in repos.json whatever the slashes or case of its path', async () => {
    const { mkdtempSync, writeFileSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const { loadRepoConfig } = await import('../../src/runner/repos.js');
    const dir = mkdtempSync(join(tmpdir(), 'work-loop-repos-'));
    writeFileSync(join(dir, 'repos.json'), JSON.stringify({ 'C:/Users/NickW/Claude/nuero': { trunk: 'live' } }));
    const path = process.platform === 'win32' ? 'c:/users/nickw/claude/nuero/' : 'C:/Users/NickW/Claude/nuero';
    expect(loadRepoConfig(dir, path)).toEqual({ trunk: 'live' });
    expect(loadRepoConfig(dir, 'C:/elsewhere')).toEqual({});
  });
});
