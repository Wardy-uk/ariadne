// The Merge control as the window draws it: enabled, or greyed with why; Merge when checks pass and its Cancel;
// Bring up to date beside a conflict; Open the PR in Azure DevOps for a PR not on GitHub. And that the PR opened panel,
// the PR card and the job screen's PR line each carry it.

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { boardOf, mergeViewOf, nowLine } from '../../src/app/board.js';
import { CardMerge } from '../../src/app/renderer/Board.js';
import { MergeControl } from '../../src/app/renderer/MergeControl.js';
import { PrLine } from '../../src/app/renderer/PrLine.js';
import { WaitPanel } from '../../src/app/renderer/WaitPanel.js';
import { type Job, type PrChecks, type PrMerge, createJob } from '../../src/core/job.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const AT = '2026-12-12T10:00:00.000Z';
const PR = 'https://github.com/Wardy-uk/work-loop/pull/20';
const AZURE = 'https://dev.azure.com/org/proj/_git/repo/pullrequest/7';

const checks = (over: Partial<PrChecks> = {}): PrChecks => ({ total: 3, passed: 3, pending: [], failed: [], ...over });
const read = (over: Partial<PrMerge> = {}): PrMerge => ({ state: 'mergeable', files: [], at: AT, pr: 'open', checks: checks(), ...over });
const atPr = (prMerge: PrMerge | null = read(), over: Partial<Job> = {}): Job => ({
  ...createJob({ id: 'job-1', request: 'Merge from ARIADNE', kind: 'build', repoPath: 'C:/r/work-loop', baseBranch: 'main' }, AT),
  stage: 'pr',
  prUrl: PR,
  prOpenedAt: AT,
  prMerge,
  ...over,
});
const render = (job: Job, bringUpToDate = false): string => renderToStaticMarkup(createElement(MergeControl, { job, bringUpToDate }));
/** The Merge button's own tag. */
const mergeButton = (html: string): string => /<button[^>]*>Merge<\/button>/.exec(html)?.[0] ?? '';

describe('the Merge control', () => {
  it('is enabled for an open, conflict-free PR whose required checks passed, with no reason beside it (check 1)', () => {
    const html = render(atPr());
    expect(mergeButton(html)).not.toBe('');
    expect(mergeButton(html)).not.toContain('disabled');
    expect(html).not.toContain('merge-why');
    expect(html).not.toContain('Merge when checks pass');
  });

  it('while checks run: greyed, "CI running (2 of 3 checks)", and Merge when checks pass offered (check 2)', () => {
    const html = render(atPr(read({ checks: checks({ passed: 2, pending: ['test'] }) })));
    expect(mergeButton(html)).toContain('disabled');
    expect(html).toContain('CI running (2 of 3 checks)');
    expect(html).toContain('>Merge when checks pass</button>');
  });

  it('a failed check: greyed, "CI failed: <check>", no Merge when checks pass (check 2)', () => {
    const html = render(atPr(read({ checks: checks({ passed: 2, failed: ['typecheck'] }) })));
    expect(mergeButton(html)).toContain('disabled');
    expect(html).toContain('CI failed: typecheck');
    expect(html).not.toContain('Merge when checks pass');
  });

  it('a conflict: greyed, "Conflicts with main: Bring up to date first", with Bring up to date beside it (check 2)', () => {
    const j = atPr(read({ state: 'conflicts', files: ['a.ts'] }));
    const html = render(j, true);
    expect(mergeButton(html)).toContain('disabled');
    expect(html).toContain('Conflicts with main: Bring up to date first');
    expect(html).toContain('>Bring up to date</button>');
    // The job screen's PR line has Bring up to date in its conflict section, so not twice.
    expect(render(j, false)).not.toContain('>Bring up to date</button>');
  });

  it('not read yet, unknown, a draft or a closed PR: greyed with a reason in words, never blank (check 2)', () => {
    for (const [j, why] of [
      [atPr(null), 'Reading the PR…'],
      [atPr(read({ state: 'unknown' })), 'GitHub is still working out whether it can merge'],
      [atPr(read({ pr: 'draft' })), 'Draft PR: mark it ready on GitHub first'],
      [atPr(read({ pr: 'closed' })), 'The PR is closed on GitHub'],
    ] as const) {
      const html = render(j);
      expect(mergeButton(html)).toContain('disabled');
      expect(html).toContain(`<span class="meta merge-why">${why}</span>`);
    }
  });

  it('armed: says it merges when checks pass, with how many, and Cancel (check 8)', () => {
    const html = render(atPr(read({ checks: checks({ passed: 2, pending: ['test'] }) }), { mergeWhenReady: { at: AT } }));
    expect(html).toContain('Merges when checks pass (2 of 3)');
    expect(html).toContain('>Cancel</button>');
    expect(mergeButton(html)).toBe('');
  });

  it("merging: says so; a refusal from gh shows its reason beside Merge (check 6)", () => {
    expect(render(atPr(read(), { merging: { at: AT } }))).toContain('Merging…');
    expect(render(atPr(read(), { mergeError: 'review required' }))).toContain('<span class="error small">review required</span>');
  });

  it('a PR not on GitHub: Open the PR in Azure DevOps, and no Merge (check 10)', () => {
    const html = render(atPr(read(), { prUrl: AZURE }));
    expect(html).toContain('>Open the PR in Azure DevOps</button>');
    expect(mergeButton(html)).toBe('');
    expect(mergeViewOf(atPr(read(), { prUrl: AZURE }))).toEqual({ kind: 'open-in', label: 'Open the PR in Azure DevOps', url: AZURE });
    expect(mergeViewOf(atPr(read(), { prUrl: 'http://tfs.local/tfs/Coll/_git/ca/pullrequest/3' }))).toMatchObject({ label: 'Open the PR in TFS' });
    // Its button only opens the PR's link; it never sends an answer.
    const src = readFileSync(join(ROOT, 'src', 'app', 'renderer', 'MergeControl.tsx'), 'utf8');
    expect(src).toContain("if (view.kind === 'open-in') {");
    const openIn = src.slice(src.indexOf("if (view.kind === 'open-in') {"), src.indexOf('const answer ='));
    expect(openIn).toContain('window.workLoop.openPr(view.url)');
    expect(openIn).not.toContain('answer');
  });

  it('shows nothing off an open PR: no PR, a step on it, or done', () => {
    for (const j of [atPr(read(), { stage: 'done' }), atPr(read(), { step: 'update', running: true }), atPr(read(), { prUrl: null })]) {
      expect(render(j)).toBe('');
    }
  });

  it('asks the one question in place before it merges, through mergeQuestion, and sends the merge only on Yes (check 5)', () => {
    const src = readFileSync(join(ROOT, 'src', 'app', 'renderer', 'MergeControl.tsx'), 'utf8');
    expect(src).toContain('window.workLoop.mergeQuestion(job.id, whenChecksPass)');
    // MergePr and arming are sent only from the Yes of that question.
    expect(src.match(/\{ type: 'MergePr' \}/g)).toHaveLength(1);
    expect(src.match(/\{ type: 'MergeWhenReady', on: true \}/g)).toHaveLength(1);
    const yes = src.slice(src.indexOf('const yes ='), src.indexOf('const error ='));
    expect(yes).toContain("{ type: 'MergePr' }");
    expect(yes).toContain("{ type: 'MergeWhenReady', on: true }");
  });
});

describe('where Merge shows', () => {
  it('on the PR opened panel in Waiting on you', () => {
    const j = atPr();
    const html = renderToStaticMarkup(createElement(WaitPanel, { job: j, item: { kind: 'pr-opened', prUrl: PR }, repos: [], onDismiss: () => {} }));
    expect(mergeButton(html)).not.toBe('');
    expect(html).toContain('>Dismiss</button>');
  });

  it("on the job's card in the PR column, which isn't counted as waiting on you", () => {
    const j = atPr(read({ checks: checks({ passed: 2, pending: ['test'] }) }));
    const board = boardOf([j], Date.parse(AT));
    const card = board.columns.find((c) => c.stage === 'pr')?.cards[0];
    expect(card?.merge).toBe(true);
    expect(board.waitingOnYou).toBe(0);
    const html = renderToStaticMarkup(createElement(CardMerge, { jobs: [j], id: 'job-1' }));
    expect(html).toContain('CI running (2 of 3 checks)');
    expect(readFileSync(join(ROOT, 'src', 'app', 'renderer', 'Board.tsx'), 'utf8')).toContain('{k.merge && <CardMerge jobs={state.jobs} id={k.id} />}');
    // A card off its open PR carries none.
    expect(boardOf([atPr(read(), { stage: 'done' })], Date.parse(AT)).columns.find((c) => c.stage === 'done')?.cards[0]?.merge).toBe(false);
  });

  it("on the job screen's PR line, beside It is merged", () => {
    const html = renderToStaticMarkup(createElement(PrLine, { job: atPr() }));
    expect(html).toContain('>It is merged</button>');
    expect(mergeButton(html)).not.toBe('');
  });

  it("the card's middle line says when it is merging, or waiting for its checks", () => {
    expect(nowLine(atPr(read(), { merging: { at: AT } }))).toBe('Merging the PR…');
    expect(nowLine(atPr(read(), { mergeWhenReady: { at: AT } }))).toBe('Merges when checks pass');
  });
});
