// A build that ends with no change is stopped; when its summary.md says it stopped for the size limits the stop says so
// (`StepCheck.sizeStop`, read by gatherCheck from summary.md). Any other no-change build keeps today's check and reason.

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createJob } from '../../src/core/job.js';
import { SIZE_STOP_REASON, stoppedForSize } from '../../src/core/size.js';
import { transition } from '../../src/core/machine.js';
import { exec } from '../../src/runner/exec.js';
import { gatherCheck } from '../../src/runner/handover.js';
import type { Workspace } from '../../src/store/store.js';
import { execFileSync } from '../helpers/proc.mjs';

vi.setConfig({ testTimeout: 60_000 });

let folder: string;
const git = (...args: string[]): string => execFileSync('git', args, { cwd: folder }).toString().trim();

beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), 'work-loop-size-stop-'));
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 'test@example.invalid');
  git('config', 'user.name', 'Test');
  git('config', 'core.autocrlf', 'false');
  writeFileSync(join(folder, 'README.md'), 'x\n');
  git('add', '.');
  git('commit', '-q', '-m', 'start');
  mkdirSync(join(folder, '.work-loop'));
  writeFileSync(join(folder, '.git', 'info', 'exclude'), '.work-loop/\n');
});
afterEach(() => rmSync(folder, { recursive: true, force: true }));

const w = (): Workspace => ({ jobId: 'job-1', worktree: folder, branch: 'main', baseBranch: 'main', baseCommit: git('rev-parse', 'HEAD') });
const summary = (text: string): void => writeFileSync(join(folder, '.work-loop', 'summary.md'), text);

const SIZE_SUMMARY = '# Nothing built\n\nThis is a five-part change, past the 5 files and 200 lines limit, and the limits were not lifted, so I stopped before writing code.\n';

describe('stoppedForSize', () => {
  it('reads a summary that says it stopped for the size limits', () => {
    expect(stoppedForSize(SIZE_SUMMARY)).toBe(true);
    expect(stoppedForSize('Stopped: the size limit would be exceeded.')).toBe(true);
    expect(stoppedForSize('The files limit was not lifted.')).toBe(true);
  });

  it('says false for any other summary, or none', () => {
    expect(stoppedForSize(null)).toBe(false);
    expect(stoppedForSize('')).toBe(false);
    expect(stoppedForSize('# Fix the card\n\nThe change was already in place, so nothing needed doing.\n')).toBe(false);
  });
});

describe('a build that changed nothing, in the check', () => {
  it('carries sizeStop when summary.md says it stopped for size', async () => {
    summary(SIZE_SUMMARY);
    const check = await gatherCheck(exec, 'build', w());
    expect(check.hasChanges).toBe(false);
    expect(check.sizeStop).toBe(true);
  });

  it('has no sizeStop key for any other summary, or none: the check is what it was', async () => {
    const none = await gatherCheck(exec, 'build', w());
    expect(none).toEqual({ hasChanges: false, size: null });
    summary('# Nothing to do\n\nIt was already done.\n');
    expect(await gatherCheck(exec, 'build', w())).toEqual({ hasChanges: false, size: null });
  });

  it('leaves it out when the build did change something (the diff goes to the size check as ever)', async () => {
    summary(SIZE_SUMMARY);
    writeFileSync(join(folder, 'a.txt'), 'new\n');
    const check = await gatherCheck(exec, 'build', w());
    expect(check.hasChanges).toBe(true);
    expect('sizeStop' in check).toBe(false);
  });

  it('only reads it for a build, never a fix', async () => {
    summary(SIZE_SUMMARY);
    expect('sizeStop' in (await gatherCheck(exec, 'fix', w()))).toBe(false);
  });
});

describe('the stop reason', () => {
  const job = () => {
    const base = createJob({ id: 'job-1', request: 'Do it', kind: 'build', repoPath: 'C:/repo', baseBranch: 'main' }, '2026-12-30T09:00:00.000Z');
    return { ...base, stage: 'building' as const, step: 'build' as const, running: true };
  };
  const ended = (check: object) =>
    transition(job(), { type: 'StepEnded', step: 'build', outcome: { kind: 'finished', check } } as never, '2026-12-30T09:05:00.000Z').job;

  it('names the size limits when the check says the build stopped for size', () => {
    expect(ended({ hasChanges: false, sizeStop: true }).stopped?.reason).toBe(SIZE_STOP_REASON);
    expect(SIZE_STOP_REASON).toBe('build stopped before writing code: the size limits (see summary.md)');
  });

  it('keeps today\'s reason for any other build with no change', () => {
    expect(ended({ hasChanges: false }).stopped?.reason).toBe('build ended with no change to the code');
  });
});
