import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { createJob } from '../../src/core/job.js';
import { childEnv, parseEvent, startClaude, stepArgs } from '../../src/runner/claude.js';
import type { Exec } from '../../src/runner/exec.js';
import { parseOpenFindings, parseTitle, parseVisibleChange } from '../../src/runner/handover.js';
import {
  azureMergeState,
  azurePrId,
  conflictFiles,
  githubMergeState,
  githubPrState,
  hostOf,
  mergePr,
  openPr,
  parseChecks,
  parseFindings,
  parseMergeTree,
  parseTests,
  prBody,
  prTitle,
  readChecks,
  readPrMerge,
  shorten,
} from '../../src/runner/pr.js';
import { summarise } from '../../src/runner/approvals.js';

describe('handover files', () => {
  it('reads "Visible change" with or without markdown, the last line winning', () => {
    expect(parseVisibleChange('Visible change: yes')).toBe(true);
    expect(parseVisibleChange('**Visible change:** No\n')).toBe(false);
    expect(parseVisibleChange('Visible change: yes\n...\n- Visible change: no')).toBe(false);
    expect(parseVisibleChange('Nothing visible here')).toBeNull();
  });

  it('reads the brief\'s "Title" and "Summary" lines, with or without markdown, the first winning', () => {
    const brief = '# Brief\n\n**Title:** Short card titles\n- Summary: `Cards show a short title, not the request`\n\n```\n  title: job.request,\n```\nVisible change: yes';
    expect(parseTitle(brief)).toEqual({ title: 'Short card titles', summary: 'Cards show a short title, not the request' });
    expect(parseTitle('# Brief: no title here\nVisible change: no')).toEqual({ title: null, summary: null });
    expect(parseTitle('Title:   \nSummary: x')).toEqual({ title: null, summary: 'x' });
    // A title written too long is still cut under 60, at a word.
    const long = parseTitle(`Title: ${'make the board cards short and tidy '.repeat(4)}`).title ?? '';
    expect(long.length).toBeLessThan(60);
    expect(long).toMatch(/\w…$/);
  });

  it('takes a bold label with nothing after it as missing, not as a title of "*"', () => {
    expect(parseTitle('**Title:**\nShort card titles\n\n**Summary:**\nCards show a short title\n\nVisible change: yes')).toEqual({
      title: null,
      summary: null,
    });
  });

  it('reads "Open findings" as a count, or null when it is missing', () => {
    expect(parseOpenFindings('1. x (open)\n\nOpen findings: 2')).toBe(2);
    expect(parseOpenFindings('**Open findings**: 0')).toBe(0);
    expect(parseOpenFindings('Open findings: two')).toBeNull();
  });
});

describe('claude runs', () => {
  it('starts a new session with its id chosen up front, or resumes one', () => {
    const base = { sessionId: 'S', settingsFile: 'f.json', strictMcp: true, pluginDir: 'M', model: 'sonnet', effort: 'high' as const };
    const fresh = stepArgs({ ...base, resume: false });
    expect(fresh).toEqual(expect.arrayContaining(['-p', '--session-id', 'S', '--settings', 'f.json', '--strict-mcp-config']));
    expect(fresh).not.toContain('--resume');
    // The prompt and the card's messages go in on stdin, and each comes back once a turn takes it in.
    expect(fresh.slice(fresh.indexOf('--input-format'), fresh.indexOf('--input-format') + 2)).toEqual(['--input-format', 'stream-json']);
    expect(fresh).toContain('--replay-user-messages');
    // Commands only through Bash, where the step rules and the never-trust list apply.
    expect(fresh.slice(fresh.indexOf('--disallowedTools'), fresh.indexOf('--disallowedTools') + 2)).toEqual([
      '--disallowedTools',
      'AskUserQuestion,PowerShell,mcp__ariadne__*',
    ]);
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
      CLAUDE_CODE_CHILD_SESSION: '1',
      CLAUDE_CODE_ENTRYPOINT: 'cli',
    });
    expect(env).toEqual({ PATH: 'x', CLAUDE_CODE_ENTRYPOINT: 'cli' });
  });

  it('reads the init and result events and ignores the rest', () => {
    expect(parseEvent('{"type":"system","subtype":"init","session_id":"S","apiKeySource":"none"}')).toEqual({
      type: 'init',
      init: { sessionId: 'S', apiKeySource: 'none', plugins: [], pluginErrors: [], model: null },
    });
    // The model claude says the run is on, whatever ~/.claude/settings.json named (a real init, 13 Dec 2026).
    expect(parseEvent('{"type":"system","subtype":"init","session_id":"S","apiKeySource":"none","model":"claude-sonnet-5-5"}')).toMatchObject({
      init: { model: 'claude-sonnet-5-5' },
    });
    const withPlugins =
      '{"type":"system","subtype":"init","session_id":"S","apiKeySource":"none","plugins":[{"name":"work-loop","path":"C:/m","source":"work-loop@inline"}],' +
      '"plugin_errors":[{"plugin":"inline[1]","type":"path-not-found","message":"Path not found: X"}]}';
    expect(parseEvent(withPlugins)).toMatchObject({
      init: { plugins: [{ name: 'work-loop', path: 'C:/m' }], pluginErrors: ['inline[1]: Path not found: X'] },
    });
    expect(
      parseEvent('{"type":"result","subtype":"success","is_error":false,"result":"ok","num_turns":3,"duration_ms":10,"total_cost_usd":0.2}'),
    ).toEqual({
      type: 'result',
      // No usage or modelUsage in that event: each is null, never 0 (src/runner/claude.ts, usageOf).
      result: {
        subtype: 'success', isError: false, text: 'ok', numTurns: 3, durationMs: 10, costUsd: 0.2,
        usage: { input: null, output: null, cacheCreation: null, cacheRead: null }, modelUsage: null,
      },
    });
    expect(parseEvent('{"type":"user","isReplay":true,"message":{"role":"user","content":"x"}}')).toEqual({ type: 'replay' });
    expect(parseEvent('{"type":"user","message":{"role":"user","content":[]}}')).toBeNull();
    expect(parseEvent('{"type":"assistant"}')).toBeNull();
    expect(parseEvent('not json')).toBeNull();
  });

  describe('a rate_limit_event', () => {
    // Recorded from a real `claude -p --output-format stream-json --verbose` run on 12 Dec 2026, ids blanked.
    const fixture = readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'rate-limit-event.jsonl'), 'utf8').trim();
    type Windows = Record<string, Record<string, unknown>>;
    const withWindows = (change: (w: Windows) => void): string => {
      const e = JSON.parse(fixture) as { rate_limit_info: { unifiedWindows: Windows } };
      change(e.rate_limit_info.unifiedWindows);
      return JSON.stringify(e);
    };

    it('reads the five_hour and seven_day windows of the recorded line', () => {
      expect(parseEvent(fixture)).toEqual({
        type: 'rate-limit',
        windows: [
          { key: 'five_hour', utilization: 0.96, resetsAt: 1797096000 },
          { key: 'seven_day', utilization: 0.49, resetsAt: 1797454800 },
        ],
      });
    });

    it('reads any other window too, ignores fields it does not know, and leaves out a window missing a number', () => {
      const line = withWindows((w) => {
        w.seven_day_opus = { utilization: 0.31, resetsAt: 1797400000, status: 'allowed', somethingNew: { a: 1 } };
        w.seven_day_sonnet = { utilization: 0.2, status: 'allowed' };
        w.five_hour = { ...w.five_hour, resetsAt: '1797096000' };
      });
      expect(parseEvent(line)).toEqual({
        type: 'rate-limit',
        windows: [
          { key: 'seven_day', utilization: 0.49, resetsAt: 1797454800 },
          { key: 'seven_day_opus', utilization: 0.31, resetsAt: 1797400000 },
        ],
      });
    });

    it('gives nothing, so the last reading stands, for an event with no readable window', () => {
      expect(parseEvent(withWindows((w) => {
        delete w.five_hour;
        delete w.seven_day;
      }))).toBeNull();
      expect(parseEvent(withWindows((w) => {
        w.five_hour = { utilization: null, resetsAt: 1 };
        delete w.seven_day;
      }))).toBeNull();
      expect(parseEvent('{"type":"rate_limit_event","rate_limit_info":{"status":"allowed"}}')).toBeNull();
      expect(parseEvent('{"type":"rate_limit_event"}')).toBeNull();
    });
  });

  it('shows an approval as the tool and what it acts on', () => {
    expect(summarise('Bash', { command: 'npm test', description: 'run tests' })).toBe('Bash: npm test');
    expect(summarise('Write', { file_path: 'a.ts', content: '...' })).toBe('Write: a.ts');
  });

  it("reads the step's tool calls from its event stream, one line each, for the safety check", () => {
    const line = JSON.stringify({
      type: 'assistant',
      message: {
        content: [
          { type: 'text', text: 'Reverting.' },
          { type: 'tool_use', name: 'Edit', input: { file_path: 'vesta/vite.config.js', old_string: 'a', new_string: 'b' } },
          { type: 'tool_use', name: 'Bash', input: { command: 'cp vesta/vite.config.js C:/tmp/b.js', description: 'Back up' } },
        ],
      },
    });
    expect(parseEvent(line)).toEqual({ type: 'tools', calls: ['Edit: vesta/vite.config.js', 'Bash: cp vesta/vite.config.js C:/tmp/b.js'] });
    expect(parseEvent(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'hi' }] } }))).toBeNull();
  });

  it('hears a sign of life for every event the step sends, whatever its kind', async () => {
    const lines = [
      JSON.stringify({ type: 'system', subtype: 'init', session_id: 'S', apiKeySource: 'none' }),
      'not json',
      JSON.stringify({ type: 'system', subtype: 'status' }),
      JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Bash', input: { command: 'npm test' } }] } }),
      JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'ok' }),
    ];
    const script = lines.map((l) => `console.log(${JSON.stringify(l)})`).join(';');
    const heard: string[] = [];
    const run = startClaude({ file: process.execPath, args: ['-e', script] }, [], {
      cwd: process.cwd(),
      env: process.env,
      prompt: 'go',
      onEvent: () => heard.push('event'),
      onInit: () => heard.push('init'),
      onTool: (call) => heard.push(call),
    });
    await run.done;
    // Four JSON events, each heard before what the runner does with it; the line that isn't JSON is no sign of life.
    expect(heard).toEqual(['event', 'init', 'event', 'event', 'Bash: npm test', 'event']);
  }, 15_000);

  it("puts the step's own words on the card", async () => {
    const { cardFor } = await import('../../src/runner/approvals.js');
    // job-c2a323's cards showed a bare command; Nick had to ask what each one was. Why it asks is the runner's (asking.ts).
    const revert = 'git checkout -- vesta/vite.config.js && rm -f C:/tmp/b.js';
    expect(cardFor('a1', 'Bash', { command: revert, description: 'Revert my vite.config.js change for VESTA' })).toEqual({
      id: 'a1',
      tool: 'Bash',
      summary: `Bash: ${revert}`,
      description: 'Revert my vite.config.js change for VESTA',
    });
    expect('description' in cardFor('a3', 'Bash', { command: 'msedge.exe --headless=new', description: '  ' })).toBe(false);
  });

  it("counts a job's cards by answer, and lists what ran without asking and why", async () => {
    const { tallyApprovals } = await import('../../src/runner/approvals.js');
    const tally = tallyApprovals([
      { summary: 'Bash: git push origin x', answer: 'allowed' },
      { summary: 'Bash: curl https://example.com', answer: 'denied' },
      { summary: 'Bash: ssh pi5', answer: 'denied: the job was closed' },
      { summary: 'Bash: rm -rf build', answer: 'ran without asking, because it only clears the build output.' },
      { summary: 'WebFetch: https://x', answer: 'timed out' },
      { summary: 'Bash: gh pr list', answer: null },
    ]);
    expect(tally).toBe(
      'cards shown: 5 (yes 1, no 2, timed out 1, waiting 1)\nran without asking: 1\n  Bash: rm -rf build -- because it only clears the build output.',
    );
  });

  it('shows the whole command on the card, however long', () => {
    // job-c2a323's card cut a build command at 200 characters and hid the junctions it made into the main checkout.
    const command = `set -e; rm -rf /c/tmp/vb; ${'cp -r a b; '.repeat(20)}cmd //c "mklink /J C:\\tmp\\vb\\node_modules C:\\repo\\node_modules"`;
    expect(summarise('Bash', { command })).toBe(`Bash: ${command}`);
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

  const SUMMARY = '# Capitalise each word of the name\n\nThe greeting now upper-cases the first letter of each word.\n';
  const DONE_WHEN = '# Done when\n\n1. `greet(\'ada lovelace\')` returns `Hello, Ada Lovelace!`.\n2. `npm test` passes.\n';
  const FIXED =
    '# Findings\n\n## 1. A hyphen starts a new word (cleared)\nCleared: the test passes.\nTest: greet.test.js\n\n' +
    '## Recheck\n\nTests: `npm test` 12 passed, 0 failed\nOpen findings: 0\n';

  it("titles the PR with the ticket and the builder's title from summary.md, under 70 characters", () => {
    expect(prTitle(job, SUMMARY)).toBe('ND-1: Capitalise each word of the name');
    // No summary: the request's first line, never the whole job text.
    expect(prTitle(job, null)).toBe('ND-1: Fix the import');
    const long = createJob({ ...job, ticketKey: null, request: `Make greet ${'capitalise each word of the name '.repeat(4)}` }, 'T');
    const title = prTitle(long, null);
    expect(title.length).toBeLessThan(70);
    expect(title).toMatch(/^Make greet capitalise each word .*[a-z]…$/);
    expect(shorten('a'.repeat(100))).toHaveLength(69);
  });

  it('builds the body from the summary, the done-when checks, the review and the test result', () => {
    const body = prBody(job, 0, { summary: SUMMARY, doneWhen: DONE_WHEN, findings: FIXED });
    expect(body.startsWith('The greeting now upper-cases the first letter of each word.')).toBe(true);
    expect(body).toContain('**Request:** Fix the import\n**Ticket:** ND-1');
    expect(body).toContain("## Done when\n\n1. `greet('ada lovelace')` returns `Hello, Ada Lovelace!`.\n2. `npm test` passes.");
    expect(body).toContain('## Review\n\nPassed the independent review. 1 finding(s) raised and fixed');
    expect(body).toContain('1. A hyphen starts a new word');
    expect(body).toContain('## Tests\n\n`npm test` 12 passed, 0 failed');
    expect(body).not.toMatch(/^# Done when/m);
    expect(body.endsWith('\n\nOpened by ARIADNE.')).toBe(true);
  });

  it('says so when there were no findings, and still opens when handover files are missing', () => {
    const clean = prBody(job, 0, { summary: SUMMARY, doneWhen: DONE_WHEN, findings: 'Tests: `npm test` 3 passed\nOpen findings: 0' });
    expect(clean).toContain('Passed the independent review with no findings.');
    const bare = prBody(job, 0, { summary: null, doneWhen: null, findings: null });
    expect(bare.startsWith('Fix the import\nMore detail\n\n**Ticket:** ND-1\n\n## Done when')).toBe(true);
    expect(bare).not.toContain('**Request:**');
    expect(bare).toContain('No review record');
    expect(bare).toContain('The review recorded no test run.');
  });

  it('lists the open findings in full only when Nick chose to open the PR with them', () => {
    const findings = '## 1. Null check missing (open)\nWhere: a.ts:3\n\nOpen findings: 1';
    const body = prBody(job, 1, { summary: SUMMARY, doneWhen: DONE_WHEN, findings });
    expect(body).toContain('**1 finding(s) left open.**');
    expect(body).toContain('Where: a.ts:3');
  });

  it("reads the findings' headings and the last test line", () => {
    const text = '## 1. First (cleared)\n### 2. Second (OPEN)\nTests: `npm test` 1 failed\n## Recheck\nTests: `npm test` 2 passed\n';
    expect(parseFindings(text)).toEqual([
      { number: 1, title: 'First', status: 'cleared' },
      { number: 2, title: 'Second', status: 'open' },
    ]);
    expect(parseTests(text)).toBe('`npm test` 2 passed');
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
    expect(await openPr(fake, w, job, true, 0)).toEqual({ prUrl: 'https://github.com/Wardy-uk/x/pull/7' });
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

describe("reading whether a PR can merge", () => {
  const w = { jobId: 'j', worktree: 'W', branch: 'work-loop/j', baseBranch: 'main', baseCommit: 'abc' };
  const GITHUB = 'https://github.com/Wardy-uk/x.git';
  const AZURE = 'https://org@dev.azure.com/org/proj/_git/repo';

  /** A fake host: answers the read and the local git calls, and records every call. */
  function host(origin: string, answer: object, mergeTree: { code: number; stdout: string } = { code: 1, stdout: 'f00d\na.txt\nsrc/b.ts\na.txt\n' }) {
    const calls: string[][] = [];
    const exec: Exec = async (file, args) => {
      calls.push([file, ...args]);
      if (args[0] === 'remote') return { code: 0, stdout: `${origin}\n`, stderr: '' };
      if (args[0] === 'merge-tree') return { ...mergeTree, stderr: '' };
      if (args[0] === 'rev-parse') return { code: 0, stdout: 'beef\n', stderr: '' };
      if (file === 'gh' || args.includes('az')) return { code: 0, stdout: JSON.stringify(answer), stderr: '' };
      return { code: 0, stdout: '', stderr: '' };
    };
    return { exec, calls };
  }

  it('maps GitHub: CONFLICTING conflicts, MERGEABLE merges, UNKNOWN is still being worked out', async () => {
    expect(githubMergeState({ mergeable: 'CONFLICTING', mergeStateStatus: 'DIRTY' })).toBe('conflicts');
    expect(githubMergeState({ mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN' })).toBe('mergeable');
    expect(githubMergeState({ mergeable: 'MERGEABLE', mergeStateStatus: 'BLOCKED' })).toBe('mergeable');
    expect(githubMergeState({ mergeable: 'UNKNOWN', mergeStateStatus: 'UNKNOWN' })).toBe('unknown');
    expect(githubMergeState({})).toBe('unknown');
    const { exec, calls } = host(GITHUB, { mergeable: 'CONFLICTING', mergeStateStatus: 'DIRTY' });
    expect(await readPrMerge(exec, w, 'https://github.com/Wardy-uk/x/pull/5')).toMatchObject({ state: 'conflicts', files: ['a.txt', 'src/b.ts'], locallyClean: false });
    expect(calls).toContainEqual(['gh', 'pr', 'view', 'https://github.com/Wardy-uk/x/pull/5', '--json', 'state,isDraft,mergeable,mergeStateStatus']);
    // The files come from an in-memory merge with a fresh fetch of the trunk.
    expect(calls).toContainEqual(['git', 'fetch', 'origin', '+refs/heads/main:refs/remotes/origin/main']);
    expect(calls).toContainEqual(['git', 'merge-tree', '--write-tree', '--name-only', '--no-messages', 'HEAD', 'refs/remotes/origin/main']);
    const unknown = host(GITHUB, { mergeable: 'UNKNOWN' });
    expect(await readPrMerge(unknown.exec, w, 'https://github.com/Wardy-uk/x/pull/5')).toMatchObject({ state: 'unknown', files: [] });
    expect(unknown.calls.some((c) => c[1] === 'merge-tree')).toBe(false);
  });

  it("maps Azure DevOps' mergeStatus, reading the PR by the id in its link", async () => {
    expect(azureMergeState({ mergeStatus: 'conflicts' })).toBe('conflicts');
    expect(azureMergeState({ mergeStatus: 'succeeded' })).toBe('mergeable');
    expect(azureMergeState({ mergeStatus: 'queued' })).toBe('unknown');
    expect(azureMergeState({ mergeStatus: 'notSet' })).toBe('unknown');
    expect(azureMergeState({})).toBe('unknown');
    expect(azurePrId('https://dev.azure.com/org/proj/_git/repo/pullrequest/4821')).toBe('4821');
    expect(azurePrId('https://dev.azure.com/org/proj/_git/repo/pullrequest/4821?_a=files')).toBe('4821');
    expect(azurePrId('https://dev.azure.com/org/proj/_git/repo')).toBeNull();
    const { exec, calls } = host(AZURE, { pullRequestId: 4821, mergeStatus: 'conflicts' });
    expect(await readPrMerge(exec, w, 'https://dev.azure.com/org/proj/_git/repo/pullrequest/4821')).toEqual({
      state: 'conflicts',
      files: ['a.txt', 'src/b.ts'],
      pr: 'open',
      checks: null,
      locallyClean: false,
    });
    const az = calls.find((c) => c.includes('az'));
    expect(az?.slice(az.indexOf('az'))).toEqual(['az', 'repos', 'pr', 'show', '--id', '4821', '--output', 'json']);
    const merges = host(AZURE, { mergeStatus: 'succeeded' });
    expect(await readPrMerge(merges.exec, w, 'https://dev.azure.com/org/proj/_git/repo/pullrequest/7')).toMatchObject({ state: 'mergeable', files: [] });
  });

  it('only reads: no push, no gh pr write, and no az repos pr command but show', async () => {
    for (const [origin, answer, url] of [
      [GITHUB, { mergeable: 'CONFLICTING' }, 'https://github.com/Wardy-uk/x/pull/5'],
      [AZURE, { mergeStatus: 'conflicts' }, 'https://dev.azure.com/org/proj/_git/repo/pullrequest/9'],
    ] as const) {
      const { exec, calls } = host(origin, answer);
      await readPrMerge(exec, w, url);
      for (const c of calls) {
        expect(c.slice(0, 2), c.join(' ')).not.toEqual(['git', 'push']);
        if (c[0] === 'git') expect(['remote', 'fetch', 'rev-parse', 'merge-tree'], c.join(' ')).toContain(c[1]);
        if (c[0] === 'gh') expect([['pr', 'view'], ['pr', 'checks']], c.join(' ')).toContainEqual(c.slice(1, 3));
        const az = c.indexOf('az');
        if (az !== -1) expect(c.slice(az + 1, az + 4), c.join(' ')).toEqual(['repos', 'pr', 'show']);
      }
    }
  });

  it('reads the conflicted files from merge-tree, and still reports the conflict, with no files, when merge-tree fails', async () => {
    expect(parseMergeTree('f00d\na.txt\nb/c.ts\n\nAuto-merging a.txt\n')).toEqual(['a.txt', 'b/c.ts']);
    expect(parseMergeTree('f00d\r\na.txt\r\na.txt\r\n')).toEqual(['a.txt']);
    expect(parseMergeTree('f00d\n')).toEqual([]);
    // Exit 128: an old git with no --write-tree, or a bad ref. The host's answer stands.
    const old = host(GITHUB, { mergeable: 'CONFLICTING' }, { code: 128, stdout: '' });
    await expect(readPrMerge(old.exec, w, 'https://github.com/Wardy-uk/x/pull/5')).resolves.toMatchObject({ state: 'conflicts', files: [], locallyClean: false });
    // A fetch that fails gives no files too.
    const offline: Exec = async (file, args, opts) => (args[0] === 'fetch' ? { code: 1, stdout: '', stderr: 'no network' } : old.exec(file, args, opts));
    await expect(readPrMerge(offline, w, 'https://github.com/Wardy-uk/x/pull/5')).resolves.toMatchObject({ state: 'conflicts', files: [], locallyClean: false });
  });

  it('lists only the files both sides changed, in a real repo', async () => {
    const { execFileSync } = await import('../helpers/proc.mjs');
    const { mkdtempSync, rmSync, writeFileSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const { exec: realExec } = await import('../../src/runner/exec.js');
    const root = mkdtempSync(join(tmpdir(), 'work-loop-merge-'));
    try {
      const repo = join(root, 'repo');
      const git = (...args: string[]) => execFileSync('git', args, { cwd: repo });
      execFileSync('git', ['init', '-q', '--bare', '-b', 'main', join(root, 'origin.git')]);
      execFileSync('git', ['init', '-q', '-b', 'main', repo]);
      git('config', 'user.email', 'test@example.invalid');
      git('config', 'user.name', 'Test');
      git('remote', 'add', 'origin', join(root, 'origin.git'));
      writeFileSync(join(repo, 'a.txt'), 'one\ntwo\nthree\n');
      git('add', '-A');
      git('commit', '-q', '-m', 'start');
      git('push', '-q', 'origin', 'main');
      git('checkout', '-q', '-b', 'work-loop/j');
      writeFileSync(join(repo, 'a.txt'), 'one\nTWO on the branch\nthree\n');
      writeFileSync(join(repo, 'branch-only.txt'), 'b\n');
      git('commit', '-q', '-am', 'branch');
      git('add', '-A');
      git('commit', '-q', '-m', 'branch file');
      git('checkout', '-q', 'main');
      writeFileSync(join(repo, 'a.txt'), 'one\nTWO on main\nthree\n');
      writeFileSync(join(repo, 'main-only.txt'), 'm\n');
      git('add', '-A');
      git('commit', '-q', '-m', 'main');
      git('push', '-q', 'origin', 'main');
      git('checkout', '-q', 'work-loop/j');
      expect(await conflictFiles(realExec, { ...w, worktree: repo })).toEqual(['a.txt']);
    } finally {
      rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
    // About fifteen git processes: past Vitest's 5 s default under a full run (5.7 s on Windows), likely slower on a CI runner.
  }, 30_000);
});

describe('merging a PR from ARIADNE', () => {
  const w = { jobId: 'j', worktree: 'W', branch: 'work-loop/j', baseBranch: 'main', baseCommit: 'abc' };
  const URL = 'https://github.com/Wardy-uk/x/pull/20';

  /** A fake gh: `gh pr view` answers `view`, `gh pr checks` answers `checks`; local git as for a clean or conflicting merge. */
  function gh(view: object, checks: { code: number; stdout: string; stderr?: string }, mergeTree = { code: 0, stdout: 'f00d\n' }) {
    const calls: string[][] = [];
    const exec: Exec = async (file, args) => {
      calls.push([file, ...args]);
      if (args[0] === 'remote') return { code: 0, stdout: 'https://github.com/Wardy-uk/x.git\n', stderr: '' };
      if (args[0] === 'merge-tree') return { ...mergeTree, stderr: '' };
      if (file === 'gh' && args[1] === 'view') return { code: 0, stdout: JSON.stringify(view), stderr: '' };
      if (file === 'gh' && args[1] === 'checks') return { stderr: '', ...checks };
      return { code: 0, stdout: '', stderr: '' };
    };
    return { exec, calls };
  }
  const OPEN = { state: 'OPEN', isDraft: false, mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN' };
  const rows = (...r: [string, string][]): string => JSON.stringify(r.map(([name, bucket]) => ({ name, bucket })));

  it("reads the PR's state: open, a draft, closed or merged", () => {
    expect(githubPrState({ state: 'OPEN', isDraft: false })).toBe('open');
    expect(githubPrState({ state: 'OPEN', isDraft: true })).toBe('draft');
    expect(githubPrState({ state: 'CLOSED' })).toBe('closed');
    expect(githubPrState({ state: 'MERGED' })).toBe('merged');
  });

  it('reads the required checks: passed (skipped counts), failed (cancelled counts), the rest still running', () => {
    expect(parseChecks(rows(['test', 'pass'], ['lint', 'skipping'], ['build', 'pending']))).toEqual({ total: 3, passed: 2, pending: ['build'], failed: [] });
    expect(parseChecks(rows(['test', 'fail'], ['e2e', 'cancel']))).toEqual({ total: 2, passed: 0, pending: [], failed: ['test', 'e2e'] });
    expect(parseChecks('[]')).toEqual({ total: 0, passed: 0, pending: [], failed: [] });
  });

  it('reads checks still running from gh exit 8, and no required checks (exit 1, saying so) as 0 of 0, passed (check 1)', async () => {
    const pending = gh(OPEN, { code: 8, stdout: rows(['test', 'pass'], ['typecheck', 'pass'], ['e2e', 'pending']) });
    expect(await readChecks(pending.exec, 'W', URL)).toEqual({ total: 3, passed: 2, pending: ['e2e'], failed: [] });
    expect(pending.calls).toContainEqual(['gh', 'pr', 'checks', '--required', '--json', 'name,bucket', '--', URL]);
    const none = gh(OPEN, { code: 1, stdout: '', stderr: "no required checks reported on the 'work-loop/j' branch" });
    expect(await readChecks(none.exec, 'W', URL)).toEqual({ total: 0, passed: 0, pending: [], failed: [] });
    const noCi = gh(OPEN, { code: 1, stdout: '', stderr: "no checks reported on the 'work-loop/j' branch" });
    expect(await readChecks(noCi.exec, 'W', URL)).toEqual({ total: 0, passed: 0, pending: [], failed: [] });
    const broken = gh(OPEN, { code: 1, stdout: '', stderr: 'HTTP 502' });
    await expect(readChecks(broken.exec, 'W', URL)).rejects.toThrow('gh pr checks failed: HTTP 502');
  });

  it('with no required checks, reads every check the PR has, so a red one is seen (a repo with no branch protection)', async () => {
    const calls: string[][] = [];
    const exec: Exec = async (file, args) => {
      calls.push([file, ...args]);
      if (args.includes('--required')) return { code: 1, stdout: '', stderr: "no required checks reported on the 'work-loop/j' branch" };
      return { code: 8, stdout: rows(['test (1)', 'pass'], ['test (2)', 'fail'], ['test (3)', 'pending']), stderr: '' };
    };
    expect(await readChecks(exec, 'W', URL)).toEqual({ total: 3, passed: 1, pending: ['test (3)'], failed: ['test (2)'] });
    expect(calls).toContainEqual(['gh', 'pr', 'checks', '--json', 'name,bucket', '--', URL]);
    const required = gh(OPEN, { code: 0, stdout: rows(['test', 'pass']) });
    await readChecks(required.exec, 'W', URL);
    expect(required.calls.filter((c) => c[2] === 'checks')).toHaveLength(1);
  });

  it('reads the PR, its state and its checks in one reading; an unreadable checks read leaves the merge state as read', async () => {
    const ok = gh(OPEN, { code: 0, stdout: rows(['test', 'pass']) });
    expect(await readPrMerge(ok.exec, w, URL)).toEqual({ state: 'mergeable', files: [], pr: 'open', checks: { total: 1, passed: 1, pending: [], failed: [] }, locallyClean: false });
    const broken = gh({ ...OPEN, isDraft: true }, { code: 1, stdout: '', stderr: 'HTTP 502' });
    expect(await readPrMerge(broken.exec, w, URL)).toMatchObject({ state: 'mergeable', pr: 'draft', checks: null });
    // A merged PR's checks aren't read.
    const merged = gh({ state: 'MERGED', mergeable: 'UNKNOWN' }, { code: 0, stdout: '[]' });
    expect(await readPrMerge(merged.exec, w, URL)).toMatchObject({ pr: 'merged', checks: null });
    expect(merged.calls.some((c) => c[0] === 'gh' && c[2] === 'checks')).toBe(false);
  });

  it("marks a CONFLICTING answer whose trunk merges in cleanly here as locally clean, so it is read again (check 4)", async () => {
    const stale = gh({ ...OPEN, mergeable: 'CONFLICTING', mergeStateStatus: 'DIRTY' }, { code: 0, stdout: '[]' });
    expect(await readPrMerge(stale.exec, w, URL)).toMatchObject({ state: 'conflicts', files: [], locallyClean: true });
    // A real conflict here, or no way to tell (merge-tree failed), is the host's conflict as before.
    const real = gh({ ...OPEN, mergeable: 'CONFLICTING' }, { code: 0, stdout: '[]' }, { code: 1, stdout: 'f00d\na.txt\n' });
    expect(await readPrMerge(real.exec, w, URL)).toMatchObject({ state: 'conflicts', files: ['a.txt'], locallyClean: false });
    const cant = gh({ ...OPEN, mergeable: 'CONFLICTING' }, { code: 0, stdout: '[]' }, { code: 128, stdout: '' });
    expect(await readPrMerge(cant.exec, w, URL)).toMatchObject({ state: 'conflicts', files: [], locallyClean: false });
  });

  it('merges with exactly `gh pr merge --merge -- <url>`: a merge commit, no branch delete, no admin, no auto (check 6)', async () => {
    const calls: string[][] = [];
    const exec: Exec = async (file, args) => {
      calls.push([file, ...args]);
      return { code: 0, stdout: '', stderr: '' };
    };
    await mergePr(exec, 'C:/r/x', URL);
    expect(calls).toEqual([['gh', 'pr', 'merge', '--merge', '--', URL]]);
  });

  it("throws gh's reason when the merge is refused, and never runs gh for a PR not on GitHub (checks 6, 10)", async () => {
    const calls: string[][] = [];
    const refuses: Exec = async (file, args) => {
      calls.push([file, ...args]);
      return { code: 1, stdout: '', stderr: 'X Pull request Wardy-uk/x#20 is not mergeable: the base branch policy prohibits the merge.\n' };
    };
    await expect(mergePr(refuses, undefined, URL)).rejects.toThrow('is not mergeable: the base branch policy prohibits the merge.');
    calls.length = 0;
    await expect(mergePr(refuses, undefined, 'https://dev.azure.com/org/proj/_git/repo/pullrequest/7')).rejects.toThrow('only GitHub PRs merge from ARIADNE');
    expect(calls).toEqual([]);
  });

  it('denies `gh pr merge` to every step, in a personal repo as in a business one (check 9)', async () => {
    const { stepPermissions } = await import('../../src/runner/permissions.js');
    const steps = ['understand', 'plan', 'build', 'review', 'fix', 'recheck', 'update', 'plan-phase'] as const;
    for (const step of steps) {
      for (const protectedTrunks of [null, ['main']]) {
        const p = stepPermissions(step, { jobWorktree: 'C:/w/job-1', commands: {}, protectedTrunks, request: '' });
        expect(p.deny, `${step}, ${protectedTrunks ? 'business' : 'personal'}`).toEqual(expect.arrayContaining(['Bash(gh pr merge *)', 'Bash(gh pr merge)']));
        // Once each, though the trunk guard names it too.
        expect(p.deny.filter((r) => r === 'Bash(gh pr merge *)')).toHaveLength(1);
      }
    }
  });
});

describe('permissions and repo settings', () => {
  it('writes an absolute Windows path in the POSIX form rules match against', async () => {
    const { absoluteRulePath } = await import('../../src/runner/permissions.js');
    expect(absoluteRulePath(String.raw`C:\Users\N\work-loop\worktrees\job-1`)).toBe('//c/Users/N/work-loop/worktrees/job-1');
    expect(absoluteRulePath('/home/n/job-1/')).toBe('//home/n/job-1');
  });

  it('asks before anything on the never-trust list in every step, and lets plan, build and fix run any command', async () => {
    const { stepPermissions } = await import('../../src/runner/permissions.js');
    const input = { jobWorktree: 'C:/w/job-1', commands: { test: 'npm test', typecheck: 'npx tsc --noEmit' }, protectedTrunks: null, request: '' };
    for (const step of ['understand', 'plan', 'build', 'fix', 'review', 'recheck'] as const) {
      const p = stepPermissions(step, input);
      expect(p.ask).toEqual(expect.arrayContaining(['Bash(git push *)', 'Bash(rm *)', 'Bash(gh *)', 'Bash(az *)']));
      // job-c2a323's plan step raised a card to screenshot its own mockup with headless Edge.
      expect(p.allow.includes('Bash')).toBe(step === 'plan' || step === 'build' || step === 'fix');
    }
    const review = stepPermissions('review', input);
    // The repo's own commands, exactly and with arguments; nothing else beyond reading.
    expect(review.allow).toEqual(
      expect.arrayContaining(['Bash(npm test)', 'Bash(npm test *)', 'Bash(npx tsc --noEmit)', 'Bash(npx tsc --noEmit *)']),
    );
    expect(review.allow.filter((r) => r.startsWith('Bash(') && !r.includes('git ')).every((r) => !r.includes('node'))).toBe(true);
    expect(review.deny).toEqual(['Read(//c/w/job-1/**)', 'Edit(//c/w/job-1/**)', 'Bash(gh pr merge *)', 'Bash(gh pr merge)']);
    expect(review.blockReadsOutsideWorkingDirectories).toBe(true);
  });

  it("lets a planning job read the brief's folder and the repos, edit none of them, and run no command without a card", async () => {
    const { stepPermissions } = await import('../../src/runner/permissions.js');
    const p = stepPermissions('plan-phase', {
      jobWorktree: 'C:/d/work/plan/job-1',
      commands: {},
      protectedTrunks: null,
      request: 'Plan a phase of ARIADNE from C:/vault/Projects/brief.md',
      readRepos: ['C:/r/ariadne', 'C:/vault/Projects'],
    });
    expect(p.allow).toEqual(expect.arrayContaining(['Read', 'Grep', 'Glob', 'Read(//c/r/ariadne/**)', 'Read(//c/vault/Projects/**)']));
    expect(p.deny).toEqual(['Edit(//c/r/ariadne/**)', 'Edit(//c/vault/Projects/**)', 'Bash(gh pr merge *)', 'Bash(gh pr merge)']);
    expect(p.allow).not.toContain('Bash');
    expect(p.allow.filter((r) => r.startsWith('Bash(')).every((r) => /^Bash\((git (status|diff|log|show|ls-files|rev-parse|blame|grep|describe|cat-file|branch --show-current)|ls|cat|head|tail|wc|grep|rg|pwd|echo|sort|uniq|diff|tree|which|file|stat|cut|basename|dirname|realpath|date)\b/.test(r))).toBe(true);
    expect(p.ask).toEqual(expect.arrayContaining(['Bash(git push *)', 'Bash(rm *)', 'Bash(gh *)', 'Bash(npm install *)']));
    expect(p.blockReadsOutsideWorkingDirectories).toBeUndefined();
  });

  it('gives understand a card for anything but reading: ssh, python3, and any twg command but a ticket read', async () => {
    const { stepPermissions } = await import('../../src/runner/permissions.js');
    const { isTicketRead } = await import('../../src/runner/approvals.js');
    const p = stepPermissions('understand', { jobWorktree: 'C:/w/job-1', commands: { test: 'npm test' }, protectedTrunks: null, request: 'Fix ND-905' });
    // A Bash rule matches the command itself (`Bash(x)`), or it and what follows a space (`Bash(x *)`), or any (`Bash`).
    const matches = (rules: string[], command: string): boolean =>
      rules.some((r) => {
        if (r === 'Bash') return true;
        const m = /^Bash\((.*)\)$/.exec(r);
        if (!m?.[1]) return false;
        const rule = m[1];
        return rule.endsWith(' *') ? command === rule.slice(0, -2) || command.startsWith(rule.slice(0, -1)) : command === rule;
      });
    const card = (command: string): boolean => matches(p.ask, command) ? !isTicketRead('Bash', { command }) : !matches(p.allow, command);
    for (const command of [
      'ssh pi-dev',
      'python3 -c "print(1)"',
      'npm test',
      'twg jira workitem edit ND-905 --summary x',
      'twg jira workitem transition ND-905 Done',
      'twg jira workitem comment create --issue-id ND-905 --body x',
      'twg api -X PUT /ex/jira/x/rest/api/3/issue/ND-905',
    ]) {
      expect(card(command), command).toBe(true);
    }
    for (const command of [
      'git log -5',
      'twg jira workitem get ND-905 --fields summary,issuelinks -o json --output-summary none',
      'twg jira workitem comment query --issue-id NT-12 --first 8 --order-by=-created -o json --output-summary none',
    ]) {
      expect(card(command), command).toBe(false);
    }
  });

  it('asks before any twg command in every step: a ticket read is answered by the app, not by a rule', async () => {
    const { stepPermissions } = await import('../../src/runner/permissions.js');
    const input = { jobWorktree: 'C:/w/job-1', commands: {}, protectedTrunks: null, request: '' };
    for (const step of ['understand', 'plan', 'build', 'fix', 'review', 'recheck'] as const) {
      expect(stepPermissions(step, input).ask).toContain('Bash(twg *)');
      expect(stepPermissions(step, input).allow.some((r) => r.startsWith('Bash(twg'))).toBe(false);
    }
  });

  it('answers a plain ticket read at once, and leaves any other twg command, or a read joined to another, to a card', async () => {
    const { isTicketRead } = await import('../../src/runner/approvals.js');
    for (const command of [
      'twg jira workitem get ND-905',
      'twg jira workitem get ND-905 --fields summary,status,issuelinks -o json',
      'twg jira workitem get ND-905 --fields summary,status,priority,assignee,issuelinks,description -o json --output-summary none',
      'twg jira workitem comment query --issue-id NT-12 --first 8 --order-by=-created -o json --output-summary none',
      // --issue-id anywhere among the flags, or with =.
      'twg jira workitem comment query --first 8 --order-by=-created --issue-id NT-12 -o json',
      'twg jira workitem comment query --issue-id=NT-12 --first 8',
      // Code search, for an investigation: read-only.
      'twg search-code search "scheduled report email" --max-results 10 -o json --output-summary none',
      'twg search-code file src/report.ts --repo members-hub',
      'twg help jira',
    ]) {
      expect(isTicketRead('Bash', { command }), command).toBe(true);
    }
    for (const command of [
      'twg jira workitem edit ND-905 --summary x',
      'twg jira workitem get ND-905 && twg jira workitem transition ND-905 Done',
      'twg jira workitem get ND-905; rm -rf x',
      'twg jira workitem get ND-905 | sh',
      'twg jira workitem get $(twg jira workitem edit ND-905)',
      'twg jira workitem get ND-905\ntwg jira workitem edit ND-905',
      'twg jira workitem get ND-905 > out.txt',
      'twg jira workitem getx ND-905',
      'twg jira workitem comment create --issue-id ND-905 --body x',
      'twg jira workitem comment query ND-905',
      'twg jira workitem comment query --issue-id ND-905 | sh',
      'twg jira workitem comment query --issue-id ND-905 && twg jira workitem comment delete --id 1 --issue-id ND-905',
      'twg jira workitem get --issue-id ND-905',
      'twg jira workitem comment query --first 8',
      'twg jira workitem comment query --issue-id ND-905x',
      'twg search-code search "$(rm -rf x)"',
      'twg search-code search report; rm -rf x',
    ]) {
      expect(isTicketRead('Bash', { command }), command).toBe(false);
    }
    expect(isTicketRead('PowerShell', { command: 'twg jira workitem get ND-905' })).toBe(false);
  });

  it("answers a GitHub search in Nick's two orgs at once, and leaves any other gh command, or a wider search, to a card", async () => {
    const { isGitHubSearch, GITHUB_ORGS } = await import('../../src/runner/approvals.js');
    expect([...GITHUB_ORGS]).toEqual(['Wardy-uk', 'PropertyTechnology']);
    for (const command of [
      'gh search code "leadpro-admin" --owner PropertyTechnology --owner Wardy-uk --json repository,path --limit 20',
      'gh search code "leadpro-admin" --owner PropertyTechnology --json repository,path --limit 20',
      'gh search code "leadpro-admin" --owner Wardy-uk --json repository,path --limit 20',
      'gh search repos leadpro-admin --owner PropertyTechnology --json fullName,url',
      'gh search repos leadpro admin --owner=propertytechnology,Wardy-uk -L 10',
      'gh search code "Node version" --owner PropertyTechnology --filename package.json --json repository,path,url',
    ]) {
      expect(isGitHubSearch('Bash', { command }), command).toBe(true);
    }
    for (const command of [
      // No owner, or one beyond the two orgs.
      'gh search code "leadpro-admin" --json repository,path',
      'gh search code "leadpro-admin" --owner someone-else',
      'gh search code "leadpro-admin" --owner PropertyTechnology --owner someone-else',
      'gh search code "leadpro-admin" --owner PropertyTechnology,someone-else',
      'gh search code "leadpro-admin" --owner PropertyTechnology --owner=Other',
      'gh search code "leadpro-admin" --owner PropertyTechnology "--owner=Other"',
      'gh search code "leadpro-admin" --owner',
      'gh search code "leadpro-admin" --owner=',
      // A qualifier in the words widens the search past the orgs.
      'gh search code "leadpro-admin owner:someone" --owner PropertyTechnology',
      'gh search code leadpro-admin org:someone --owner PropertyTechnology',
      'gh search code leadpro-admin repo:someone/x --owner PropertyTechnology',
      'gh search repos leadpro-admin user:someone --owner PropertyTechnology',
      // Another repo, the browser, or any flag not on the list.
      'gh search code "leadpro-admin" --owner PropertyTechnology --repo someone/x',
      'gh search code "leadpro-admin" --owner PropertyTechnology -R someone/x',
      'gh search code "leadpro-admin" --owner PropertyTechnology --web',
      'gh search code "leadpro-admin" --owner PropertyTechnology -w',
      'gh search repos leadpro-admin --owner PropertyTechnology --archived',
      // Any other gh command.
      'gh api search/code?q=x',
      'gh repo clone PropertyTechnology/leadpro-admin',
      'gh pr list',
      'gh search issues x --owner PropertyTechnology',
      'gh search codex x --owner PropertyTechnology',
      // Anything joined to a search.
      'gh search code x --owner PropertyTechnology; rm -rf x',
      'gh search code x --owner PropertyTechnology && gh pr merge 1',
      'gh search code x --owner PropertyTechnology | sh',
      'gh search code x --owner PropertyTechnology > out.txt',
      'gh search code "$(rm -rf x)" --owner PropertyTechnology',
      'gh search code `rm -rf x` --owner PropertyTechnology',
      'gh search code x --owner PropertyTechnology\ngh pr merge 1',
    ]) {
      expect(isGitHubSearch('Bash', { command }), command).toBe(false);
    }
    expect(isGitHubSearch('PowerShell', { command: 'gh search code "leadpro-admin" --owner PropertyTechnology' })).toBe(false);
  });

  it('allows a GitHub search with no card and no safety check, and still decides any other gh command', async () => {
    const { ApprovalServer } = await import('../../src/runner/approvals.js');
    const decided: string[] = [];
    const server = new ApprovalServer(
      {
        decide: async (_job, approval) => {
          decided.push(approval.summary);
          return { behavior: 'deny', message: 'decided' };
        },
        requested: () => 'no cards here',
        timedOut: () => undefined,
      },
      5_000,
    );
    const port = await server.listen();
    const post = async (command: string): Promise<unknown> => {
      const res = await fetch(`http://127.0.0.1:${port}/permission/job-1`, {
        method: 'POST',
        body: JSON.stringify({ tool_name: 'Bash', tool_input: { command } }),
      });
      return res.json();
    };
    try {
      for (const command of [
        'gh search code "leadpro-admin" --owner PropertyTechnology --owner Wardy-uk --json repository,path --limit 20',
        'gh search code "leadpro-admin" --owner PropertyTechnology --json repository,path --limit 20',
        'gh search repos leadpro-admin --owner PropertyTechnology --json fullName,url',
      ]) {
        expect(await post(command), command).toEqual({ behavior: 'allow' });
      }
      expect(decided).toEqual([]);
      expect(await post('gh pr list')).toEqual({ behavior: 'deny', message: 'decided' });
      expect(decided).toEqual(['Bash: gh pr list']);
    } finally {
      server.close();
    }
  });

  it('lets every step fetch the sites linked in the request, with or without www, and no other site', async () => {
    const { stepPermissions } = await import('../../src/runner/permissions.js');
    // job-c2a323's request: the model fetched the link and its https://www form at once, and each raised a card.
    const request =
      'floor plans here: http://rightmove.co.uk/house-prices/details/64b6cf7e?v=floorplan these are not my house; see also (https://Docs.Example.org/a/b).';
    for (const step of ['understand', 'plan', 'build', 'fix', 'review', 'recheck'] as const) {
      const p = stepPermissions(step, { jobWorktree: 'C:/w/job-1', commands: {}, protectedTrunks: null, request });
      expect(p.allow.filter((r) => r.startsWith('WebFetch')).sort()).toEqual([
        'WebFetch(domain:docs.example.org)',
        'WebFetch(domain:rightmove.co.uk)',
        'WebFetch(domain:www.docs.example.org)',
        'WebFetch(domain:www.rightmove.co.uk)',
      ]);
      const none = stepPermissions(step, { jobWorktree: 'C:/w/job-1', commands: {}, protectedTrunks: null, request: 'Fix nd-905, rightmove.co.uk is down' });
      expect(none.allow.some((r) => r.startsWith('WebFetch') || r.startsWith('WebSearch'))).toBe(false);
    }
    const www = stepPermissions('understand', { jobWorktree: 'C:/w/job-1', commands: {}, protectedTrunks: null, request: 'https://www.example.com/x' });
    expect(www.allow.filter((r) => r.startsWith('WebFetch')).sort()).toEqual(['WebFetch(domain:example.com)', 'WebFetch(domain:www.example.com)']);
  });

  it('refuses PR merges and approvals, policy bypasses and trunk pushes in a protected repo; asks for them otherwise, but a PR merge never', async () => {
    const { stepPermissions, NEVER_TRUST } = await import('../../src/runner/permissions.js');
    const steps = ['understand', 'plan', 'build', 'fix', 'review', 'recheck'] as const;
    const guarded = [
      'Bash(gh pr merge *)',
      'Bash(gh pr review *)',
      'Bash(az repos pr update *)',
      'Bash(az repos pr set-vote *)',
      'Bash(az repos policy *)',
      'Bash(git push * live)',
      'Bash(git push *:live)',
      'Bash(git push * +live *)',
      'mcp__*merge*',
    ];
    for (const step of steps) {
      const p = stepPermissions(step, { jobWorktree: 'C:/w/job-1', commands: {}, protectedTrunks: ['live'], request: '' });
      expect(p.deny).toEqual(expect.arrayContaining(guarded));
      // Deleting a branch and a force-push to any other branch still raise a card.
      expect(p.deny.some((r) => r.includes('branch -D') || r === 'Bash(git push *)')).toBe(false);
      const open = stepPermissions(step, { jobWorktree: 'C:/w/job-1', commands: {}, protectedTrunks: null, request: '' });
      // Merging a PR is Nick's in every repo (Merge in ARIADNE): denied to a step in a personal repo too, and nothing else is.
      expect(open.deny.filter((r) => r.includes('gh ') || r.includes('git push') || r.startsWith('mcp__'))).toEqual(['Bash(gh pr merge *)', 'Bash(gh pr merge)']);
      expect(open.ask).toEqual(expect.arrayContaining(['Bash(gh *)', 'Bash(az *)', 'Bash(git push *)']));
    }
    expect(NEVER_TRUST).toEqual(expect.arrayContaining(['Bash(gh *)', 'Bash(az *)', 'Bash(git push *)', 'Bash(git branch -D *)']));
  });

  it("gives Bring up to date fix's rules exactly, and guards the trunk in a protected repo", async () => {
    const { stepPermissions } = await import('../../src/runner/permissions.js');
    for (const protectedTrunks of [null, ['main']]) {
      const input = { jobWorktree: 'C:/w/job-1', commands: { test: 'npm test', typecheck: 'npm run typecheck' }, protectedTrunks, request: 'see https://example.com/x' };
      expect(stepPermissions('update', input)).toEqual(stepPermissions('fix', input));
    }
    const guarded = stepPermissions('update', { jobWorktree: 'C:/w/job-1', commands: {}, protectedTrunks: ['main'], request: '' });
    expect(guarded.deny).toEqual(expect.arrayContaining(['Bash(gh pr merge *)', 'Bash(git push * main)', 'Bash(git push *:main)', 'Bash(git push * +main *)']));
    // The merge and the push are the app's: a step's own fetch, merge or push still raises a card.
    expect(guarded.ask).toEqual(expect.arrayContaining(['Bash(git push *)', 'Bash(git merge *)', 'Bash(git fetch *)']));
  });

  it("gives a business repo both guardrails and a personal one neither, and treats an entry without them as business", async () => {
    const { guardrailsFor, guardrailsOf } = await import('../../src/runner/repos.js');
    expect(guardrailsFor('business')).toEqual({ protectTrunk: true, askOnStartup: true });
    expect(guardrailsFor('personal')).toEqual({ protectTrunk: false, askOnStartup: false });
    expect(guardrailsOf({})).toEqual({ protectTrunk: true, askOnStartup: true });
    expect(guardrailsOf({ protectTrunk: false })).toEqual({ protectTrunk: false, askOnStartup: true });
  });

  it("fills in the job's base commit, and lets reviewers run one test file with testFile", async () => {
    const { withBase, commandRules } = await import('../../src/runner/repos.js');
    const commands = withBase(
      { test: 'bash scripts/pidev/quick-test.sh <base>..HEAD', testFile: 'node backend/scripts/run-tests.js', build: 'npm run build' },
      'abc123',
    );
    expect(commands.test).toBe('bash scripts/pidev/quick-test.sh abc123..HEAD');
    expect(commands.build).toBe('npm run build');
    expect(commandRules(commands)).toEqual([
      'Bash(bash scripts/pidev/quick-test.sh abc123..HEAD)',
      'Bash(bash scripts/pidev/quick-test.sh abc123..HEAD *)',
      'Bash(node backend/scripts/run-tests.js)',
      'Bash(node backend/scripts/run-tests.js *)',
      'Bash(npm run build)',
      'Bash(npm run build *)',
    ]);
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

describe('the method plugin', () => {
  it('is loaded into every run with --plugin-dir', () => {
    const args = stepArgs({ sessionId: 'S', settingsFile: 'f.json', strictMcp: true, pluginDir: 'M', resume: false, model: 'sonnet', effort: 'high' });
    expect(args.slice(args.indexOf('--plugin-dir'), args.indexOf('--plugin-dir') + 2)).toEqual(['--plugin-dir', 'M']);
  });

  it("briefs fix, a fresh session, with the findings, done-when, the plan when there is one, the request and the diff (check 17)", async () => {
    const { stepPrompt } = await import('../../src/runner/prompts.js');
    const c = { request: 'Add a greeting', ticketKey: null, baseCommit: 'abc123', commands: { test: 'npm test' } };
    const withPlan = stepPrompt('fix', { ...c, hasPlan: true }, 'Fix it.', null);
    for (const part of ['The request: Add a greeting', 'fresh session', '`.work-loop/findings.md`', '`.work-loop/done-when.md`', '`.work-loop/plan.md`', '`git diff abc123`']) {
      expect(withPlan).toContain(part);
    }
    expect(stepPrompt('fix', c, null, null)).not.toContain('plan.md');
    // Only fix is briefed so: the build has its own history.
    expect(stepPrompt('build', { ...c, hasPlan: true }, null, null)).not.toContain('findings.md');
  });

  it("starts each prompt with the step's skill, then the job's context with the repo's commands", async () => {
    const { stepPrompt } = await import('../../src/runner/prompts.js');
    const c = { request: 'Add a greeting', ticketKey: 'ND-1', baseCommit: 'abc', commands: { test: 'npm test', lint: 'npm run lint' } };
    const prompt = stepPrompt('review', c, null, null);
    expect(prompt.split('\n')[0]).toBe('/work-loop:review');
    expect(prompt).toContain('The request: Add a greeting\nThe ticket: ND-1\nThe base commit: abc');
    expect(prompt).toContain("The repo's commands, run from the repo's root: test: `npm test`; lint: `npm run lint`.");
    expect(stepPrompt('build', { ...c, commands: {} }, null, null)).toContain('none are set for this repo');
    expect(stepPrompt('fix', c, 'Look at the import too', null)).toMatch(/\n\nMessage:\nLook at the import too$/);
  });

  it("names the GitHub orgs an investigation may search, and only in an investigation's prompt", async () => {
    const { stepPrompt } = await import('../../src/runner/prompts.js');
    const c = { request: 'Read ND-615', ticketKey: 'ND-615', baseCommit: 'abc', commands: { test: 'npm test' } };
    const line = 'GitHub, to search read-only with `gh search` (no card): the Wardy-uk and PropertyTechnology orgs.';
    for (const repos of [[], [{ name: 'hub', path: 'C:/r/hub' }]]) {
      expect(stepPrompt('understand', { ...c, investigate: { repos } }, null, null)).toContain(line);
    }
    for (const step of ['understand', 'build'] as const) {
      const prompt = stepPrompt(step, c, null, null);
      expect(prompt).not.toContain('Wardy-uk');
      expect(prompt).not.toContain('PropertyTechnology');
      expect(prompt).not.toContain('gh search');
    }
  });

  it("gives a planning job its project, brief and the known repos; for an existing project, its goal and planned ids", async () => {
    const { stepPrompt } = await import('../../src/runner/prompts.js');
    const c = { request: 'Plan a phase of ARIADNE from C:/vault/brief.md', ticketKey: null, baseCommit: '', commands: {} };
    const repos = [
      { name: 'ariadne', path: 'C:/r/ariadne' },
      { name: 'neuro', path: 'C:/r/neuro' },
    ];
    const fresh = stepPrompt('plan-phase', { ...c, planning: { project: 'ARIADNE', brief: 'C:/vault/brief.md', existing: null, repos } }, null, null);
    expect(fresh.split('\n')[0]).toBe('/work-loop:plan-phase');
    expect(fresh).toContain('The project: ARIADNE. It is new: give it a goal');
    expect(fresh).toContain('The brief: C:/vault/brief.md');
    expect(fresh).toContain('ariadne (C:/r/ariadne); neuro (C:/r/neuro)');
    expect(fresh).toContain('change no repo');
    expect(fresh).not.toContain('The base commit');

    const existing = { goal: 'Build the rest of itself', phases: [{ name: 'One', jobs: [{ id: 'B1', repo: 'ariadne', state: 'merged' }, { id: 'A1', repo: 'neuro', state: 'offered' }] }] };
    const more = stepPrompt('plan-phase', { ...c, planning: { project: 'ARIADNE', brief: 'C:/vault/brief.md', existing, repos } }, null, null);
    expect(more).toContain('The project: ARIADNE, which exists. Its goal: Build the rest of itself');
    expect(more).toContain("new ids mustn't reuse these");
    expect(more).toContain('- One: B1 (ariadne, merged); A1 (neuro, offered)');

    // A project New project made: it exists, with its goal, and this is its first phase.
    const first = stepPrompt('plan-phase', { ...c, planning: { project: 'Tally', brief: 'C:/vault/brief.md', existing: { goal: 'Track the money', phases: [] }, repos } }, null, null);
    expect(first).toContain('The project: Tally, which exists. Its goal: Track the money');
    expect(first).toContain('It has no phase yet: this is its first. Its goal is set, so plan.md needs none.');
    expect(first).not.toContain("new ids mustn't reuse these");
  });

  it('counts as loaded only from its own folder', async () => {
    const { methodNotLoaded } = await import('../../src/runner/prompts.js');
    const init = { sessionId: 'S', apiKeySource: 'none', pluginErrors: [], model: null };
    const dir = process.platform === 'win32' ? 'C:/app/method' : '/app/method';
    expect(methodNotLoaded({ ...init, plugins: [{ name: 'work-loop', path: dir }] }, dir)).toBeNull();
    expect(methodNotLoaded({ ...init, plugins: [{ name: 'work-loop', path: '/elsewhere' }] }, dir)).toContain('did not load');
    const failed = { ...init, plugins: [], pluginErrors: ['inline[0]: Path not found: X'] };
    expect(methodNotLoaded(failed, dir)).toBe(`the method plugin did not load from ${dir}: inline[0]: Path not found: X`);
  });
});
