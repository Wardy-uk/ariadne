import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  AGENT_DAILY_CAP,
  CODE_REMOVED,
  DEFAULT_ISSUE_TYPE,
  type FeedbackItem,
  agentCapLeft,
  checkInput,
  feedbackLineOf,
  frictionLineOf,
  frictionOf,
  isNone,
  parseFeedbackSettings,
  sentLineOf,
  similarSummary,
  stripCode,
  summaryOf,
  textsOf,
} from '../../src/core/feedback.js';

const item = (over: Partial<FeedbackItem> = {}): FeedbackItem => ({
  source: 'person',
  type: 'bug',
  text: 'The Merge button stayed grey.\nI expected it to merge.',
  version: '1.2.3',
  screen: 'job',
  jobId: 'job-abc123',
  jobTitle: null,
  copy: 'laptop-1',
  screenshot: null,
  ...over,
});

describe('feedback.json (check 2)', () => {
  it('needs a space and an owner, and takes the type and extra fields from the file', () => {
    expect(parseFeedbackSettings({ space: 'XY', owner: 'o@example.test' })).toEqual({ space: 'XY', owner: 'o@example.test', issueType: DEFAULT_ISSUE_TYPE, fields: {} });
    expect(parseFeedbackSettings({ space: 'ND', owner: 'acc-9', issueType: 'Bug', fields: { 'Work Classification': 'General Maintenance' } })).toEqual({
      space: 'ND',
      owner: 'acc-9',
      issueType: 'Bug',
      fields: { 'Work Classification': 'General Maintenance' },
    });
  });

  it('refuses a missing space or owner, a bad field, and any key-like field', () => {
    expect(parseFeedbackSettings({ owner: 'o@x' })).toContain('"space"');
    expect(parseFeedbackSettings({ space: 'XY' })).toContain('"owner"');
    expect(parseFeedbackSettings({ space: 'XY', owner: '--assignee' })).toContain('"owner"');
    expect(parseFeedbackSettings({ space: 'XY', owner: 'o', fields: { a: 1 } })).toContain('field "a"');
    expect(parseFeedbackSettings({ space: 'XY', owner: 'o', apiToken: 'x' })).toContain('"apiToken"');
    expect(parseFeedbackSettings([])).toContain('must be an object');
  });
});

describe('friction notes (checks 3, 4 and 8)', () => {
  it('drops none in any case, spacing or markdown, and keeps the rest by step', () => {
    for (const n of ['none', ' None ', '**none**', 'NONE.', '- none', '`none`']) expect(isNone(n), n).toBe(true);
    expect(frictionOf([])).toBeNull();
    expect(frictionOf([{ step: 'build', note: 'none' }, { step: 'review', note: ' None\n' }])).toBeNull();
    expect(frictionOf([{ step: 'build', note: 'kept hitting a card for npm run build' }, { step: 'review', note: 'none' }])).toBe(
      'build: kept hitting a card for npm run build',
    );
  });

  it('takes fenced and indented code out of a note, keeping the file names', () => {
    const note = [
      'The card for src/runner/runner.ts kept coming back.',
      '```ts',
      'const secret = readFileSync(x);',
      '```',
      'Also test/core/feedback.test.ts:',
      '',
      '    for (const x of y) {}',
      '    run(x);',
      '',
      'That was all.',
    ].join('\n');
    const out = stripCode(note);
    expect(out).toContain('src/runner/runner.ts');
    expect(out).toContain('test/core/feedback.test.ts');
    expect(out).toContain('That was all.');
    expect(out).not.toContain('readFileSync');
    expect(out).not.toContain('run(x)');
    expect(out.split(CODE_REMOVED)).toHaveLength(3);
    expect(frictionOf([{ step: 'fix', note }])).toContain(CODE_REMOVED);
  });

  it('cuts a long note', () => {
    expect(stripCode('x'.repeat(5000)).length).toBe(2000);
  });
});

describe('what is sent (checks 1 and 7)', () => {
  it("names the type in the summary, and the version, screen, job and type in the description", () => {
    const t = textsOf(item());
    expect(t.summary).toBe('[Bug] The Merge button stayed grey.');
    for (const s of ['1.2.3', 'Screen: job', 'job-abc123', 'Type: Bug', 'I expected it to merge.']) expect(t.description).toContain(s);
    expect(t.removed).toBe(0);
    expect(t.description).not.toContain('removed');
  });

  it("makes an agent's summary from its note, not its job, so the same friction from two jobs reads alike", () => {
    const a = summaryOf(item({ source: 'agent', type: 'friction', text: 'build: kept hitting a card for npm run build', jobId: 'job-1', jobTitle: 'One' }));
    const b = summaryOf(item({ source: 'agent', type: 'friction', text: 'fix: Kept hitting a card for npm run build!', jobId: 'job-2', jobTitle: 'Two' }));
    expect(a).toBe('[Friction] kept hitting a card for npm run build');
    expect(similarSummary(a, b)).toBe(true);
  });

  it('replaces secrets in the summary and the description, and says how many', () => {
    const t = textsOf(item({ text: 'password=hunter2 showed on screen' }));
    expect(t.summary).toBe('[Bug] password=[removed] showed on screen');
    expect(t.description).not.toContain('hunter2');
    // The summary is cut from the scanned text: one secret, counted once.
    expect(t.description).toContain('ARIADNE removed 1 thing that looked like a secret');
  });
});

describe('similar summaries (check 6)', () => {
  it('match when only case, punctuation, the prefix or a word or two differ', () => {
    expect(similarSummary('[Bug] Merge button stays grey after checks pass', '[Confusing] merge button stays GREY, after checks pass!')).toBe(true);
    expect(similarSummary('[Friction] kept hitting a card for npm run build', '[Friction] kept hitting the card for npm run typecheck')).toBe(true);
  });

  it("don't match a clearly different summary", () => {
    expect(similarSummary('[Bug] Merge button stays grey after checks pass', '[Bug] Setup screen opens on every start')).toBe(false);
    expect(similarSummary('[Bug] Feedback button broken', '[Bug] Setup button broken')).toBe(false);
    expect(similarSummary('[Bug]', '[Bug] anything')).toBe(false);
  });
});

describe('the cap and the lines (checks 9 and 10)', () => {
  it('lets 10 agent items go a day', () => {
    expect(AGENT_DAILY_CAP).toBe(10);
    expect(agentCapLeft(9)).toBe(1);
    expect(agentCapLeft(10)).toBe(0);
    expect(agentCapLeft(12)).toBe(0);
  });

  it("says what is kept and why, and what waits for tomorrow, or nothing", () => {
    expect(feedbackLineOf({ kept: 0, why: null, waitingForTomorrow: 0, sentToday: 3 })).toBeNull();
    expect(feedbackLineOf({ kept: 2, why: 'twg is signed out: sign in on the Setup screen', waitingForTomorrow: 0, sentToday: 0 })).toBe(
      '2 feedback items kept: twg is signed out: sign in on the Setup screen. ARIADNE will send them when it can',
    );
    expect(feedbackLineOf({ kept: 0, why: null, waitingForTomorrow: 1, sentToday: 10 })).toBe('1 friction note waits for tomorrow (10 sent today, 10 a day at most)');
    expect(frictionLineOf({ key: 'ND-12', why: null })).toBe('Friction note: ND-12');
    expect(frictionLineOf({ key: null, why: 'twg is signed out' })).toBe('Friction note kept: twg is signed out');
    expect(sentLineOf({ key: 'ND-1', commented: false })).toBe('Sent as ND-1');
    expect(sentLineOf({ key: 'ND-1', commented: true })).toBe('Added to ND-1 (a similar item)');
    expect(sentLineOf({ kept: 'twg is signed out' })).toBe('Kept: twg is signed out. ARIADNE will send it when it can');
  });
});

describe("the form's input", () => {
  it('needs a type and text, and keeps only a known screen and plain ids', () => {
    expect(checkInput({ type: 'bug', text: '  ', screen: 'job' })).toContain('say what happened');
    expect(checkInput({ type: 'rant', text: 'x' })).toContain('pick a type');
    expect(checkInput({ type: 'idea', text: ' x ', screen: 'nowhere', jobId: '../x', screenshotId: 'a b' })).toEqual({
      type: 'idea',
      text: 'x',
      screen: 'agents',
      jobId: null,
      screenshotId: null,
    });
  });
});

describe("ND's check (check 14)", () => {
  it('is recorded in docs/feedback.md, naming the type the code uses and its one required field', () => {
    const doc = readFileSync('docs/feedback.md', 'utf8');
    expect(doc).toContain('jira workitem field create-metadata --space ND --type Task');
    expect(doc).toContain('twg jira space issue-types --id-or-key ND');
    expect(doc).toContain(`The type used is **${DEFAULT_ISSUE_TYPE}**`);
    expect(doc).toContain('| Work Classification | customfield_14147 |');
    expect(doc).toContain('Exactly one is required');
  });
});
