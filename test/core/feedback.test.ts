import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  AGENT_DAILY_CAP,
  CODE_REMOVED,
  DEFAULT_FEEDBACK_SETTINGS,
  DEFAULT_ISSUE_TYPE,
  type FeedbackItem,
  SUMMARY_MAX,
  agentCapLeft,
  checkInput,
  defaultFeedbackSettings,
  feedbackLineOf,
  fieldArgs,
  frictionLineOf,
  frictionOf,
  isNone,
  issueTypeOf,
  maskContacts,
  needsReview,
  notMovedNote,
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

describe('the summary: masked, then cut at 230 (the NT-escalation automation)', () => {
  it('cuts a 300-character first line to at most 230, prefix included, ending in an ellipsis; 200 is not cut', () => {
    const words = (n: number): string => Array.from({ length: n }, (_, i) => `w${i % 10}xx`).join(' ');
    const long = words(80).slice(0, 300);
    expect(long).toHaveLength(300);
    const s = textsOf(item({ text: long })).summary;
    expect(s.length).toBeLessThanOrEqual(230);
    expect(s.length).toBeGreaterThan(200);
    expect(s.startsWith('[Bug] ')).toBe(true);
    expect(s.endsWith('…')).toBe(true);
    const two = words(80).slice(0, 200).trimEnd();
    expect(textsOf(item({ text: two })).summary).toBe(`[Bug] ${two}`);
    expect(SUMMARY_MAX).toBe(230);
    // A long word with no break is cut where it must be, still within 230.
    expect(textsOf(item({ text: 'x'.repeat(400) })).summary.length).toBe(230);
  });

  it('masks an email before the cut, so no half an address is left at the cut point', () => {
    // Masked, the first line fits: nothing is cut, and the address is gone.
    const lead = 'abc '.repeat(45).trimEnd();
    const s = textsOf(item({ text: `${lead} ann.smith+x@example.test and more words after it` })).summary;
    expect(s).toBe(`[Bug] ${lead} [email] and more words after it`);
    // Unmasked, the address would start at character 216 of the line and run past the cut (224): the cut would leave
    // "ann.smi…". Masked first, it is cut after "[email]", whole.
    const lead2 = 'abc '.repeat(54).trimEnd();
    expect(lead2).toHaveLength(215);
    const straddle = textsOf(item({ text: `${lead2} ann.smith+x@example.test tail` })).summary;
    expect(straddle).toBe(`[Bug] ${lead2} [email]…`);
    expect(straddle.length).toBe(230);
  });

  it('masks emails and phone numbers in the summary, description and comment, and counts only secrets', () => {
    const text = 'Ann (ann.smith+x@example.test) on +44 1234 567 890 and (01234) 567-890 saw password=hunter2';
    const t = textsOf(item({ text }));
    for (const out of [t.summary, t.description, t.comment]) {
      expect(out).toContain('[email]');
      expect(out).toContain('[phone]');
      for (const raw of ['ann.smith', 'example.test', '1234 567 890', '567-890', 'hunter2']) expect(out).not.toContain(raw);
    }
    expect(t.removed).toBe(1);
    expect(t.description).toContain('ARIADNE removed 1 thing that looked like a secret');
    expect(t.description).not.toContain('removed 2');
  });

  it('leaves text with neither alone, and a long hex run is a secret first, not a phone number', () => {
    const plain = 'Step 3 of 5 took 12 seconds on port 8080 in version 1.2.3.';
    expect(maskContacts(plain)).toBe(plain);
    const hex = 'deadbeef'.repeat(5);
    const t = textsOf(item({ text: `key ${hex} seen` }));
    expect(t.removed).toBeGreaterThan(0);
    expect(t.summary).not.toContain('[phone]');
    expect(t.description).not.toContain(hex);
  });

  it('masks an email or phone number in the context too (a job title)', () => {
    const t = textsOf(item({ source: 'agent', type: 'friction', text: 'build: a note', jobTitle: 'Reply to ann@example.test' }));
    expect(t.description).toContain('Reply to [email]');
    expect(t.description).not.toContain('ann@example.test');
  });
});

describe("ND's types and fields (type, fields by id)", () => {
  it('a bug takes the bug type when the settings name one, else the one type; the rest take issueType', () => {
    const s = defaultFeedbackSettings();
    expect(issueTypeOf({ type: 'bug' }, s)).toBe('Bug');
    for (const type of ['confusing', 'idea', 'friction'] as const) expect(issueTypeOf({ type }, s)).toBe('Task');
    const { bugIssueType: _drop, ...noBug } = s;
    expect(issueTypeOf({ type: 'bug' }, noBug)).toBe('Task');
  });

  it('the default holds Chapter C (DevOps), Squad BAU and General Maintenance by id, and nothing from the NT-only rules', () => {
    expect(DEFAULT_FEEDBACK_SETTINGS.fields).toEqual({ customfield_15392: '14791', customfield_15391: '14786', customfield_14147: '13596' });
    expect(DEFAULT_FEEDBACK_SETTINGS.bugIssueType).toBe('Bug');
    expect(DEFAULT_FEEDBACK_SETTINGS.issueType).toBe('Task');
    expect(Object.isFrozen(DEFAULT_FEEDBACK_SETTINGS.fields)).toBe(true);
    expect(JSON.stringify(DEFAULT_FEEDBACK_SETTINGS)).not.toMatch(/story|escalation|bc account|guild|starberry|priority/i);
  });

  it('sends an id-keyed field with an option id as JSON, and any other field as name=value', () => {
    expect(fieldArgs({ customfield_15392: '14791', 'Work Classification': 'General Maintenance', customfield_20000: 'free text' })).toEqual([
      '--field',
      'customfield_15392={"id":"14791"}',
      '--field',
      'Work Classification=General Maintenance',
      '--field',
      'customfield_20000=free text',
    ]);
    expect(fieldArgs({})).toEqual([]);
  });

  it('feedback.json may name a bug type, and refuses one that is not text', () => {
    expect(parseFeedbackSettings({ space: 'XY', owner: 'o', bugIssueType: ' Defect ' })).toEqual({ space: 'XY', owner: 'o', issueType: 'Task', bugIssueType: 'Defect', fields: {} });
    expect(parseFeedbackSettings({ space: 'XY', owner: 'o', bugIssueType: 3 })).toContain('"bugIssueType"');
    expect(parseFeedbackSettings({ space: 'XY', owner: 'o', bugIssueType: ' ' })).toContain('"bugIssueType"');
    // The default's own shape is a valid file.
    expect(parseFeedbackSettings(DEFAULT_FEEDBACK_SETTINGS)).toEqual(DEFAULT_FEEDBACK_SETTINGS);
  });

  it("says a new item was left in its first status, and why", () => {
    expect(sentLineOf({ key: 'ND-9', commented: false, note: notMovedNote('not-offered') })).toBe(
      "Sent as ND-9; left in its first status: 'Ready for DevOps work' wasn't offered",
    );
    expect(notMovedNote({ failed: 'twg went away' })).toBe("'Ready for DevOps work' failed (twg went away)");
    expect(sentLineOf({ key: 'ND-9', commented: true, note: 'ignored for a comment' })).toBe('Added to ND-9 (a similar item)');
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
    expect(feedbackLineOf({ kept: 0, why: null, waitingForTomorrow: 0, sentToday: 3, toReview: 0 })).toBeNull();
    expect(feedbackLineOf({ kept: 2, why: 'twg is signed out: sign in on the Setup screen', waitingForTomorrow: 0, sentToday: 0, toReview: 0 })).toBe(
      '2 feedback items kept: twg is signed out: sign in on the Setup screen. ARIADNE will send them when it can',
    );
    expect(feedbackLineOf({ kept: 0, why: null, waitingForTomorrow: 1, sentToday: 10, toReview: 0 })).toBe('1 friction note waits for tomorrow (10 sent today, 10 a day at most)');
    // Notes to review are said apart from those the cap holds.
    expect(feedbackLineOf({ kept: 0, why: null, waitingForTomorrow: 0, sentToday: 0, toReview: 3 })).toBe('3 friction notes to review');
    expect(feedbackLineOf({ kept: 0, why: null, waitingForTomorrow: 0, sentToday: 0, toReview: 1 })).toBe('1 friction note to review');
    expect(feedbackLineOf({ kept: 0, why: null, waitingForTomorrow: 2, sentToday: 10, toReview: 3 })).toBe(
      '3 friction notes to review · 2 friction notes wait for tomorrow (10 sent today, 10 a day at most)',
    );
    expect(needsReview(item({ source: 'agent' }))).toBe(true);
    expect(needsReview(item({ source: 'agent', reviewed: true }))).toBe(false);
    expect(needsReview(item({ source: 'person' }))).toBe(false);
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

  it("records Bug's create metadata and the full default, and its override example is the default's shape", () => {
    const doc = readFileSync('docs/feedback.md', 'utf8');
    expect(doc).toContain('twg -o json jira workitem field create-metadata --space ND --type Bug');
    expect(doc).toContain("Bug's create metadata");
    for (const id of ['customfield_15392', 'customfield_15391', 'customfield_14147', '14791', '14786', '13596', 'Ready for DevOps work', '[email]', '[phone]', '230']) {
      expect(doc, id).toContain(id);
    }
    const example = /```json\r?\n([\s\S]*?)\r?\n```/.exec(doc)?.[1] ?? '';
    expect(parseFeedbackSettings(JSON.parse(example))).toEqual(DEFAULT_FEEDBACK_SETTINGS);
    expect(doc).toContain('Story Type');
  });
});
