// AG1: only a work repo is ever sent. A repo repos.json doesn't list (removed since, or never added) is not known to be a
// work repo, so it must not count as one.

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createJob } from '../../src/core/job.js';
import { agentViewFor } from '../../src/runner/novasync.js';
import { reposJson } from '../../src/runner/ports.js';

let scratch: string;
beforeEach(() => {
  scratch = mkdtempSync(join(tmpdir(), 'work-loop-agents-unlisted-'));
});
afterEach(() => {
  rmSync(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

describe('a repo repos.json does not list', () => {
  it('is not a work repo: its runs are never sent', () => {
    const dir = join(scratch, 'data');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'repos.json'), JSON.stringify({ [join(scratch, 'ariadne')]: { name: 'ariadne' } }));
    const job = createJob({ id: 'u1', request: 'x', kind: 'build', repoPath: join(scratch, 'neuro'), baseBranch: 'main' }, '2026-12-19T09:00:00.000Z');
    expect(agentViewFor(job, reposJson(dir), () => [])?.work).toBe(false);
  });

  it('with no repos.json at all, no repo is a work repo', () => {
    const dir = join(scratch, 'empty');
    mkdirSync(dir, { recursive: true });
    const job = createJob({ id: 'u2', request: 'x', kind: 'build', repoPath: join(scratch, 'ariadne'), baseBranch: 'main' }, '2026-12-19T09:00:00.000Z');
    expect(agentViewFor(job, reposJson(dir), () => [])?.work).toBe(false);
  });
});
