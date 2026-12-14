// A job started from a project's planned job shows that item's id before its title ("D11 · Held restart: …") wherever the
// window names a job: its card, the Waiting on you heading, the job screen's title, the banner's chip and What's
// happening. A job with no project shows nothing extra.

import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { bannerOf } from '../../src/app/banner.js';
import { boardOf } from '../../src/app/board.js';
import { dashboardOf } from '../../src/app/dashboard.js';
import { JobCard, WaitingOnYou } from '../../src/app/renderer/Board.js';
import { JobScreen } from '../../src/app/renderer/JobScreen.js';
import { ApiProvider } from '../../src/app/renderer/apiContext.js';
import { type Job, createJob } from '../../src/core/job.js';
import { displayTitle, itemTitle } from '../../src/core/title.js';

const AT = '2026-12-14T10:00:00.000Z';
const NOW = Date.parse(AT);
const TITLE = 'Held restart: show what it waits on';

const mk = (over: Partial<Job> = {}): Job => ({
  ...createJob({ id: 'job-1', request: 'Show what a held restart waits on', kind: 'build', repoPath: 'C:/r/work-loop', baseBranch: 'main' }, AT),
  title: TITLE,
  stage: 'plan',
  step: 'plan',
  waiting: { kind: 'approve-plan' },
  ...over,
});
const inProject = (over: Partial<Job> = {}): Job => mk({ project: { project: 'ARIADNE', plannedId: 'D11' }, ...over });

const html = (element: ReturnType<typeof createElement>): string => renderToStaticMarkup(element);
const api = new Proxy({} as never, { get: (_t, name) => (name === 'then' ? undefined : () => Promise.resolve(null)) });

describe('itemTitle', () => {
  it("puts a project job's item id before its title, and leaves any other job's title alone", () => {
    expect(itemTitle(inProject())).toBe(`D11 · ${TITLE}`);
    expect(itemTitle(mk())).toBe(TITLE);
    expect(itemTitle(mk({ project: null }))).toBe(TITLE);
    // A job saved before projects has no `project` at all.
    const { project: _p, ...old } = mk();
    expect(itemTitle(old)).toBe(TITLE);
    // A ticket job in a project: the item id, then the ticket's own title.
    expect(itemTitle(inProject({ title: 'ND-7 · Fix it', ticketKey: 'ND-7' }))).toBe('D11 · ND-7 · Fix it');
    // The title it builds on is still the short one.
    expect(displayTitle(inProject())).toBe(TITLE);
  });
});

describe("a project job's item id on the window's titles", () => {
  it('the job card shows it; a job with no project shows none', () => {
    const card = (job: Job) => boardOf([job], NOW).columns.flatMap((c) => c.cards)[0]!;
    expect(card(inProject()).title).toBe(`D11 · ${TITLE}`);
    expect(card(mk()).title).toBe(TITLE);
    const drawn = html(createElement(JobCard, { card: card(inProject()), state: { jobs: [inProject()] }, open: () => {} }));
    expect(drawn).toContain(`D11 · ${TITLE}`);
    expect(html(createElement(JobCard, { card: card(mk()), state: { jobs: [mk()] }, open: () => {} }))).not.toContain('D11');
  });

  it("the Waiting on you heading shows it, beside the job id, as before; a job with no project shows none", () => {
    const heading = (job: Job): string => {
      const out = html(createElement(WaitingOnYou, { waiting: boardOf([job], NOW).waiting, repos: [], open: () => {} }));
      return out.slice(out.indexOf('<button type="button" class="link"'), out.indexOf('</button>') + 9);
    };
    expect(heading(inProject())).toContain(`>D11 · ${TITLE}<`);
    expect(heading(mk())).toContain(`>${TITLE}<`);
    expect(heading(mk())).not.toContain('D11');
    // The job id is still drawn after the heading.
    expect(html(createElement(WaitingOnYou, { waiting: boardOf([inProject()], NOW).waiting, repos: [], open: () => {} }))).toContain('job-1');
  });

  it("the job screen's title shows it; a job with no project shows none", () => {
    const screen = (job: Job): string => html(createElement(ApiProvider, { api }, createElement(JobScreen, { job, repos: [], version: 0, back: () => {} })));
    expect(screen(inProject())).toContain(`<h1>D11 · ${TITLE}</h1>`);
    expect(screen(mk())).toContain(`<h1>${TITLE}</h1>`);
  });

  it("the banner's chip and What's happening's row show it", () => {
    const running = (job: Job): Job => ({ ...job, stage: 'building', step: 'build', running: true, waiting: null });
    const chip = (job: Job) => bannerOf({ jobs: [running(job)], runs: [], activity: {}, usage: null, now: NOW }).chips[0]!;
    expect(chip(inProject()).title).toBe(`D11 · ${TITLE}`);
    expect(chip(mk()).title).toBe(TITLE);
    const row = (job: Job) => dashboardOf({ jobs: [running(job)], runs: [], activity: {}, now: NOW, dayStart: NOW - 3_600_000 }).running[0]!;
    expect(row(inProject()).title).toBe(`D11 · ${TITLE}`);
    expect(row(mk()).title).toBe(TITLE);
  });

  it('a cleared job is listed under Done with its item id too', () => {
    const cleared = inProject({ stage: 'done', step: null, waiting: null, cleared: { at: AT, auto: false } });
    expect(boardOf([cleared], NOW).cleared[0]?.title).toBe(`D11 · ${TITLE}`);
  });
});
