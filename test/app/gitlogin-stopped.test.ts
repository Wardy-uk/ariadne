// A job whose worktree fetch fails on git's login stops through the machine, which puts "<step> failed: " before the
// reason. The stopped panel must still offer the terminal button for it.

import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { WorkLoopApi } from '../../src/app/api.js';
import { ApiProvider, WaitPanel, waitItems } from '../../src/app/screens.js';
import { loginMessage } from '../../src/core/gitlogin.js';
import { createJob } from '../../src/core/job.js';
import { transition } from '../../src/core/machine.js';

const URL = 'https://tfs.example.test/tfs/Coll/Proj/_git/Leads';
const AT = '2026-12-14T10:00:00.000Z';

function api(): WorkLoopApi {
  return new Proxy({ openRepoTerminal: () => Promise.resolve(null) } as unknown as WorkLoopApi, {
    get: (target, name) => (name in target ? (target as never)[name] : name === 'then' ? undefined : () => Promise.resolve(null)),
  });
}

describe("a job stopped by the machine on git's login", () => {
  it('shows Open a terminal in the repo on the stopped panel', () => {
    let job = createJob({ id: 'job-1', request: 'Fix the lead form', kind: 'build', repoPath: 'C:/r/leads', baseBranch: 'main' }, AT);
    job = transition(job, { type: 'SlotGranted' }, AT).job;
    // What the runner sends when fetchTrunk (the worktree's creation) throws the login message.
    job = transition(job, { type: 'StepEnded', step: 'understand', outcome: { kind: 'failed', reason: loginMessage(URL, 'origin', 'leads') } }, AT).job;
    const [item] = waitItems(job);
    if (!item) throw new Error('no wait');
    const html = renderToStaticMarkup(createElement(ApiProvider, { api: api() }, createElement(WaitPanel, { job, item, repos: [] })));
    expect(html).toContain('git has no saved login for https://tfs.example.test');
    expect(html).toContain('Open a terminal in the repo');
  });
});
