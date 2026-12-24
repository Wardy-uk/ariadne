// MR7: the words of one repo's PR across repos (title ending, order and siblings in the body, that repo's own Tests line), and a
// single-repo job's title and body exactly as before.

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createJob } from '../../src/core/job.js';
import { prBody, prTitle, repoPrText } from '../../src/runner/pr.js';

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'work-loop-pr-text-'));
  writeFileSync(join(dir, 'summary.md'), '# Change the contract\n\nBoth sides.\n');
  writeFileSync(join(dir, 'done-when.md'), '1. all agree\n');
  writeFileSync(join(dir, 'findings.md'), '# Findings\n\nTests: `npm test` 3 passed\nOpen findings: 0\n');
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const base = () => createJob({ id: 'job-1', request: 'Change the contract', kind: 'build', repoPath: 'C:/alpha', baseBranch: 'main' }, '2026-12-23T09:00:00.000Z');
const NAMES = ['alpha', 'beta', 'gamma'];

describe('repoPrText', () => {
  it('ends each title (n of m: repo), under 70, and states the order with the siblings in words and no link', () => {
    const job = { ...base(), repoTests: [{ repo: 'alpha', command: 'npm test' }, { repo: 'beta', command: null }, { repo: 'gamma', command: 'npm test' }] };
    const texts = NAMES.map((_, i) => repoPrText(dir, job, 0, NAMES, i));
    expect(texts.map((t) => t.title)).toEqual(['Change the contract (1 of 3: alpha)', 'Change the contract (2 of 3: beta)', 'Change the contract (3 of 3: gamma)']);
    expect(texts[1]?.body).toMatch(/^This is PR 2 of 3 for one piece of work across 3 repos\. They merge in this order: alpha, then beta, then gamma\. alpha must merge before this one\. gamma merges after it\./);
    for (const t of texts) expect(t.body).not.toMatch(/https?:\/\//);
    // Each body's Tests section is that repo's alone.
    expect(texts[1]?.body).toContain('beta: not run (no test command)');
    expect(texts[1]?.body).not.toContain('alpha:');
    expect(texts[0]?.body).toContain('alpha:');
  });

  it('shortens a long title so the ending always fits within 70', () => {
    const job = { ...base(), request: 'x'.repeat(200) };
    for (let i = 0; i < 3; i++) {
      const { title } = repoPrText(dir, job, 0, NAMES, i);
      expect(title.length).toBeLessThanOrEqual(70);
      expect(title.endsWith(`(${i + 1} of 3: ${NAMES[i]})`)).toBe(true);
    }
  });
});

describe('a single-repo job reads as before', () => {
  it('has no ending, no sibling note, and the one Tests line the findings carry', () => {
    const job = base();
    expect(prTitle(job, '# Change the contract\n\nBoth sides.\n')).toBe('Change the contract');
    const body = prBody(job, 0, { summary: '# Change the contract\n\nBoth sides.\n', doneWhen: '1. all agree\n', findings: 'Tests: `npm test` 3 passed\nOpen findings: 0' });
    expect(body).not.toContain('This is PR');
    // The one Tests section is the findings' own line, never a per-repo list.
    expect(body).toContain('## Tests\n\n`npm test` 3 passed');
    expect(body.startsWith('Both sides.')).toBe(true);
  });
});
