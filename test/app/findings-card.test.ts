// The findings card after a re-check: which findings are still open and why, so Nick can choose between Fix again and
// Open the PR anyway without opening findings.md. Same list on the wait panel, the job screen and Waiting on you.

import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { boardOf, waitItems, waitLabel } from '../../src/app/board.js';
import { WaitingOnYou } from '../../src/app/renderer/Board.js';
import { JobScreen } from '../../src/app/renderer/JobScreen.js';
import { WaitPanel } from '../../src/app/renderer/WaitPanel.js';
import { ApiProvider } from '../../src/app/renderer/apiContext.js';
import { FIX_AGAIN_LINE, OPEN_ANYWAY_LINE, cutFindings, FINDINGS_TEXT_MAX, findingsViewOf, stillOpenLine } from '../../src/core/findings.js';
import { type Job, createJob } from '../../src/core/job.js';
import { describeWait } from '../../src/core/machine.js';

const AT = '2026-12-14T10:00:00.000Z';
const FINDINGS = [
  '# Findings',
  '',
  '## 1. The TFS steps lack proactiveAuth (open)',
  'Where: src/core/gitlogin.ts:120',
  'Why: the config lines leave out http.proactiveAuth, so git negotiates NTLM and TFS refuses the token.',
  '  A second line of the why that must not show on the card.',
  'Test: test/core/gitlogin.test.ts',
  '```ts',
  "it('names proactiveAuth', () => { expect(steps).toContain('proactiveAuth'); });",
  '## 9. a heading inside code is not a finding (open)',
  '```',
  'Run: `npm test`',
  'Fails with: expected steps to contain proactiveAuth',
  '',
  '## 2. Old finding (cleared)',
  'Where: a.ts:1',
  'Why: it was wrong, now fixed.',
  '',
  '## 3. Second open one (open)',
  'Where: b.ts:2',
  'Why:',
  'The line after an empty Why: counts as the why.',
  '',
  '## 4. Another cleared (cleared)',
  'Why: fixed.',
  '',
  'Tests: `npm test` 10 passed, 1 failed',
  'Open findings: 2',
].join('\n');

const waitingJob = (findingsText: string | undefined, open = 2): Job => ({
  ...createJob({ id: 'job-f1', request: 'Add TFS login steps', kind: 'build', repoPath: 'C:/r/x', baseBranch: 'main' }, AT),
  title: 'D28 · TFS steps',
  stage: 'review',
  step: 'recheck',
  waiting: { kind: 'findings-remain', openFindings: open, ...(findingsText === undefined ? {} : { findingsText }) },
});

const html = (element: ReturnType<typeof createElement>): string => renderToStaticMarkup(element);
const api = new Proxy({} as never, { get: (_t, name) => (name === 'then' ? undefined : () => Promise.resolve(null)) });
const panel = (job: Job): string => html(createElement(WaitPanel, { job, item: waitItems(job)[0]!, repos: [] }));

/** The findings part of a card: from its heading to the buttons' explanation, whatever else the page holds. */
const listOf = (page: string): string => /<ul class="findings">.*?<\/ul>/s.exec(page)?.[0] ?? '';

describe('findingsViewOf', () => {
  it('lists each open finding with its number, title and the first line of its Why, and counts the cleared ones', () => {
    const view = findingsViewOf(FINDINGS)!;
    expect(view.parsed).toBe(true);
    expect(view.cleared).toBe(2);
    expect(view.open.map((f) => [f.number, f.title, f.why])).toEqual([
      [1, 'The TFS steps lack proactiveAuth', 'the config lines leave out http.proactiveAuth, so git negotiates NTLM and TFS refuses the token.'],
      [3, 'Second open one', 'The line after an empty Why: counts as the why.'],
    ]);
  });

  it("keeps a finding's whole text, a heading inside its code included, and leaves the reviewer's closing lines off the last one", () => {
    const [first, second] = findingsViewOf(FINDINGS)!.open;
    expect(first!.text).toContain('Where: src/core/gitlogin.ts:120');
    expect(first!.text).toContain('## 9. a heading inside code is not a finding (open)');
    expect(first!.text).toContain('Fails with: expected steps to contain proactiveAuth');
    expect(first!.text).not.toContain('Old finding');
    expect(second!.text).toContain('Where: b.ts:2');
    // Open finding 3 is followed by cleared finding 4 and the closing lines: none belong to it.
    expect(second!.text).not.toContain('Another cleared');
    const lastOpen = findingsViewOf('## 1. Only one (open)\nWhy: because.\n\nTests: `npm test` 1 failed\nOpen findings: 1')!.open[0]!;
    expect(lastOpen.text).toBe('## 1. Only one (open)\nWhy: because.');
  });

  it('cuts a long why to one line', () => {
    const long = `## 1. t (open)\nWhy: ${'word '.repeat(100)}`;
    const why = findingsViewOf(long)!.open[0]!.why;
    expect(why.length).toBeLessThanOrEqual(160);
    expect(why.endsWith('…')).toBe(true);
    expect(why).not.toContain('\n');
  });

  it('reads a text with no findings in it as unparsed, with the whole text; none at all is null', () => {
    const odd = 'The reviewer wrote prose instead.\nOpen findings: 1';
    expect(findingsViewOf(odd)).toEqual({ open: [], cleared: 0, parsed: false, raw: odd });
    // Headings that are all cleared, while the count says one is open, are not a list either.
    expect(findingsViewOf('## 1. x (cleared)\nOpen findings: 1')!.parsed).toBe(false);
    expect(findingsViewOf(undefined)).toBeNull();
    expect(findingsViewOf('  \n')).toBeNull();
  });

  it('words the count in the singular and plural, with no (s)', () => {
    expect(stillOpenLine(1)).toBe('1 finding is still open after the re-check');
    expect(stillOpenLine(2)).toBe('2 findings are still open after the re-check');
  });

  it('cuts a very long findings.md and says so', () => {
    const cut = cutFindings('x'.repeat(FINDINGS_TEXT_MAX + 5));
    expect(cut.length).toBeLessThan(FINDINGS_TEXT_MAX + 100);
    expect(cut).toContain('[cut:');
    expect(cutFindings('short')).toBe('short');
  });
});

describe('the findings card', () => {
  it("lists each open finding's number, title and one-line why, and counts the cleared ones without listing them", () => {
    const out = panel(waitingJob(FINDINGS));
    const list = listOf(out);
    expect(out).toContain('2 findings are still open after the re-check.');
    expect(list).toContain('1. The TFS steps lack proactiveAuth');
    expect(list).toContain('the config lines leave out http.proactiveAuth');
    expect(list).toContain('3. Second open one');
    expect(list).toContain('The line after an empty Why: counts as the why.');
    expect(out).toContain('2 cleared');
    expect(list).not.toContain('Old finding');
    expect(out).not.toContain('Another cleared');
    // The summary line holds only the first line of the Why.
    const summary = /<summary>.*?<\/summary>/s.exec(list)![0];
    expect(summary).not.toContain('A second line of the why');
  });

  it('opens each finding in place to its whole text, as text', () => {
    const list = listOf(panel(waitingJob(FINDINGS)));
    expect(list.match(/<details>/g)).toHaveLength(2);
    expect(list).toContain('Where: src/core/gitlogin.ts:120');
    expect(list).toContain('A second line of the why that must not show on the card.');
    expect(list).toContain('Fails with: expected steps to contain proactiveAuth');
    // Rendered as escaped text in a pre, never as markup.
    expect(list).toContain('<pre class="quote finding-text">');
    expect(list).toContain('expect(steps).toContain(&#x27;proactiveAuth&#x27;)');
    const markup = panel(waitingJob('## 1. <b>bold</b> (open)\nWhy: <script>alert(1)</script>\n'));
    expect(markup).not.toContain('<script>');
    expect(markup).not.toContain('<b>bold</b>');
    expect(markup).toContain('&lt;script&gt;');
  });

  it('has no (s) and gives each button its one-line effect', () => {
    for (const out of [panel(waitingJob(FINDINGS)), panel(waitingJob(FINDINGS, 1)), panel(waitingJob(undefined, 1))]) {
      expect(out).not.toContain('(s)');
      expect(out).toContain('>Fix again</button>');
      expect(out).toContain('>Open the PR anyway</button>');
      expect(out).toContain(`<p class="muted small">${FIX_AGAIN_LINE}</p>`);
      expect(out).toContain(`<p class="muted small">${OPEN_ANYWAY_LINE}</p>`);
    }
    expect(FIX_AGAIN_LINE).toBe('Fix again starts another fix step on the open findings.');
    expect(OPEN_ANYWAY_LINE).toBe('Open the PR anyway opens it with them listed as known issues.');
    expect(panel(waitingJob('## 1. only (open)\nWhy: x\n', 1))).toContain('1 finding is still open after the re-check.');
    // The wait's own words (the machine's `describeWait`) have none either.
    expect(describeWait({ kind: 'findings-remain', openFindings: 1 })).toBe('1 finding is still open after the re-check: fix again, or open the PR anyway?');
    expect(describeWait({ kind: 'findings-remain', openFindings: 3 })).toBe('3 findings are still open after the re-check: fix again, or open the PR anyway?');
  });

  it('shows the same list on the job screen and in the main screen\'s Waiting on you', () => {
    const job = waitingJob(FINDINGS);
    const onPanel = listOf(panel(job));
    const onMain = html(createElement(WaitingOnYou, { waiting: boardOf([job], Date.parse(AT)).waiting, repos: [], open: () => {} }));
    const onScreen = html(createElement(ApiProvider, { api }, createElement(JobScreen, { job, repos: [], version: 0, back: () => {} })));
    expect(onPanel).toContain('1. The TFS steps lack proactiveAuth');
    expect(listOf(onMain)).toBe(onPanel);
    expect(listOf(onScreen)).toBe(onPanel);
    for (const page of [onMain, onScreen]) {
      expect(page).toContain('2 cleared');
      expect(page).toContain(FIX_AGAIN_LINE);
    }
  });

  it('shows findings.md whole when it does not read as findings, never nothing', () => {
    const odd = 'The reviewer wrote prose instead.\nOpen findings: 1';
    const job = waitingJob(odd, 1);
    for (const out of [
      panel(job),
      html(createElement(WaitingOnYou, { waiting: boardOf([job], Date.parse(AT)).waiting, repos: [], open: () => {} })),
      html(createElement(ApiProvider, { api }, createElement(JobScreen, { job, repos: [], version: 0, back: () => {} }))),
    ]) {
      expect(out).toContain('<pre class="quote findings-raw">The reviewer wrote prose instead.\nOpen findings: 1</pre>');
      expect(out).toContain('>Fix again</button>');
    }
  });

  it('says where to look when the wait came without its text (saved before this card)', () => {
    expect(panel(waitingJob(undefined, 1))).toContain('The findings text isn&#x27;t on this card');
  });

  it('keeps the card\'s badge', () => {
    expect(waitLabel(waitItems(waitingJob(FINDINGS))[0]!)).toBe('Waiting on you: findings');
  });
});
