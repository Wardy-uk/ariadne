// Feedback to Jira through a fake twg: sent with no card, kept and retried, capped for agents, never anything but the
// five commands it may run.

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  DEFAULT_FEEDBACK_SETTINGS,
  FEEDBACK_LABEL,
  WAITS_FOR_TOMORROW,
  defaultFeedbackSettings,
  parseFeedbackSettings,
} from '../../src/core/feedback.js';
import { type FrictionNote, type Job, createJob } from '../../src/core/job.js';
import type { Exec } from '../../src/runner/exec.js';
import {
  FEEDBACK_COMMANDS,
  Feedback,
  type FeedbackOptions,
  TWG_MISSING,
  TWG_SIGNED_OUT,
  readFeedbackSettings,
  staleShots,
} from '../../src/runner/feedback.js';
import { Store } from '../../src/store/store.js';

interface Call {
  route: string;
  args: string[];
  /** The description or comment file's text, read while the call ran. */
  file: string | null;
  flag: (name: string) => string | undefined;
}

type Reply = unknown | Error;

/** Every twg call any test here made: check 12 holds them to the five commands. */
const everyCall: Call[] = [];

/** A fake twg: a route is the command's words before its first flag, less `jira`, e.g. `workitem create`. */
function fakeTwg(routes: Record<string, (c: Call, n: number) => Reply> = {}, before?: (c: Call) => void) {
  const calls: Call[] = [];
  const counts = new Map<string, number>();
  const defaults: Record<string, (c: Call, n: number) => Reply> = {
    'user get': (c) => ({ data: { accountId: c.args[2] === 'o@example.test' ? 'acc-1' : c.args[2] === DEFAULT_FEEDBACK_SETTINGS.owner ? 'acc-default' : 'acc-2' } }),
    'workitem query': () => ({ data: { issues: [] } }),
    'workitem create': (c, n) => ({ data: { key: `${c.flag('--space') ?? 'XY'}-${100 + n}` } }),
    'workitem comment create': () => ({ data: { id: '7' } }),
    'workitem attachment upload': () => ({ data: {} }),
  };
  const exec: Exec = async (file, args) => {
    expect(file).toBe('twg');
    expect(args.slice(-4)).toEqual(['-o', 'json', '--output-summary', 'none']);
    const first = args.findIndex((a) => a.startsWith('-'));
    const words = args.slice(0, first).filter((w) => w !== 'jira' && !/@|^acc-|^o-|^\d+:/.test(w));
    const route = words.join(' ');
    const flag = (name: string): string | undefined => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
    const textFile = flag('--description-file') ?? flag('--body-file');
    const call: Call = { route, args, file: textFile && existsSync(textFile) ? readFileSync(textFile, 'utf8') : null, flag };
    calls.push(call);
    everyCall.push(call);
    before?.(call);
    const n = (counts.get(route) ?? 0) + 1;
    counts.set(route, n);
    const handler = routes[route] ?? defaults[route];
    const reply = handler ? handler(call, n) : new Error(`no route ${route}`);
    if (reply instanceof Error) return { code: 1, stdout: '', stderr: reply.message };
    return { code: 0, stdout: JSON.stringify(reply), stderr: '' };
  };
  return { exec, calls };
}

let dir: string;
let store: Store;
let clock: Date;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'work-loop-feedback-'));
  store = new Store(join(dir, 'jobs.sqlite'));
  clock = new Date(2026, 11, 13, 10, 0, 0);
  settings({ space: 'XY', owner: 'o@example.test' });
});

afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

function settings(s: object | null): void {
  const file = join(dir, 'feedback.json');
  if (s === null) rmSync(file, { force: true });
  else writeFileSync(file, JSON.stringify(s));
}

function feedback(exec: Exec, over: Partial<FeedbackOptions> = {}): Feedback {
  return new Feedback({ store, dataDir: dir, copy: 'laptop-1', version: '9.9.9', exec, now: () => clock, ...over });
}

const person = { type: 'bug' as const, text: 'The Merge button stayed grey.\nI expected it to merge.', version: '1.2.3', screen: 'job' as const, jobId: 'job-abc123', screenshotId: null, screenshot: null };

function jobWith(id: string, friction: FrictionNote[] | undefined, title: string | null = 'Fix the thing'): Job {
  const job = { ...createJob({ id, request: 'do it', kind: 'build', ticketKey: null, repoPath: 'C:/r/x', baseBranch: 'main' }, clock.toISOString()), title };
  return friction === undefined ? job : { ...job, friction };
}

describe('Send from the form (check 1)', () => {
  it('creates one work item with no card: space, summary with the type, label, assignee from user get, and the context', async () => {
    const twg = fakeTwg();
    const job = jobWith('job-abc123', undefined);
    store.saveJob(job);
    const r = await feedback(twg.exec).submit(person);
    expect(r).toEqual({ key: 'XY-101', commented: false });
    const creates = twg.calls.filter((c) => c.route === 'workitem create');
    expect(creates).toHaveLength(1);
    const c = creates[0] as Call;
    expect(c.flag('--space')).toBe('XY');
    expect(c.flag('--summary')).toBe('[Bug] The Merge button stayed grey.');
    expect(c.flag('--labels')).toContain(FEEDBACK_LABEL);
    expect(c.flag('--assignee')).toBe('acc-1');
    expect(c.flag('--type')).toBe('Task');
    expect(c.flag('--description-format')).toBe('plain');
    for (const s of ['1.2.3', 'Screen: job', 'job-abc123', 'Type: Bug', 'I expected it to merge.']) expect(c.file).toContain(s);
    // The owner was looked up by twg, with the setting as written.
    expect(twg.calls.find((x) => x.route === 'user get')?.args.slice(0, 3)).toEqual(['user', 'get', 'o@example.test']);
    // No card, no approval, and no job's Jira writes touched.
    expect(store.approvalsFor('job-abc123')).toEqual([]);
    expect(store.getJob('job-abc123')).toEqual(job);
    expect(store.queuedFeedback()).toEqual([]);
  });
});

describe('settings, never hard-coded (check 2)', () => {
  it("uses the file's space and owner, and the file's extra fields", async () => {
    settings({ space: 'AB', owner: 'o-two', fields: { 'Work Classification': 'General Maintenance' } });
    const twg = fakeTwg();
    await feedback(twg.exec).submit(person);
    const c = twg.calls.find((x) => x.route === 'workitem create') as Call;
    expect(c.flag('--space')).toBe('AB');
    expect(c.flag('--assignee')).toBe('acc-2');
    expect(c.flag('--field')).toBe('Work Classification=General Maintenance');
    expect(twg.calls.find((x) => x.route === 'workitem query')?.flag('--jql')).toContain('project = "AB"');
  });

});

describe('the built-in default (checks 1 to 6, 9 and 10 of the built-in settings job)', () => {
  const nickId = DEFAULT_FEEDBACK_SETTINGS.owner;

  it('with no feedback.json sends an ND Task with Work Classification, assigned to the default owner, and queues nothing', async () => {
    settings(null);
    const twg = fakeTwg({ 'workitem create': (_c, n) => ({ data: { key: `ND-${900 + n}` } }) });
    const f = feedback(twg.exec);
    expect(await f.submit(person)).toEqual({ key: 'ND-901', commented: false });
    const c = twg.calls.find((x) => x.route === 'workitem create') as Call;
    expect(c.flag('--space')).toBe('ND');
    expect(c.flag('--type')).toBe('Task');
    expect(c.flag('--field')).toBe('Work Classification=General Maintenance');
    expect(c.flag('--assignee')).toBe('acc-default');
    // The owner was looked up by the account id, and the open-items search is on ND.
    expect(twg.calls.find((x) => x.route === 'user get')?.args.slice(0, 3)).toEqual(['user', 'get', nickId]);
    expect(twg.calls.find((x) => x.route === 'workitem query')?.flag('--jql')).toContain('project = "ND"');
    expect(store.queuedFeedback()).toEqual([]);
    expect(f.status().line).toBeNull();

    // An agent's friction item takes the same road.
    const g = await f.raiseFriction(jobWith('job-dflt', [{ step: 'build', note: 'a card for the build step kept coming back' }]));
    expect(g).toEqual({ key: 'ND-902', commented: false });
    const second = twg.calls.filter((x) => x.route === 'workitem create')[1] as Call;
    expect(second.flag('--space')).toBe('ND');
    expect(second.flag('--assignee')).toBe('acc-default');
    expect(second.flag('--field')).toBe('Work Classification=General Maintenance');
  });

  it("a valid feedback.json replaces the default whole: its space, owner, no extra fields, type Task", async () => {
    settings({ space: 'XY', owner: 'o@example.test' });
    const twg = fakeTwg();
    await feedback(twg.exec).submit(person);
    const c = twg.calls.find((x) => x.route === 'workitem create') as Call;
    expect(c.flag('--space')).toBe('XY');
    expect(c.args).not.toContain('--field');
    expect(c.flag('--type')).toBe('Task');
    expect(c.flag('--assignee')).toBe('acc-1');
    expect(twg.calls.find((x) => x.route === 'user get')?.args[2]).toBe('o@example.test');
    expect(twg.calls.some((x) => x.args.includes(nickId))).toBe(false);
  });

  it('a bad feedback.json sends nothing, says what is wrong, and never falls back to the default, even on a retry', async () => {
    const bad: [string, string][] = [
      ['{ not json', "doesn't read as JSON"],
      [JSON.stringify({ owner: 'o@example.test' }), '"space"'],
      [JSON.stringify({ space: 'XY' }), '"owner"'],
      [JSON.stringify({ space: 'XY', owner: 'o@example.test', apiToken: 'x' }), '"apiToken"'],
    ];
    for (const [text, why] of bad) {
      writeFileSync(join(dir, 'feedback.json'), text);
      const twg = fakeTwg();
      const f = feedback(twg.exec);
      const r = await f.submit(person);
      expect(r).toEqual({ kept: expect.stringContaining('feedback.json') });
      expect((r as { kept: string }).kept).toContain(why);
      await f.retry();
      expect(twg.calls).toEqual([]);
      expect(f.status().line).toContain('feedback.json');
      // Fixing it sends the queued item.
      settings({ space: 'XY', owner: 'o@example.test' });
      await f.retry();
      expect(twg.calls.find((x) => x.route === 'workitem create')?.flag('--space')).toBe('XY');
      expect(store.queuedFeedback()).toEqual([]);
    }
  });

  it('removing a bad feedback.json sends the queued item with the default', async () => {
    writeFileSync(join(dir, 'feedback.json'), '{');
    const twg = fakeTwg();
    const f = feedback(twg.exec);
    await f.submit(person);
    expect(twg.calls).toEqual([]);
    settings(null);
    await f.retry();
    expect(twg.calls.find((x) => x.route === 'workitem create')?.flag('--space')).toBe('ND');
    expect(store.queuedFeedback()).toEqual([]);
  });

  it("a feedback.json that can't be read keeps the item with a reason naming it, and never throws", async () => {
    rmSync(join(dir, 'feedback.json'), { force: true });
    mkdirSync(join(dir, 'feedback.json'));
    const twg = fakeTwg();
    const f = feedback(twg.exec);
    const r = await f.submit(person);
    expect(r).toEqual({ kept: expect.stringContaining('feedback.json') });
    await expect(f.retry()).resolves.toBeUndefined();
    expect(twg.calls).toEqual([]);
    expect(store.queuedFeedback()).toHaveLength(1);
  });

  it('holds no secret-like field, passes the file check, and a copy changed does not change the next', () => {
    expect(parseFeedbackSettings(DEFAULT_FEEDBACK_SETTINGS)).toEqual(DEFAULT_FEEDBACK_SETTINGS);
    expect(typeof parseFeedbackSettings(DEFAULT_FEEDBACK_SETTINGS)).not.toBe('string');
    const names = JSON.stringify(DEFAULT_FEEDBACK_SETTINGS).match(/"[^"]*"(?=\s*:)/g) ?? [];
    expect(names.length).toBeGreaterThan(0);
    for (const n of names) expect(n).not.toMatch(/token|secret|password|passwd|key/i);
    expect(DEFAULT_FEEDBACK_SETTINGS).toEqual({
      space: 'ND',
      owner: '712020:f108bd7f-b362-41d7-83ca-f8c0c0bbac65',
      issueType: 'Task',
      fields: { 'Work Classification': 'General Maintenance' },
    });
    const a = defaultFeedbackSettings();
    a.space = 'ZZ';
    a.fields.Extra = 'x';
    expect(defaultFeedbackSettings()).toEqual(DEFAULT_FEEDBACK_SETTINGS);
    expect(readFeedbackSettings(join(dir, 'no-such-folder'))).toEqual(DEFAULT_FEEDBACK_SETTINGS);
  });

  it('an item queued before the built-in default (kept for the missing file) is sent on the next retry', async () => {
    settings(null);
    const id = store.saveFeedback(
      { source: 'person', type: 'bug', text: 'Queued long ago.', version: '1.0.0', screen: 'job', jobId: null, jobTitle: null, copy: 'laptop-1', screenshot: null },
      clock.toISOString(),
    );
    store.feedbackKept(id, "feedback.json isn't set up in ARIADNE's data folder (docs/feedback.md)", false);
    const twg = fakeTwg();
    const f = feedback(twg.exec);
    expect(f.status().line).toContain("isn't set up");
    await f.retry();
    const c = twg.calls.find((x) => x.route === 'workitem create') as Call;
    expect(c.flag('--space')).toBe('ND');
    expect(c.flag('--type')).toBe('Task');
    expect(store.queuedFeedback()).toEqual([]);
    expect(f.status().line).toBeNull();
  });
});

describe("a job's friction notes (checks 3 and 4)", () => {
  it('raises one item holding the build note and not the none, and records its key against the job', async () => {
    const twg = fakeTwg();
    const f = feedback(twg.exec);
    const job = jobWith('job-f1', [
      { step: 'build', note: 'kept hitting a card for npm run build' },
      { step: 'review', note: 'none' },
    ]);
    expect(await f.raiseFriction(job)).toEqual({ key: 'XY-101', commented: false });
    const creates = twg.calls.filter((c) => c.route === 'workitem create');
    expect(creates).toHaveLength(1);
    expect(creates[0]?.file).toContain('build: kept hitting a card for npm run build');
    expect(creates[0]?.file).not.toContain('review:');
    expect(creates[0]?.file).toContain('job-f1');
    expect(creates[0]?.flag('--summary')).toBe('[Friction] kept hitting a card for npm run build');
    expect(f.jobLine('job-f1')).toBe('Friction note: XY-101');
    // Raised once: the job entering Done again raises nothing more.
    expect(await f.raiseFriction(job)).toBeNull();
    expect(twg.calls.filter((c) => c.route === 'workitem create')).toHaveLength(1);
  });

  it('runs no twg command at all for notes that are all none, or no notes', async () => {
    const twg = fakeTwg();
    const f = feedback(twg.exec);
    expect(await f.raiseFriction(jobWith('job-n1', [{ step: 'build', note: ' None ' }, { step: 'review', note: '**none**' }]))).toBeNull();
    expect(await f.raiseFriction(jobWith('job-n2', []))).toBeNull();
    expect(await f.raiseFriction(jobWith('job-n3', undefined))).toBeNull();
    expect(twg.calls).toEqual([]);
    expect(f.jobLine('job-n1')).toBeNull();
  });
});

describe('a similar open item (check 6)', () => {
  const open = { data: { issues: [{ key: 'XY-9', summary: '[Bug] the merge button stayed GREY' }, { key: 'XY-3', summary: '[Idea] Dark mode' }] } };

  it('gets a comment instead of a new item', async () => {
    const twg = fakeTwg({ 'workitem query': () => open });
    expect(await feedback(twg.exec).submit(person)).toEqual({ key: 'XY-9', commented: true });
    const jql = twg.calls.find((c) => c.route === 'workitem query')?.flag('--jql') ?? '';
    expect(jql).toContain(`labels = "${FEEDBACK_LABEL}"`);
    expect(jql).toContain('statusCategory != Done');
    const comment = twg.calls.filter((c) => c.route === 'workitem comment create');
    expect(comment).toHaveLength(1);
    expect(comment[0]?.flag('--issue-id')).toBe('XY-9');
    expect(comment[0]?.file).toContain('I expected it to merge.');
    expect(comment[0]?.file).toContain('1.2.3');
    expect(twg.calls.some((c) => c.route === 'workitem create')).toBe(false);
  });

  it('a clearly different summary still makes a new item', async () => {
    const twg = fakeTwg({ 'workitem query': () => open });
    expect(await feedback(twg.exec).submit({ ...person, text: 'Setup opens on every start' })).toEqual({ key: 'XY-101', commented: false });
    expect(twg.calls.some((c) => c.route === 'workitem comment create')).toBe(false);
  });
});

describe('secrets (checks 7 and 8)', () => {
  it('are replaced in the summary and the description before they reach twg, with how many were removed', async () => {
    const twg = fakeTwg();
    const gh = `ghp_${'a1B2'.repeat(9)}`;
    const text = `password=hunter2 then ${gh}, Bearer abc.def and Server=x;User Id=u;Password=p; at src/app/main.ts, https://github.com/o/r/pull/29`;
    await feedback(twg.exec).submit({ ...person, text });
    const c = twg.calls.find((x) => x.route === 'workitem create') as Call;
    const sent = `${c.flag('--summary') ?? ''}\n${c.file ?? ''}`;
    for (const secret of ['hunter2', gh, 'abc.def', 'Password=p;']) expect(sent).not.toContain(secret);
    expect(c.flag('--summary')).toMatch(/^\[Bug\] password=\[removed\] then \[removed\], Bearer \[removed\] and Server=x;User Id=u;Password=\[removed\];/);
    expect(c.file).toContain('src/app/main.ts, https://github.com/o/r/pull/29');
    expect(c.file).toContain('ARIADNE removed 4 things that looked like secrets');
  });

  it("send an agent note's code as [code removed], keeping its file names", async () => {
    const twg = fakeTwg();
    const note = 'The card for src/runner/runner.ts kept coming back:\n```ts\nconst x = readFileSync(y);\n```\nnothing else.';
    await feedback(twg.exec).raiseFriction(jobWith('job-c1', [{ step: 'build', note }]));
    const file = twg.calls.find((x) => x.route === 'workitem create')?.file ?? '';
    expect(file).toContain('[code removed]');
    expect(file).toContain('src/runner/runner.ts');
    expect(file).not.toContain('readFileSync');
  });
});

describe('the daily cap (check 9)', () => {
  it("stops agent items at 10 a day, says so on the board, sends the 11th after midnight, and never caps a person's", async () => {
    const twg = fakeTwg();
    const f = feedback(twg.exec);
    for (let i = 0; i < 10; i++) {
      expect(await f.raiseFriction(jobWith(`job-d${i}`, [{ step: 'build', note: `different trouble number ${i} with ${'abcdefghij'[i]}x step` }]))).toHaveProperty('key');
    }
    const before = twg.calls.length;
    const r = await f.raiseFriction(jobWith('job-d10', [{ step: 'fix', note: 'an eleventh note, quite unlike the others' }]));
    expect(r).toEqual({ kept: WAITS_FOR_TOMORROW });
    expect(twg.calls.length).toBe(before);
    expect(f.status().line).toBe('1 friction note waits for tomorrow (10 sent today, 10 a day at most)');
    expect(f.jobLine('job-d10')).toBe(`Friction note kept: ${WAITS_FOR_TOMORROW}`);

    // A person's item the same day still goes.
    expect(await f.submit(person)).toHaveProperty('key');
    // The 11th is still held on a retry the same day...
    await f.retry();
    expect(store.queuedFeedback()).toHaveLength(1);
    // ...and goes after midnight.
    clock = new Date(2026, 11, 14, 0, 5, 0);
    await f.retry();
    expect(store.queuedFeedback()).toEqual([]);
    expect(f.jobLine('job-d10')).toMatch(/^Friction note: XY-\d+$/);
    expect(f.status().line).toBeNull();
  });
});

describe('kept and retried (check 10)', () => {
  it('keeps an item whose send fails, with twg\'s error, and sends it once on the next retry', async () => {
    let fail = true;
    let savedFirst: number | null = null;
    const twg = fakeTwg({ 'workitem create': (_c, n) => (fail ? new Error('Jira said 500') : { data: { key: `XY-${100 + n}` } }) }, () => {
      savedFirst ??= store.queuedFeedback().length;
    });
    const f = feedback(twg.exec);
    const r = await f.submit(person);
    // Saved before twg was first run.
    expect(savedFirst).toBe(1);
    expect(r).toEqual({ kept: expect.stringContaining('Jira said 500') });
    expect(store.queuedFeedback()[0]).toMatchObject({ state: 'queued', tries: 1, error: expect.stringContaining('Jira said 500') });
    expect(f.status().line).toContain('Jira said 500');

    fail = false;
    await f.retry();
    await f.retry();
    // The failed try and the one that worked: the second retry found nothing queued.
    expect(twg.calls.filter((c) => c.route === 'workitem create')).toHaveLength(2);
    expect(store.queuedFeedback()).toEqual([]);
    expect(f.status().line).toBeNull();
  });

  it('says twg is signed out when the probe says so, and sends once twg signs in (a retry)', async () => {
    let signedIn = false;
    const twg = fakeTwg({ 'workitem query': () => (signedIn ? { data: { issues: [] } } : new Error('401')) });
    const f = feedback(twg.exec, { signInProbe: async () => (signedIn ? 'ok' : 'signed-out') });
    expect(await f.submit(person)).toEqual({ kept: TWG_SIGNED_OUT });
    expect(TWG_SIGNED_OUT).toBe('Feedback waits for twg: sign in on the Setup screen');
    expect(f.status().line).toBe(`1 feedback item kept: ${TWG_SIGNED_OUT}. ARIADNE will send it when it can`);
    signedIn = true;
    await f.retry();
    const creates = twg.calls.filter((c) => c.route === 'workitem create');
    expect(creates).toHaveLength(1);
    await f.retry();
    expect(twg.calls.filter((c) => c.route === 'workitem create')).toHaveLength(1);
  });

  it('with twg not installed (the probe says missing) keeps the item, saying to install it on the Setup screen', async () => {
    const twg = fakeTwg({ 'workitem query': () => new Error('spawn twg ENOENT') });
    const f = feedback(twg.exec, { signInProbe: async () => 'missing' });
    const r = await f.submit(person);
    expect(r).toEqual({ kept: TWG_MISSING });
    expect(TWG_MISSING).toMatch(/^Feedback waits for twg: .*install.*Setup screen/);
    expect(f.status().line).toContain(TWG_MISSING);
    expect(store.queuedFeedback()).toHaveLength(1);
  });

  it("a Jira refusal keeps the item with Jira's message on one line, and the board shows it", async () => {
    const refusal = new Error('Field "Work Classification" is required.\n  You do not have permission\tto create issues in ND.\n');
    const twg = fakeTwg({ 'workitem create': () => refusal });
    const f = feedback(twg.exec, { signInProbe: async () => 'ok' });
    const r = await f.submit(person);
    const kept = (r as { kept: string }).kept;
    expect(kept).toContain('Field "Work Classification" is required. You do not have permission to create issues in ND.');
    expect(kept).not.toMatch(/[\r\n\t]/);
    expect(store.queuedFeedback()[0]?.error).toBe(kept);
    expect(f.status().line).toContain(kept);
    expect(f.status().line).not.toMatch(/[\r\n]/);
    // A very long refusal is cut.
    const long = fakeTwg({ 'workitem create': () => new Error(`nope ${'x'.repeat(500)}`) });
    const k2 = (await feedback(long.exec).submit(person) as { kept: string }).kept;
    expect(k2.length).toBeLessThanOrEqual(200);
  });

  it('runs one send at a time, so two retries at once send an item once', async () => {
    const twg = fakeTwg({ 'workitem create': () => new Error('down') });
    const f = feedback(twg.exec);
    await f.submit(person);
    const ok = fakeTwg();
    const g = feedback(ok.exec);
    await Promise.all([g.retry(), g.retry(), g.retry()]);
    expect(ok.calls.filter((c) => c.route === 'workitem create')).toHaveLength(1);
  });
});

describe("Setup's account hold (check 11)", () => {
  it('sends nothing while it gives a why, and keeps the item with it', async () => {
    const twg = fakeTwg();
    const f = feedback(twg.exec, { accountHold: () => "twg's account isn't confirmed on Setup yet" });
    expect(await f.submit(person)).toEqual({ kept: "twg's account isn't confirmed on Setup yet" });
    expect(twg.calls).toEqual([]);
    expect(f.status().line).toContain("twg's account isn't confirmed on Setup yet");
  });
});

describe('the screenshot (check 13)', () => {
  it('is uploaded to the item made, then deleted; with none, nothing is uploaded', async () => {
    const shot = join(dir, 'shot.png');
    writeFileSync(shot, 'png');
    const twg = fakeTwg();
    await feedback(twg.exec).submit({ ...person, screenshot: shot });
    const upload = twg.calls.filter((c) => c.route === 'workitem attachment upload');
    expect(upload).toHaveLength(1);
    expect(upload[0]?.flag('--issue-id')).toBe('XY-101');
    expect(upload[0]?.flag('--file')).toBe(shot);
    expect(existsSync(shot)).toBe(false);

    const none = fakeTwg();
    await feedback(none.exec).submit(person);
    expect(none.calls.some((c) => c.route === 'workitem attachment upload')).toBe(false);
  });

  it('goes to the similar item when the feedback became a comment', async () => {
    const shot = join(dir, 'shot2.png');
    writeFileSync(shot, 'png');
    const twg = fakeTwg({ 'workitem query': () => ({ data: { issues: [{ key: 'XY-9', summary: '[Bug] The Merge button stayed grey' }] } }) });
    await feedback(twg.exec).submit({ ...person, screenshot: shot });
    expect(twg.calls.find((c) => c.route === 'workitem attachment upload')?.flag('--issue-id')).toBe('XY-9');
  });
});

describe('only the feedback commands (check 12)', () => {
  it('ran nothing in these tests but user get, query, create, comment create and attachment upload', () => {
    const allowed = new Set(FEEDBACK_COMMANDS.map((c) => c.replace(/^jira /, '')));
    expect(everyCall.length).toBeGreaterThan(0);
    for (const c of everyCall) {
      expect(allowed.has(c.route), c.route).toBe(true);
      expect(c.args).not.toContain('update');
      expect(c.args).not.toContain('transition');
      expect(c.args).not.toContain('--internal');
    }
    // A comment only ever goes on a key an open-feedback query returned.
    for (const c of everyCall.filter((x) => x.route === 'workitem comment create')) expect(c.flag('--issue-id')).toBe('XY-9');
  });
});

describe('screenshots nothing will send are deleted (finding 2)', () => {
  const shotsDir = (): string => join(dir, 'feedback');
  const shot = (id: string): string => {
    mkdirSync(shotsDir(), { recursive: true });
    const file = join(shotsDir(), `${id}.png`);
    writeFileSync(file, 'png');
    return file;
  };

  it('staleShots names every png no queued item keeps, and nothing else', () => {
    const d = shotsDir();
    expect(staleShots(d, ['a.png', 'b.PNG', 'notes.txt'], [join(d, 'B.png'), null])).toEqual([join(d, 'a.png')]);
    expect(staleShots(d, [], [])).toEqual([]);
  });

  it('closing the form deletes its screenshot, but not one a kept item will still send', async () => {
    const closed = shot('closed-1');
    const kept = shot('kept-1');
    const twg = fakeTwg({ 'workitem create': () => new Error('boom') });
    const f = feedback(twg.exec);
    const r = await f.submit({ ...person, screenshotId: 'kept-1', screenshot: kept });
    expect(r).toHaveProperty('kept');
    f.dropShot('closed-1');
    f.dropShot('kept-1');
    expect(existsSync(closed)).toBe(false);
    expect(existsSync(kept)).toBe(true);
    // Only a plain id, inside the screenshots folder.
    const outside = join(dir, 'outside.png');
    writeFileSync(outside, 'png');
    f.dropShot('../outside');
    expect(existsSync(outside)).toBe(true);
  });

  it('a sent screenshot is gone, and dropping it afterwards is harmless', async () => {
    const file = shot('sent-1');
    const f = feedback(fakeTwg().exec);
    await f.submit({ ...person, screenshotId: 'sent-1', screenshot: file });
    expect(existsSync(file)).toBe(false);
    expect(() => f.dropShot('sent-1')).not.toThrow();
  });

  it('start sweeps shots left behind, keeping those of queued items', async () => {
    const left = shot('left-1');
    const queued = shot('queued-1');
    const signedOut = fakeTwg({ 'user get': () => new Error('not signed in') });
    await feedback(signedOut.exec).submit({ ...person, screenshotId: 'queued-1', screenshot: queued });
    const f = feedback(signedOut.exec);
    f.start();
    await f.retry(); // the send start began, before the store closes
    f.stop();
    expect(existsSync(left)).toBe(false);
    expect(existsSync(queued)).toBe(true);
  });

  it('start with no screenshots folder does nothing', async () => {
    const f = feedback(fakeTwg().exec);
    expect(() => f.start()).not.toThrow();
    await f.retry();
    f.stop();
  });
});
