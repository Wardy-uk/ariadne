// The board's screens for other hosts (src/app/screens.ts): they take their API from <ApiProvider>, never from
// `window.workLoop`, so NEURO's Agents page can draw them with its own.

import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { WorkLoopApi } from '../../src/app/api.js';
import { ApiProvider, JobCard, JobScreen, NO_API, WaitPanel, WaitingOnYou, boardOf, useApi, useHostWindow, waitItems } from '../../src/app/screens.js';
import { type Job, createJob } from '../../src/core/job.js';

const AT = '2026-12-13T10:00:00.000Z';
const QUESTION = 'Which file should greet?';

function waitingJob(): Job {
  const job = createJob({ id: 'job-q', request: 'Add a greeting to the scratch repo', kind: 'build', repoPath: 'C:/r/scratch', baseBranch: 'main' }, AT);
  return { ...job, stage: 'understanding', step: 'understand', title: 'Add a greeting', waiting: { kind: 'question', text: QUESTION } };
}

/** A host's API: every call answers, and none touches a window. */
function fakeApi(): WorkLoopApi {
  return new Proxy({} as WorkLoopApi, { get: (_t, name) => (name === 'then' ? undefined : () => Promise.resolve(null)) });
}

const inProvider = (api: WorkLoopApi, element: ReturnType<typeof createElement>): string => renderToStaticMarkup(createElement(ApiProvider, { api }, element));

describe('the exported screens', () => {
  it('draw with no window at all, so no window.workLoop', () => {
    expect(typeof (globalThis as { window?: unknown }).window).toBe('undefined');
  });

  it('Waiting on you shows the job and its question, with a fake API supplied', () => {
    const job = waitingJob();
    const html = inProvider(fakeApi(), createElement(WaitingOnYou, { waiting: boardOf([job], Date.parse(AT)).waiting, repos: [], open: () => {} }));
    expect(html).toContain('Waiting on you');
    expect(html).toContain('Add a greeting');
    expect(html).toContain(QUESTION);
  });

  it('the job screen shows the job and its question, with a fake API supplied', () => {
    const job = waitingJob();
    const html = inProvider(fakeApi(), createElement(JobScreen, { job, repos: [], version: 0, back: () => {} }));
    expect(html).toContain('Add a greeting');
    expect(html).toContain(QUESTION);
  });

  it("a job's card shows its title and its wait", () => {
    const job = waitingJob();
    const card = boardOf([job], Date.parse(AT)).columns.flatMap((c) => c.cards)[0];
    if (!card) throw new Error('no card');
    const html = inProvider(fakeApi(), createElement(JobCard, { card, state: { jobs: [job] }, open: () => {} }));
    expect(html).toContain('class="card waiting"');
    expect(html).toContain('Add a greeting');
  });

  it('the answer panel draws for each wait', () => {
    const job = waitingJob();
    const [item] = waitItems(job);
    if (!item) throw new Error('no wait');
    expect(inProvider(fakeApi(), createElement(WaitPanel, { job, item, repos: [] }))).toContain(QUESTION);
  });

  it("useApi gives the provider's API, and without one any call says what is missing", () => {
    const api = fakeApi();
    let seen: WorkLoopApi | null = null;
    const Probe = () => {
      seen = useApi();
      return null;
    };
    inProvider(api, createElement(Probe));
    expect(seen).toBe(api);
    renderToStaticMarkup(createElement(Probe));
    expect(seen).not.toBe(api);
    expect(() => (seen as unknown as WorkLoopApi).state()).toThrow(NO_API);
  });

  it('useHostWindow gives the provider\'s API under the desktop global\'s shape, never the global', () => {
    const api = fakeApi();
    let seen: { workLoop: WorkLoopApi } | null = null;
    const Probe = () => {
      seen = useHostWindow();
      return null;
    };
    inProvider(api, createElement(Probe));
    expect(Object.keys(seen ?? {})).toEqual(['workLoop']);
    expect((seen as { workLoop: WorkLoopApi } | null)?.workLoop).toBe(api);
  });

  it('no screen reads the global: a component that says window.workLoop binds it from the provider first', () => {
    const dir = join('src', 'app', 'renderer');
    for (const file of readdirSync(dir).filter((f) => f.endsWith('.tsx') && f !== 'main.tsx')) {
      // Each top-level function on its own: one that calls window.workLoop must have bound `window` from the provider.
      const parts = readFileSync(join(dir, file), 'utf8').split(/\n(?=(?:export )?function )/);
      for (const part of parts.filter((p) => p.includes('window.workLoop.') || p.includes('(window.workLoop,'))) {
        expect(part, `${file}: ${part.slice(0, 60)}`).toContain('const window = useHostWindow();');
      }
    }
    // The desktop window is the host: it hands its preload's API to the provider, as NEURO hands over its own.
    expect(readFileSync(join(dir, 'main.tsx'), 'utf8')).toContain('<ApiProvider api={window.workLoop}>');
  });
});
