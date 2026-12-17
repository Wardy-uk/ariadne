// Add a job's panel draws in any host: By hand with the id the job will take, From Jira when opened from a project
// row's new items, and the account hold's why in place of From Jira's search.

import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { WorkLoopApi } from '../../src/app/api.js';
import { partOffer, rowHome } from '../../src/app/addJob.js';
import { AddJob, ApiProvider } from '../../src/app/screens.js';
import type { ProjectView } from '../../src/core/project.js';

const api = new Proxy({} as WorkLoopApi, { get: (_t, name) => (name === 'then' ? undefined : () => Promise.resolve(null)) });

const project: ProjectView = {
  name: 'Ariadne',
  goal: 'Run dev jobs',
  file: 'ariadne.json',
  keepGoing: false,
  phases: [
    {
      name: 'Now',
      progress: { name: 'Now', planned: 1, running: 0, merged: 0, wont: 0 },
      jobs: [
        {
          id: 'D20',
          request: 'Twenty',
          repo: 'r1',
          doneWhen: 'x',
          dependsOn: [],
          kind: 'job',
          cloneUrl: null,
          questions: [],
          done: null,
          state: 'offered',
          waitsOn: [],
          skipped: false,
          problem: null,
          error: null,
          jobId: null,
          jobStage: null,
          endedReason: null,
          moscow: 'should',
          movable: true,
        },
      ],
    },
  ],
};

const draw = (props: Partial<Parameters<typeof AddJob>[0]>): string =>
  renderToStaticMarkup(
    createElement(ApiProvider, { api }, createElement(AddJob, { project, projects: [project], repos: [{ name: 'r1', path: 'C:/r/r1' }], initialKeys: null, hold: null, close: () => {}, ...props })),
  );

describe('Add a job', () => {
  it('opens on By hand, saying the id the job will take', () => {
    const html = draw({});
    expect(html).toContain('Add a job');
    expect(html).toContain('By hand');
    expect(html).toContain('From Jira');
    expect(html).toContain('Will be D21');
    expect(html).toContain('New phase…');
  });

  it("opens on From Jira with a kept search's new keys in the box", () => {
    const html = draw({ initialKeys: ['ND-1', 'ND-3'] });
    expect(html).toContain('value="ND-1 ND-3"');
    expect(html).toContain('Find');
    expect(html).not.toContain('Will be D21');
  });

  it("shows the account hold's why instead of From Jira's search", () => {
    const html = draw({ initialKeys: ['ND-1'], hold: "twg's account isn't confirmed" });
    expect(html).toContain('twg&#x27;s account isn&#x27;t confirmed');
    expect(html).not.toContain('Find');
  });
});

describe('Add as part N? (done-when 7)', () => {
  const job = (id: string, ticket?: string) => ({ id, ticket });
  const holders = [
    { name: 'Ariadne', phases: [{ jobs: [job('D21', 'ND-701'), job('D22', 'ND-9')] }] },
    { name: 'Other', phases: [{ jobs: [job('B2', 'ND-7')] }] },
  ];

  it('offers it for a key already in the open project, naming the first part', () => {
    expect(partOffer({ key: 'ND-701' }, holders, 'Ariadne')).toEqual({ n: 2, label: 'Add as part 2?', firstPart: 'D21' });
    expect(partOffer({ key: 'nd-701' }, holders, 'ariadne')?.label).toBe('Add as part 2?');
  });

  it('counts the parts the project already has: with two there, the offer is part 3', () => {
    const three = [{ name: 'Ariadne', phases: [{ jobs: [job('D21', 'ND-701'), job('D22', 'ND-701')] }] }];
    expect(partOffer({ key: 'ND-701' }, three, 'Ariadne')).toEqual({ n: 3, label: 'Add as part 3?', firstPart: 'D21' });
  });

  it('gives null for a key in another project, or in none', () => {
    expect(partOffer({ key: 'ND-7' }, holders, 'Ariadne')).toBeNull();
    expect(partOffer({ key: 'ND-555' }, holders, 'Ariadne')).toBeNull();
  });

  it('the row keeps its "In <project> as <id>" badge', () => {
    expect(rowHome({ key: 'ND-701' }, holders)).toBe('In Ariadne as D21');
  });
});
