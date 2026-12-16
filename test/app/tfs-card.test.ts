// A TFS job's PR card (check 5): Open the PR in TFS opening the create-PR page, the title and description each with a
// way to copy it, and no Merge; on the PR opened panel, the PR card and the job screen's PR line.

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { mergeViewOf, prViewOf } from '../../src/app/board.js';
import { CardMerge } from '../../src/app/renderer/Board.js';
import { MergeControl } from '../../src/app/renderer/MergeControl.js';
import { PrLine } from '../../src/app/renderer/PrLine.js';
import { WaitPanel } from '../../src/app/renderer/WaitPanel.js';
import { type Job, createJob } from '../../src/core/job.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const AT = '2026-12-13T10:00:00.000Z';
const LINK = 'https://tfs.example.com/Coll/Proj/_git/Repo/pullrequestcreate?sourceRef=work-loop%2Fjob-1&targetRef=main';
const DRAFT = { title: 'ND-1: Add a greeting', body: 'Adds greet.txt.\n\n## Done when\n\ngreet.txt says hello.' };

const tfsJob = (over: Partial<Job> = {}): Job => ({
  ...createJob({ id: 'job-1', request: 'Add a greeting', kind: 'build', repoPath: 'C:/r/nova', baseBranch: 'main' }, AT),
  stage: 'pr',
  prUrl: LINK,
  prOpenedAt: AT,
  prDraft: DRAFT,
  prMerge: { state: 'mergeable', files: [], at: AT, pr: 'open', checks: null },
  ...over,
});
const mergeButton = (html: string): string => /<button[^>]*>Merge<\/button>/.exec(html)?.[0] ?? '';

describe("a TFS job's PR card (check 5)", () => {
  it('offers Open the PR in TFS with the create-PR link and the draft, and no Merge', () => {
    expect(mergeViewOf(tfsJob())).toEqual({ kind: 'open-in', label: 'Open the PR in TFS', url: LINK, tfs: true, draft: DRAFT });
    expect(prViewOf(tfsJob()).merge?.kind).toBe('open-in');
  });

  it('the job screen and the PR opened panel show the title and the description, each with its Copy button', () => {
    const screen = renderToStaticMarkup(createElement(PrLine, { job: tfsJob() }));
    const panel = renderToStaticMarkup(createElement(WaitPanel, { job: tfsJob(), item: { kind: 'pr-opened', prUrl: LINK }, repos: [], onDismiss: () => {} }));
    for (const html of [screen, panel]) {
      expect(html).toContain('>Open the PR in TFS</button>');
      expect(html).toContain('ND-1: Add a greeting');
      expect(html).toContain('## Done when');
      expect(html).toContain('>Copy title</button>');
      expect(html).toContain('>Copy description</button>');
      expect(mergeButton(html)).toBe('');
      expect(html).toContain('Make the PR:');
    }
    expect(panel).toContain('The branch is pushed to TFS. Make the PR there:');
    // It is merged stays, for a merge the watch can't see (a squash).
    expect(screen).toContain('>It is merged</button>');
  });

  it('the card is compact: the button and the two Copy buttons only', () => {
    const html = renderToStaticMarkup(createElement(CardMerge, { jobs: [tfsJob()], id: 'job-1' }));
    expect(html).toContain('>Open the PR in TFS</button>');
    expect(html).toContain('>Copy title</button>');
    expect(html).toContain('>Copy description</button>');
    expect(html).not.toContain('## Done when');
    expect(mergeButton(html)).toBe('');
  });

  it('copies through the clipboard, and its button only opens the link', () => {
    const src = readFileSync(join(ROOT, 'src', 'app', 'renderer', 'MergeControl.tsx'), 'utf8');
    expect(src).toContain('navigator.clipboard.writeText');
    const openIn = src.slice(src.indexOf("if (view.kind === 'open-in') {"), src.indexOf('const answer ='));
    expect(openIn).toContain('window.workLoop.openPr(view.url)');
  });

  it('a PR card that conflicts offers Bring up to date beside it, as a GitHub one does (check 7)', () => {
    const job = tfsJob({ prMerge: { state: 'conflicts', files: ['greet.txt'], at: AT, pr: 'open', checks: null } });
    const card = renderToStaticMarkup(createElement(CardMerge, { jobs: [job], id: 'job-1' }));
    const panel = renderToStaticMarkup(createElement(WaitPanel, { job, item: { kind: 'pr-opened', prUrl: LINK }, repos: [], onDismiss: () => {} }));
    for (const html of [card, panel]) {
      expect(html).toContain('>Open the PR in TFS</button>');
      expect(html).toContain('>Bring up to date</button>');
    }
  });

  it('shows why the app could not make the PR above the link and the Copy buttons, on the screen, the panel and the card (check 6)', () => {
    const why = 'TFS refused the login (401)';
    const job = tfsJob({ prDraft: { ...DRAFT, why } });
    expect(mergeViewOf(job)).toMatchObject({ draft: { ...DRAFT, why } });
    const text = (html: string): string => html.replace(/&#x27;/g, "'");
    const screen = text(renderToStaticMarkup(createElement(PrLine, { job })));
    const panel = text(renderToStaticMarkup(createElement(WaitPanel, { job, item: { kind: 'pr-opened', prUrl: LINK }, repos: [], onDismiss: () => {} })));
    const card = text(renderToStaticMarkup(createElement(CardMerge, { jobs: [job], id: 'job-1' })));
    for (const html of [screen, panel]) {
      expect(html).toContain(`ARIADNE couldn't make the PR: ${why}. Make it on TFS`);
      expect(html.indexOf("couldn't make the PR")).toBeLessThan(html.indexOf('>Copy title</button>'));
    }
    expect(card).toContain(`ARIADNE couldn't make the PR: ${why}`);
    expect(card.indexOf("couldn't make the PR")).toBeLessThan(card.indexOf('>Copy title</button>'));
    expect(card).toContain('>Copy description</button>');
  });

  it('shows no such line for a draft with no why (a job saved before it), and none once the PR is made', () => {
    for (const job of [tfsJob(), tfsJob({ prDraft: null, prUrl: 'https://tfs.example.com/Coll/Proj/_git/Repo/pullrequest/42' })]) {
      for (const html of [
        renderToStaticMarkup(createElement(PrLine, { job })),
        renderToStaticMarkup(createElement(CardMerge, { jobs: [job], id: 'job-1' })),
      ]) {
        expect(html).not.toContain("couldn't make the PR");
      }
    }
    const made = tfsJob({ prDraft: null, prUrl: 'https://tfs.example.com/Coll/Proj/_git/Repo/pullrequest/42' });
    const html = renderToStaticMarkup(createElement(PrLine, { job: made }));
    expect(html).toContain('PR:');
    expect(html).not.toContain('Make the PR:');
    expect(html).not.toContain('Copy');
  });

  it('with no draft (a job saved before it), still opens the link, with nothing to copy', () => {
    const { prDraft: _saved, ...before } = tfsJob();
    const html = renderToStaticMarkup(createElement(MergeControl, { job: before as Job }));
    expect(html).toContain('>Open the PR in TFS</button>');
    expect(html).not.toContain('Copy');
  });
});
