// A ticket job's wrong-repo stop: the "Start in the repo found?" card (its rows, parts and Forget tick) and the job
// Start there makes (handOnOf, which main.ts calls). Nothing here starts a job: only the press does, and the press is main.ts's.

import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { handOnOf, type KnownRepo } from '../../src/app/request.js';
import { WaitPanel } from '../../src/app/renderer/WaitPanel.js';
import { type Job, type RepoFoundWait, createJob } from '../../src/core/job.js';
import { STOP_FINDING_LEAD } from '../../src/core/machine.js';

const AT = '2026-12-17T10:00:00.000Z';
const REPOS: KnownRepo[] = [
  { name: 'hub', path: 'C:/r/hub' },
  { name: 'web', path: 'C:/r/web' },
  { name: 'ndc', path: 'C:/r/ndc' },
];
const HUB = { repo: 'hub', why: 'the member page lives there' };
const WEB = { repo: 'web', why: 'the API call is there' };

const waiting = (over: Partial<RepoFoundWait> = {}): RepoFoundWait => ({ kind: 'repo-found', repo: 'hub', why: HUB.why, repos: [HUB], finding: 'belongs elsewhere', forget: null, started: [], ...over });
const stopped = (wait: RepoFoundWait, over: Partial<Job> = {}): Job => ({
  ...createJob(
    { id: 'nd-123-aaa', request: 'Read ND-123, find the problem and fix it.\n\n(The members page is slow.)', title: 'ND-123 · Members page is slow', summary: 'Slow page', kind: 'ticket', ticketKey: 'ND-123', repoPath: 'C:/r/ndc', baseBranch: 'main' },
    AT,
  ),
  waiting: wait,
  ...over,
});
const panel = (job: Job): string => renderToStaticMarkup(createElement(WaitPanel, { job, item: job.waiting as RepoFoundWait, repos: REPOS }));
const ids = (n: number): ((key: string | null) => string) => {
  let i = 0;
  return (key) => `${(key ?? 'job').toLowerCase()}-new${(i += n)}`;
};

describe('Start there from a ticket job (handOnOf)', () => {
  it('makes the same ticket in the chosen repo, its request the original then the finding, and no part in the title', () => {
    const job = handOnOf(stopped(waiting()), null, 'C:/r/hub', REPOS, ids(1));
    expect(job).toEqual({
      id: 'nd-123-new1',
      request: `Read ND-123, find the problem and fix it.\n\n(The members page is slow.)\n\n${STOP_FINDING_LEAD}\nthe member page lives there`,
      title: 'ND-123 · Members page is slow',
      summary: 'Slow page',
      kind: 'ticket',
      ticketKey: 'ND-123',
      repoPath: 'C:/r/hub',
    });
  });

  it("falls back to the stop's own text when the repo has no why", () => {
    const job = handOnOf(stopped(waiting({ why: '', repos: [{ repo: 'hub', why: '' }] })), null, 'C:/r/hub', REPOS);
    expect(job).toMatchObject({ request: expect.stringContaining(`${STOP_FINDING_LEAD}\nbelongs elsewhere`) });
  });

  it('with two repos each job is a part, numbered by its place on the card whatever order they are pressed in', () => {
    const two = stopped(waiting({ repos: [HUB, WEB] }));
    const web = handOnOf(two, 'web', 'C:/r/web', REPOS);
    const hub = handOnOf(two, 'hub', 'C:/r/hub', REPOS);
    // The title is the label and the request's first line, cut under 60 characters at a word.
    expect(web).toMatchObject({ title: expect.stringMatching(/^ND-123, part 2 of 2 · Read ND-123, find/), repoPath: 'C:/r/web', ticketKey: 'ND-123', kind: 'ticket' });
    expect(hub).toMatchObject({ title: expect.stringMatching(/^ND-123, part 1 of 2 · Read ND-123, find/), repoPath: 'C:/r/hub' });
    expect((web as { title: string }).title.length).toBeLessThan(60);
    // Each carries its own repo's why, not the other's.
    expect(hub).toMatchObject({ request: expect.stringContaining('the member page lives there') });
    expect(web).toMatchObject({ request: expect.stringContaining('the API call is there') });
  });

  it('refuses a repo the card never named, one already started, a repo the app does not know, and a job not waiting on the card', () => {
    const two = stopped(waiting({ repos: [HUB, WEB], started: [{ repo: 'hub', jobId: 'nd-123-b' }] }));
    expect(handOnOf(two, 'api', 'C:/r/web', REPOS)).toContain("isn't one of the repos");
    expect(handOnOf(two, 'hub', 'C:/r/hub', REPOS)).toContain('already started in hub');
    expect(handOnOf(two, 'web', 'C:/r/elsewhere', REPOS)).toContain("doesn't know");
    expect(handOnOf(two, 'web', '', REPOS)).toBe('Pick the repo.');
    expect(handOnOf({ ...two, waiting: null }, 'web', 'C:/r/web', REPOS)).toContain('no longer waiting');
    // An investigation's card has its own start (jobFromBox): this one is for a ticket job's stop.
    expect(handOnOf({ ...two, kind: 'investigate' }, 'web', 'C:/r/web', REPOS)).toContain('no longer waiting');
  });
});

describe('the wrong-repo card in the window', () => {
  it('lists the one repo with its why, Start there and Close, as an investigation does', () => {
    const html = panel(stopped(waiting()));
    expect(html).toContain('<strong>hub</strong>: the member page lives there');
    expect(html).toContain('>Start there</button>');
    expect(html).toContain('Cancel job');
    expect(html).not.toContain('Part 1 of');
    expect(html).not.toContain('Forget that');
  });

  it('lists each of several repos with its why and its own Start there, marked as parts', () => {
    const html = panel(stopped(waiting({ repos: [HUB, WEB] })));
    expect(html).toContain('Part 1 of 2: ');
    expect(html).toContain('Part 2 of 2: ');
    expect(html).toContain('<strong>web</strong>: the API call is there');
    expect(html.match(/>Start there<\/button>/g)).toHaveLength(2);
  });

  it('greys a repo once a job is started in it, naming the job, and leaves the other pressable', () => {
    const html = panel(stopped(waiting({ repos: [HUB, WEB], started: [{ repo: 'hub', jobId: 'nd-123-b' }] })));
    expect(html).toContain('Started as nd-123-b');
    expect(html.match(/>Start there<\/button>/g)).toHaveLength(1);
    expect(html).toMatch(/disabled=""[^>]*>Started as nd-123-b/);
  });

  it('offers the Forget tick, on by default, only when the job remembered a mapping; none otherwise', () => {
    const remembered = { product: 'Members Hub', repoPath: 'C:/r/ndc' };
    const withTick = panel(stopped(waiting({ forget: remembered })));
    expect(withTick).toContain('Forget that Members Hub is in ndc');
    expect(withTick).toMatch(/<input type="checkbox" checked=""/);
    expect(panel(stopped(waiting({ forget: null })))).not.toContain('Forget that');
  });

  it("an investigation's card (no list) looks as it did: one row, no tick, no part", () => {
    const wait: RepoFoundWait = { kind: 'repo-found', repo: 'hub', why: 'the report is built there' };
    const html = panel(stopped(wait, { kind: 'investigate', ticketKey: 'ND-123' }));
    expect(html).toContain('<strong>hub</strong>: the report is built there');
    expect(html).toContain('>Start there</button>');
    expect(html).not.toContain('Forget that');
    expect(html).not.toContain('Part 1');
  });
});
