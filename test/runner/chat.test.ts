// The chat's turns, end to end with the fake claude (fake-claude.mjs): the saved conversation, New chat, the snapshot
// it reads and what is kept out of it, the command line, the run record and the refusals.

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { boardOf, modelTagsOf } from '../../src/app/board.js';
import { todayCostOf } from '../../src/app/options.js';
import { type Job, createJob } from '../../src/core/job.js';
import { MODEL_DEFAULTS, type ModelSettings } from '../../src/core/models.js';
import { CHAT_DENY, CHAT_RULES, CHAT_TOOLS } from '../../src/core/chat.js';
import { Chat, type ChatOptions } from '../../src/runner/chat.js';
import { exec } from '../../src/runner/exec.js';
import { Store } from '../../src/store/store.js';

vi.setConfig({ testTimeout: 30_000 });

const FAKE = resolve('test/runner/fake-claude.mjs');
const AT = '2026-12-16T10:00:00.000Z';

let root: string;
let data: string;
let state: string;
let store: Store;
let chats: Chat[];
/** What a job's handover files hold, by `<job id>/<name>`. */
let jobFiles: Record<string, string>;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'chat-test-'));
  data = join(root, 'data');
  state = join(root, 'fake');
  mkdirSync(data, { recursive: true });
  mkdirSync(state, { recursive: true });
  store = new Store(join(root, 'jobs.sqlite'));
  chats = [];
  jobFiles = {};
});

afterEach(() => {
  for (const c of chats) c.stop();
  store.close();
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

function makeChat(script: Record<string, object[]> = {}, over: Partial<ChatOptions> = {}): Chat {
  const chat = new Chat({
    dataDir: data,
    store,
    claude: () => ({ file: process.execPath, args: [FAKE], version: '9.9.9' }),
    exec,
    env: { ...process.env, FAKE_STATE: state, FAKE_SCRIPT: JSON.stringify(script) },
    modelSettings: () => MODEL_DEFAULTS,
    projects: () => ({ projects: [], errors: [] }),
    jobFile: (job, name) => jobFiles[`${job.id}/${name}`] ?? null,
    ...over,
  });
  chats.push(chat);
  return chat;
}

interface Logged {
  step: string;
  sessionId: string;
  resume: boolean;
  argv: string[];
  prompt: string;
  cwd: string;
  model: string | null;
  effort: string | null;
  pluginDir: string | null;
}

function runsLog(): Logged[] {
  const file = join(state, 'runs.log');
  if (!existsSync(file)) return [];
  return readFileSync(file, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l) as Logged);
}

const flag = (args: string[], name: string): string | undefined => args[args.indexOf(name) + 1];
const chatFolder = (): string => join(data, 'chat');
const conversationFile = (): string => join(chatFolder(), 'conversation.json');

function snapshotFiles(): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (dir: string, prefix: string): void => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      if (e.isDirectory()) walk(join(dir, e.name), `${prefix}${e.name}/`);
      else out[`${prefix}${e.name}`] = readFileSync(join(dir, e.name), 'utf8');
    }
  };
  walk(join(chatFolder(), 'context'), '');
  return out;
}

const job = (over: Partial<Job> = {}): Job => ({ ...createJob({ id: 'job-1', request: 'Read nd-905 and fix it', kind: 'build', repoPath: 'C:/repos/neuro', baseBranch: 'main' }, AT), ...over });

describe('a turn (done-when 2)', () => {
  it('shows the reply, the reads as lines, and starts a new session on the first turn', async () => {
    const chat = makeChat({
      chat: [{ tools: [{ name: 'Read', input: { file_path: join(chatFolder(), 'context', 'jobs.json') } }, { name: 'Grep', input: { pattern: 'ND-905' } }], reply: 'Job 1 is running.' }],
    });
    expect(await chat.send('what is running?')).toBeNull();
    const view = chat.view();
    expect(view.busy).toBe(false);
    expect(view.error).toBeNull();
    expect(view.messages.map((m) => [m.role, m.text])).toEqual([
      ['user', 'what is running?'],
      ['assistant', 'Job 1 is running.'],
    ]);
    expect(view.messages[1]?.tools).toEqual(['Read: ./jobs.json', 'Grep: ND-905']);
    const [run] = runsLog();
    expect(run?.resume).toBe(false);
    expect(run?.argv).toContain('--session-id');
    expect(run?.prompt).toBe('what is running?');
  });

  it('refuses a second Send while a turn runs, and starts no second process', async () => {
    const chat = makeChat({ chat: [{ sleepMs: 800, reply: 'slow answer' }] });
    const first = chat.send('first question');
    expect(chat.view().busy).toBe(true);
    const refused = await chat.send('second question');
    expect(refused).toMatch(/still coming/);
    await first;
    expect(runsLog()).toHaveLength(1);
    expect(chat.view().messages.map((m) => m.text)).toEqual(['first question', 'slow answer']);
    expect(await chat.send('   ')).toMatch(/Type a message/);
  });
});

describe('kept between sessions (done-when 3)', () => {
  it('writes conversation.json, and a new Chat over the same folder loads it and resumes the same session', async () => {
    const first = makeChat({ chat: [{ reply: 'one' }, { reply: 'two' }] });
    await first.send('hello');
    expect(existsSync(conversationFile())).toBe(true);
    const saved = JSON.parse(readFileSync(conversationFile(), 'utf8')) as { sessionId: string; messages: { text: string }[] };
    expect(saved.messages.map((m) => m.text)).toEqual(['hello', 'one']);

    // The app restarts: another Chat on the same data folder.
    const second = makeChat({ chat: [{ reply: 'one' }, { reply: 'two' }] });
    expect(second.view().messages.map((m) => m.text)).toEqual(['hello', 'one']);
    await second.send('and again');
    const runs = runsLog();
    expect(runs).toHaveLength(2);
    expect(runs[0]?.argv).toContain('--session-id');
    expect(runs[1]?.resume).toBe(true);
    expect(runs[1]?.sessionId).toBe(saved.sessionId);
    expect(flag(runs[1]?.argv ?? [], '--resume')).toBe(saved.sessionId);
    expect(runs[1]?.argv).not.toContain('--session-id');
    expect(second.view().messages.map((m) => m.text)).toEqual(['hello', 'one', 'and again', 'two']);
  });

  it('carries on in a new session, saying so, when claude no longer has the old one', async () => {
    const chat = makeChat({ chat: [{ reply: 'one' }, { reply: 'two' }] });
    await chat.send('hello');
    rmSync(join(state, 'sessions'), { recursive: true, force: true });
    await chat.send('still there?');
    const runs = runsLog();
    // First resume (refused: no such session), then the same message on a new session id.
    expect(runs.map((r) => r.resume)).toEqual([false, true, false]);
    expect(runs[2]?.sessionId).not.toBe(runs[0]?.sessionId);
    const messages = chat.view().messages;
    expect(messages.some((m) => m.role === 'note' && /new session/i.test(m.text))).toBe(true);
    expect(messages[messages.length - 1]?.role).toBe('assistant');
    expect(chat.view().error).toBeNull();
  });
});

describe('New chat (done-when 4)', () => {
  it('files the conversation under old/ and starts an empty one on a new session id', async () => {
    const chat = makeChat({ chat: [{ reply: 'one' }, { reply: 'two' }] });
    await chat.send('hello');
    const before = JSON.parse(readFileSync(conversationFile(), 'utf8')) as { sessionId: string };

    expect(chat.newChat()).toBeNull();
    expect(chat.view().messages).toEqual([]);
    const old = readdirSync(join(chatFolder(), 'old'));
    expect(old).toHaveLength(1);
    expect(old[0]).toMatch(/^\d{8}-\d{6}\.json$/);
    const filed = JSON.parse(readFileSync(join(chatFolder(), 'old', old[0] as string), 'utf8')) as { sessionId: string; messages: { text: string }[] };
    expect(filed.sessionId).toBe(before.sessionId);
    expect(filed.messages.map((m) => m.text)).toEqual(['hello', 'one']);
    expect(existsSync(conversationFile())).toBe(false);

    await chat.send('fresh start');
    const runs = runsLog();
    const last = runs[runs.length - 1];
    expect(last?.argv).toContain('--session-id');
    expect(last?.argv).not.toContain('--resume');
    expect(last?.sessionId).not.toBe(before.sessionId);
    expect(chat.view().messages.map((m) => m.text)).toEqual(['fresh start', 'two']);
  });

  it('is refused while a reply is coming, and does nothing on an empty chat', async () => {
    const chat = makeChat({ chat: [{ sleepMs: 500 }] });
    expect(chat.newChat()).toBeNull();
    expect(existsSync(join(chatFolder(), 'old'))).toBe(false);
    const turn = chat.send('hello');
    expect(chat.newChat()).toMatch(/still coming/);
    await turn;
  });
});

describe('the snapshot (done-when 5)', () => {
  it('holds jobs, projects, runs, repos.json, feedback.json, a log tail and a job\'s files', async () => {
    store.saveJob(job({ title: 'ND-905 · Fix the greeting' }));
    store.endRun(store.startRun('job-1', 'build', 'S1', AT), AT, 'finished', { costUsd: 0.5 });
    jobFiles['job-1/plan.md'] = '# Plan\nChange greeting.ts only.\n';
    jobFiles['job-1/brief.md'] = '# Brief\nThe greeting is wrong.\n';
    writeFileSync(join(data, 'repos.json'), JSON.stringify({ repos: [{ name: 'neuro', path: 'C:/repos/neuro', trunk: 'main' }] }));
    writeFileSync(join(data, 'feedback.json'), JSON.stringify({ space: 'ND', owner: 'someone' }));
    mkdirSync(join(data, 'logs'), { recursive: true });
    writeFileSync(join(data, 'logs', 'relaunch.log'), 'old line\nrelauncher started: the marker line\n');
    const chat = makeChat({ chat: [{ reply: 'ok' }] }, { projects: () => ({ projects: [{ name: 'Chat project', goal: 'A goal', phases: [] }], errors: [] }) });
    await chat.send('hello');

    const files = snapshotFiles();
    expect(Object.keys(files).sort()).toEqual(['about.txt', 'feedback.json', 'jobs.json', 'jobs/job-1/brief.md', 'jobs/job-1/plan.md', 'log.txt', 'projects.json', 'repos.json', 'runs.json']);
    const jobs = JSON.parse(files['jobs.json'] as string) as { id: string; title: string; step: string | null; repo: string }[];
    expect(jobs[0]).toMatchObject({ id: 'job-1', title: 'ND-905 · Fix the greeting', repo: 'neuro' });
    expect(files['projects.json']).toContain('Chat project');
    expect(files['repos.json']).toContain('"neuro"');
    expect(files['feedback.json']).toContain('"ND"');
    expect(files['log.txt']).toContain('the marker line');
    expect(files['jobs/job-1/plan.md']).toContain('Change greeting.ts only.');
    expect(files['jobs/job-1/brief.md']).toContain('The greeting is wrong.');
    expect(JSON.parse(files['runs.json'] as string)).toMatchObject([{ job: 'job-1', step: 'build', outcome: 'finished', costUsd: 0.5 }]);
  });

  it('is rewritten from the state as it is before each turn', async () => {
    const chat = makeChat({ chat: [{ reply: 'a' }, { reply: 'b' }] });
    await chat.send('one');
    expect(snapshotFiles()['jobs.json']).toBe('[]\n');
    store.saveJob(job({ title: 'A new job' }));
    await chat.send('two');
    expect(snapshotFiles()['jobs.json']).toContain('A new job');
  });
});

describe('what is kept out (done-when 6)', () => {
  const TOKEN = 'ghp_abcdefghijklmnopqrstuvwxyz0123456789';
  const PASSWORD = 'hunter2hunter2';
  const BEARER = 'abc123def456ghi789xyz';
  const EMAIL = 'nick.example@example.invalid';
  const PHONE = '+44 7700 900123';
  const KEYVALUE = 'sk-live-0123456789abcdefghij';
  const PLANTED = [TOKEN, PASSWORD, BEARER, EMAIL, PHONE, '7700 900123'];

  it('masks a log line, a findings file and a job title, and drops key-like fields of repos.json and feedback.json', async () => {
    store.saveJob(job({ title: `Call ${EMAIL} on ${PHONE}`, request: `Use password=${PASSWORD} for the db` }));
    jobFiles['job-1/findings.md'] = `# Findings\ntoken=${TOKEN}\nAuthorization: Bearer ${BEARER}\nContact ${EMAIL}, ${PHONE}\n`;
    mkdirSync(join(data, 'logs'), { recursive: true });
    writeFileSync(join(data, 'logs', 'app.log'), `2026-12-16T09:00:00Z failed with token ${TOKEN} password=${PASSWORD} Bearer ${BEARER} for ${EMAIL} ${PHONE}\n`);
    writeFileSync(join(data, 'repos.json'), JSON.stringify({ repos: [{ name: 'neuro', path: 'C:/r', trunk: 'main', token: TOKEN, deploy: { apiKey: KEYVALUE, secret: PASSWORD, host: 'pi' } }] }));
    writeFileSync(join(data, 'feedback.json'), JSON.stringify({ space: 'ND', owner: 'x', password: PASSWORD, secret: TOKEN }));
    const chat = makeChat({ chat: [{ reply: `Echo: ${TOKEN} password=${PASSWORD} ${EMAIL} ${PHONE} Bearer ${BEARER}` }] });
    await chat.send(`please note my token ${TOKEN} and email ${EMAIL}`);

    const files = snapshotFiles();
    for (const [name, text] of Object.entries(files)) {
      for (const secret of [...PLANTED, KEYVALUE]) expect(text.includes(secret), `${name} holds ${secret}`).toBe(false);
    }
    expect(files['log.txt']).toContain('[hidden]');
    expect(files['log.txt']).toContain('[email]');
    expect(files['log.txt']).toContain('[phone]');
    // A time stays whole: the phone pattern doesn't take a date.
    expect(files['log.txt']).toContain('2026-12-16T09:00:00Z');
    expect(files['jobs/job-1/findings.md']).toContain('[hidden]');
    expect(files['jobs.json']).toContain('[email]');
    // Key-like fields are not copied at all, name or value; the plain fields beside them are.
    for (const name of ['repos.json', 'feedback.json']) expect(files[name]).not.toMatch(/token|secret|password|apiKey/i);
    expect(files['repos.json']).toContain('"host": "pi"');
    expect(files['feedback.json']).toContain('"space": "ND"');

    // Nothing kept holds one either: not the conversation file, though the reply echoed them and the user typed two.
    const saved = readFileSync(conversationFile(), 'utf8');
    for (const secret of PLANTED) expect(saved.includes(secret), `conversation.json holds ${secret}`).toBe(false);
    expect(saved).toContain('[hidden]');
    // And what claude was sent was the masked message.
    const [run] = runsLog();
    expect(run?.prompt).not.toContain(TOKEN);
    expect(run?.prompt).not.toContain(EMAIL);
  });

  it('does not put a planted secret in the run record or the tool lines either', async () => {
    const chat = makeChat({ chat: [{ tools: [{ name: 'Grep', input: { pattern: `password=${PASSWORD}` } }], reply: 'done' }] });
    await chat.send('look');
    expect(JSON.stringify(chat.view())).not.toContain(PASSWORD);
  });
});

describe('the command line and what the chat can reach (done-when 7, 9)', () => {
  it('runs in the snapshot folder with exactly Read, Grep and Glob, the rest refused, no plugin, one mcp config', async () => {
    const chat = makeChat({ chat: [{}] });
    await chat.send('hi');
    const [run] = runsLog();
    const argv = run?.argv ?? [];
    expect(realpathSync(run?.cwd ?? '')).toBe(realpathSync(join(chatFolder(), 'context')));
    expect(flag(argv, '--tools')).toBe('Read,Grep,Glob');
    expect(flag(argv, '--allowedTools')).toBe('Read,Grep,Glob');
    const denied = (flag(argv, '--disallowedTools') ?? '').split(',');
    for (const name of ['Bash', 'Edit', 'Write', 'NotebookEdit', 'WebFetch', 'WebSearch', 'Task', 'PowerShell', 'AskUserQuestion']) expect(denied).toContain(name);
    expect(argv).toContain('--strict-mcp-config');
    expect(argv).toContain('--disable-slash-commands');
    expect(argv).not.toContain('--plugin-dir');
    expect(run?.pluginDir).toBeNull();
    expect(flag(argv, '--setting-sources')).toBe('');
    expect(flag(argv, '--permission-mode')).toBe('dontAsk');
    expect(flag(argv, '--append-system-prompt')).toBe(CHAT_RULES);
    const settings = JSON.parse(readFileSync(flag(argv, '--settings') as string, 'utf8')) as { permissions: { deny: string[]; blockReadsOutsideWorkingDirectories: boolean; allow?: string[] } };
    expect(settings.permissions.deny).toEqual([...CHAT_DENY]);
    expect(settings.permissions.blockReadsOutsideWorkingDirectories).toBe(true);
    expect(settings.permissions.allow).toBeUndefined();
    expect(CHAT_TOOLS).toEqual(['Read', 'Grep', 'Glob']);
  });

  it('leaves the repo and the projects folder byte-identical when asked for a code change', async () => {
    const repo = join(root, 'repo');
    mkdirSync(repo);
    writeFileSync(join(repo, 'greeting.ts'), 'export const hi = "hello";\n');
    mkdirSync(join(data, 'projects'), { recursive: true });
    writeFileSync(join(data, 'projects', 'p.json'), JSON.stringify({ name: 'P', goal: 'g', phases: [] }));
    writeFileSync(join(data, 'repos.json'), JSON.stringify({ repos: [{ name: 'r', path: repo }] }));
    const digest = (): string => {
      const h = createHash('sha256');
      for (const f of [join(repo, 'greeting.ts'), join(data, 'projects', 'p.json'), join(data, 'repos.json')]) h.update(readFileSync(f));
      return h.digest('hex');
    };
    const before = digest();
    const chat = makeChat({ chat: [{ reply: 'I cannot change code here.' }] });
    await chat.send('Change the greeting in greeting.ts to "hi there" and add it to the project');
    expect(digest()).toBe(before);
    expect(readdirSync(join(data, 'projects'))).toEqual(['p.json']);
    // The system prompt tells it: no edits, and adding a planned job is not available yet.
    expect(CHAT_RULES).toMatch(/edit nothing/);
    expect(CHAT_RULES).toMatch(/not available in the chat yet/);
  });
});

describe('writes stay under <data>/chat/ (done-when 8)', () => {
  it('writes nothing else in the data folder: its own files only', async () => {
    const chat = makeChat({ chat: [{ reply: 'x' }] });
    await chat.send('hi');
    expect(readdirSync(data).sort()).toEqual(['chat']);
    expect(readdirSync(chatFolder()).sort()).toEqual(['context', 'conversation.json', 'settings.json']);
  });
});

describe('model and effort follow Options (done-when 10)', () => {
  it('passes the chat row on the command line and in the run record', async () => {
    const settings: ModelSettings = { ...MODEL_DEFAULTS, chat: { model: 'opus', effort: 'high' } };
    const chat = makeChat({ chat: [{}] }, { modelSettings: () => settings });
    await chat.send('hi');
    const [run] = runsLog();
    expect(flag(run?.argv ?? [], '--model')).toBe('opus');
    expect(flag(run?.argv ?? [], '--effort')).toBe('high');
    const [saved] = store.runsFor('chat');
    expect([saved?.model, saved?.effort]).toEqual(['opus', 'high']);
  });

  it('is sonnet, medium with no settings, and reads the settings again each turn', async () => {
    let current: ModelSettings = MODEL_DEFAULTS;
    const chat = makeChat({ chat: [{}] }, { modelSettings: () => current });
    await chat.send('one');
    current = { ...MODEL_DEFAULTS, chat: { model: 'fable', effort: 'low' } };
    await chat.send('two');
    const runs = runsLog();
    expect([flag(runs[0]?.argv ?? [], '--model'), flag(runs[0]?.argv ?? [], '--effort')]).toEqual(['sonnet', 'medium']);
    expect([flag(runs[1]?.argv ?? [], '--model'), flag(runs[1]?.argv ?? [], '--effort')]).toEqual(['fable', 'low']);
  });
});

describe('the run record (done-when 11)', () => {
  it('saves each turn as a finished run of step chat with its cost, counted in Today, on no job card', async () => {
    store.saveJob(job());
    const chat = makeChat({ chat: [{ cost: 0.02 }, { cost: 0.05 }] });
    await chat.send('one');
    await chat.send('two');
    const runs = store.runsFor('chat');
    expect(runs.map((r) => [r.step, r.outcome, r.model, r.effort, r.apiKeySource])).toEqual([
      ['chat', 'finished', 'sonnet', 'medium', 'none'],
      ['chat', 'finished', 'sonnet', 'medium', 'none'],
    ]);
    expect(runs[0]?.claudeVersion).toBe('9.9.9');
    // The fake's cost is the session's total so far, as claude's is: Today counts each turn's own share.
    expect(runs.map((r) => r.costUsd)).toEqual([0.02, 0.05]);
    expect(todayCostOf(runs, '2000-01-01T00:00:00.000Z')).toBeCloseTo(0.05, 5);
    // Not attached to any job: no card, no tag, and the job's own runs are unchanged.
    const jobs = store.allJobs();
    expect(store.runsFor('job-1')).toEqual([]);
    expect(Object.keys(modelTagsOf(jobs, store.latestModelRuns(), MODEL_DEFAULTS))).not.toContain('chat');
    const columns = boardOf(jobs, Date.now());
    expect(JSON.stringify(columns)).not.toContain('"chat"');
  });
});

describe('claude missing or signed out (done-when 12)', () => {
  it('says so in the chat and keeps the conversation as it was, apart from the message', async () => {
    const chat = makeChat({}, { claude: () => null });
    expect(await chat.send('hello')).toBeNull();
    const view = chat.view();
    expect(view.error).toMatch(/claude isn't installed/);
    expect(view.messages.map((m) => m.role)).toEqual(['user']);
    expect(runsLog()).toEqual([]);
    expect(store.runsFor('chat')).toEqual([]);
    // The next Send clears the old reason.
    const again = makeChat({ chat: [{ reply: 'fine' }] });
    await again.send('and now');
    expect(again.view().error).toBeNull();
  });

  it('is refused by the sign-in check: no process is started for the turn', async () => {
    writeFileSync(join(state, 'auth'), 'signed-out');
    const chat = makeChat({ chat: [{ reply: 'never' }] });
    await chat.send('hello');
    const view = chat.view();
    expect(view.error).toMatch(/not a claude\.ai subscription/);
    expect(view.error).toMatch(/Setup/);
    expect(view.messages.map((m) => m.role)).toEqual(['user']);
    expect(runsLog()).toEqual([]);
    expect(store.runsFor('chat')).toEqual([]);
  });

  it('shows why a turn failed, keeps the conversation, and records the run as failed', async () => {
    const chat = makeChat({ chat: [{ fail: 'the model refused' }] });
    await chat.send('hello');
    expect(chat.view().error).toMatch(/the model refused/);
    expect(chat.view().messages.map((m) => m.role)).toEqual(['user']);
    expect(store.runsFor('chat').map((r) => r.outcome)).toEqual(['failed']);
  });
});
