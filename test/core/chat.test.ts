// The chat's pure parts: the tools it has, its command line, the masking, the snapshot and the conversation file.

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  CHAT_DENY,
  CHAT_RULES,
  CHAT_TOOLS,
  type ChatJob,
  FILE_MAX_CHARS,
  JOB_FILES,
  LINE_MAX,
  LOG_LINES,
  archiveName,
  chatArgs,
  chatSettings,
  dropKeyLike,
  isKeyLike,
  maskDeep,
  maskText,
  newConversation,
  parseConversation,
  snapshotOf,
  toolLine,
} from '../../src/core/chat.js';

const flag = (args: string[], name: string): string | undefined => args[args.indexOf(name) + 1];
const ARGS = { sessionId: '11111111-1111-4111-8111-111111111111', resume: false, model: 'sonnet', effort: 'medium' as const, settingsFile: 'C:/data/chat/settings.json' };

describe('the tools (done-when 7)', () => {
  it('are exactly Read, Grep and Glob', () => {
    expect([...CHAT_TOOLS]).toEqual(['Read', 'Grep', 'Glob']);
  });

  it('hold no name that could write, approve, merge, deploy, restart, touch Jira or delete', () => {
    const bad = /approve|merge|deploy|restart|jira|delete|clear|write|edit|bash|answer|start|push|send|create|remove|move|update/i;
    for (const tool of CHAT_TOOLS) expect(tool, tool).not.toMatch(bad);
  });

  it('refuses by name the writing and web tools and everything that asks or delegates', () => {
    for (const name of ['Bash', 'Edit', 'Write', 'NotebookEdit', 'WebFetch', 'WebSearch', 'Task', 'PowerShell', 'AskUserQuestion']) {
      expect(CHAT_DENY, name).toContain(name);
    }
    for (const tool of CHAT_TOOLS) expect(CHAT_DENY as readonly string[]).not.toContain(tool);
  });
});

describe('chatArgs', () => {
  it('starts a new session with --session-id and resumes with --resume, never both', () => {
    const fresh = chatArgs(ARGS);
    expect(flag(fresh, '--session-id')).toBe(ARGS.sessionId);
    expect(fresh).not.toContain('--resume');
    const again = chatArgs({ ...ARGS, resume: true });
    expect(flag(again, '--resume')).toBe(ARGS.sessionId);
    expect(again).not.toContain('--session-id');
  });

  it('allows exactly the three tools, refuses the rest, loads no plugin, settings or other MCP, and asks nothing', () => {
    const args = chatArgs(ARGS);
    expect(flag(args, '--tools')).toBe('Read,Grep,Glob');
    expect(flag(args, '--allowedTools')).toBe('Read,Grep,Glob');
    expect((flag(args, '--disallowedTools') ?? '').split(',')).toEqual([...CHAT_DENY]);
    expect(flag(args, '--setting-sources')).toBe('');
    expect(args).toContain('--strict-mcp-config');
    expect(args).toContain('--disable-slash-commands');
    expect(args).not.toContain('--plugin-dir');
    expect(flag(args, '--permission-mode')).toBe('dontAsk');
    expect(args).not.toContain('--dangerously-skip-permissions');
    expect(args).not.toContain('--add-dir');
    expect(args).not.toContain('--bare');
  });

  it("carries the model and effort it is given, and the rules as one line", () => {
    const args = chatArgs({ ...ARGS, model: 'opus', effort: 'high' });
    expect([flag(args, '--model'), flag(args, '--effort')]).toEqual(['opus', 'high']);
    expect(flag(args, '--append-system-prompt')).toBe(CHAT_RULES);
    expect(CHAT_RULES).not.toMatch(/\n/);
    expect(CHAT_RULES.length).toBeLessThan(2500);
  });

  it('writes a settings file that denies the same tools and keeps reads to its folder, allowing nothing', () => {
    const s = chatSettings();
    expect(s.permissions.deny).toEqual([...CHAT_DENY]);
    expect(s.permissions.blockReadsOutsideWorkingDirectories).toBe(true);
    expect(Object.keys(s.permissions).sort()).toEqual(['blockReadsOutsideWorkingDirectories', 'deny']);
    expect(Object.keys(s)).toEqual(['permissions']);
  });
});

describe('masking (done-when 6)', () => {
  it('hides secrets and masks contacts, and leaves ISO times alone', () => {
    const text = maskText(
      'at 2026-12-16T09:00:00.000Z token ghp_abcdefghijklmnopqrstuvwxyz0123456789, password=hunter2hunter2, Bearer abc123def456ghi789xyz, ' +
        'mail nick.example@example.invalid, call +44 7700 900123 or 0161 496 0000, on 2026-12-16',
    );
    expect(text).toContain('2026-12-16T09:00:00.000Z');
    expect(text).toContain('on 2026-12-16');
    expect(text).not.toMatch(/ghp_|hunter2|abc123def|example\.invalid|7700|496 0000/);
    expect(text).toContain('[hidden]');
    expect(text).toContain('[email]');
    expect(text.match(/\[phone\]/g)).toHaveLength(2);
  });

  it('masks every string of a value, however deep, and drops key-like names', () => {
    const value = { a: ['password=abc12345'], b: { note: 'mail x@y.invalid', apiKey: 'k', token: 't', Password: 'p', ticketKey: 'ND-1', nested: { client_secret: 's', ok: 'fine' } } };
    expect(maskDeep(value)).toEqual({ a: ['password=[hidden]'], b: { note: 'mail [email]', apiKey: 'k', token: 't', Password: 'p', ticketKey: 'ND-1', nested: { client_secret: 's', ok: 'fine' } } });
    expect(dropKeyLike(value)).toEqual({ a: ['password=abc12345'], b: { note: 'mail x@y.invalid', nested: { ok: 'fine' } } });
    for (const name of ['token', 'githubToken', 'secret', 'client_secret', 'password', 'dbPassword', 'apiKey', 'api_key', 'key', 'sshKey', 'credentials', 'connectionString', 'Authorization']) {
      expect(isKeyLike(name), name).toBe(true);
    }
    for (const name of ['name', 'path', 'trunk', 'setup', 'commands', 'space', 'owner', 'deploy', 'keepGoing']) {
      expect(isKeyLike(name), name).toBe(false);
    }
  });
});

describe('a very long line', () => {
  it('is cut and says so, so masking it takes no time', () => {
    const started = Date.now();
    const out = maskText(`before\n${'x'.repeat(60_000)}\nafter`);
    expect(Date.now() - started).toBeLessThan(1000);
    expect(out).toContain('[line cut]');
    expect(out.startsWith('before\n')).toBe(true);
    expect(out.endsWith('\nafter')).toBe(true);
    expect(out.length).toBeLessThan(LINE_MAX + 100);
  });
});

describe('the snapshot (done-when 5)', () => {
  const job: ChatJob = {
    id: 'job-1',
    title: 'Fix the greeting',
    kind: 'build',
    ticket: null,
    repo: 'neuro',
    stage: 'build',
    step: 'build',
    running: true,
    waits: [],
    stopped: null,
    closed: null,
    cleared: false,
    pr: null,
    deploy: null,
    now: 'Building',
    project: null,
    request: 'Fix it',
  };
  const input = {
    now: '2026-12-16T10:00:00.000Z',
    jobs: [job],
    projects: { projects: [{ name: 'P' }], errors: [] },
    runs: [],
    repos: { repos: [{ name: 'neuro', token: 'x' }] },
    feedback: null,
    logLines: ['one', 'two'],
    files: [
      { jobId: 'job-1', name: 'plan.md', text: 'the plan' },
      { jobId: 'job-1', name: 'secrets.txt', text: 'not a handover file' },
      { jobId: '../escape', name: 'plan.md', text: 'bad id' },
      { jobId: 'job-1', name: '../plan.md', text: 'bad name' },
    ],
  };

  it('has the files the chat is told of, and copies only a job\'s own handover files', () => {
    const files = snapshotOf(input);
    expect(files.map((f) => f.path)).toEqual(['about.txt', 'jobs.json', 'projects.json', 'runs.json', 'repos.json', 'feedback.json', 'log.txt', 'jobs/job-1/plan.md']);
    expect(files.find((f) => f.path === 'jobs/job-1/plan.md')?.text).toBe('the plan');
    expect(files.find((f) => f.path === 'repos.json')?.text).not.toMatch(/token/);
    expect(files.find((f) => f.path === 'feedback.json')?.text).toContain('no feedback.json');
    expect((JOB_FILES as readonly string[]).includes('secrets.txt')).toBe(false);
  });

  it('cuts a long file and keeps only the log tail', () => {
    const files = snapshotOf({ ...input, files: [{ jobId: 'job-1', name: 'plan.md', text: 'a line of the plan\n'.repeat(Math.ceil(FILE_MAX_CHARS / 10)) }], logLines: Array.from({ length: LOG_LINES * 3 }, (_, i) => `line ${i}`) });
    expect(files.find((f) => f.path === 'jobs/job-1/plan.md')?.text).toMatch(/\[cut/);
    const log = files.find((f) => f.path === 'log.txt')?.text ?? '';
    expect(log).toContain(`line ${LOG_LINES * 3 - 1}`);
    expect(log).not.toContain('line 0\n');
  });
});

describe('the conversation file (done-when 3, 4)', () => {
  it('reads what it wrote, and refuses what is not one', () => {
    const c = newConversation('s1', '2026-12-16T10:00:00.000Z');
    c.messages.push({ role: 'user', text: 'hi', at: c.startedAt }, { role: 'assistant', text: 'hello', at: c.startedAt, tools: ['Read: ./jobs.json'] });
    c.sessionStarted = true;
    expect(parseConversation(JSON.parse(JSON.stringify(c)))).toEqual(c);
    for (const bad of [null, 'x', {}, { sessionId: 's', startedAt: 'a', messages: [{ role: 'robot', text: 't', at: 'a' }] }, { sessionId: '', startedAt: 'a', messages: [] }]) {
      expect(parseConversation(bad)).toBeNull();
    }
  });

  it('names the filed copy by its time', () => {
    expect(archiveName('2026-12-16T10:30:05.123Z')).toBe('20261216-103005');
    expect(archiveName('2026-12-16T10:30:05Z')).toBe('20261216-103005');
  });

  it("shows a read as a short line, with the chat folder cut away and secrets hidden", () => {
    expect(toolLine('Read: C:\\Users\\x\\work-loop\\chat\\context\\jobs.json', 'C:\\Users\\x\\work-loop\\chat\\context')).toBe('Read: ./jobs.json');
    expect(toolLine('Grep: password=hunter2hunter2', 'C:/c')).toBe('Grep: password=[hidden]');
    expect(toolLine(`Grep: ${'a'.repeat(400)}`, 'C:/c').length).toBeLessThanOrEqual(160);
  });
});

describe('the chat code changes nothing but its own folder (done-when 8)', () => {
  /** The file's code with its comments taken out: a comment may name what the code must not call. */
  const code = (path: string): string =>
    readFileSync(resolve(path), 'utf8')
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .split('\n')
      .map((l) => l.replace(/(^|\s)\/\/.*$/, ''))
      .join('\n');
  const FORBIDDEN = ['answerApproval', 'dispatch', 'mergeNow', 'markMerged', 'restartNow', 'addPlanned', 'movePlanned', 'registerRepo', 'cloneRepo', 'saveModelSettings', 'twg', 'writeModelSettings', 'createProject', 'safeRemove', 'safe-remove'];

  for (const file of ['src/core/chat.ts', 'src/runner/chat.ts']) {
    it(`${file} calls none of the actions the cards, projects, repos and Options own`, () => {
      const text = code(file);
      for (const name of FORBIDDEN) expect(text, name).not.toContain(name);
      expect(text).not.toMatch(/\bProjects\b/);
      expect(text).not.toMatch(/\.start\(/);
      expect(text).not.toMatch(/\bRunner\b/);
      expect(text).not.toMatch(/jiraWrite|JiraWrite|comment create|workitem/i);
    });
  }

  it('core/chat.ts has no file access at all', () => {
    expect(code('src/core/chat.ts')).not.toMatch(/node:fs|node:child_process/);
  });

  it('runner/chat.ts writes, moves and removes only paths made by `under`, which refuses any outside <data>/chat/', () => {
    const text = code('src/runner/chat.ts');
    const calls = [...text.matchAll(/\b(writeFileSync|renameSync|mkdirSync|rmSync|appendFileSync|copyFileSync|cpSync|unlinkSync|rmdirSync)\(\s*(?:dirname\()?([\w.]+)/g)];
    expect(calls.length).toBeGreaterThan(5);
    const made = new Set([...text.matchAll(/const (\w+) = this\.under\(/g)].map((m) => m[1]));
    for (const [call, fn, name] of calls) {
      expect(made.has(name ?? ''), `${call} (${fn}) is not a path made by this.under()`).toBe(true);
    }
    expect(text).toMatch(/the chat only writes under/);
  });
});
