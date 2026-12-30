// A bypass project's job (`Job.sizeBypass`) is told from the start, in build's and fix's prompts, that the files and lines
// limits do not apply to its work and any other limit still holds. A job without it is told nothing new: its prompts are
// byte for byte what they were (the other prompt tests and fixtures hold that too; here it is shown beside the bypass one).

import { describe, expect, it } from 'vitest';
import type { ClaudeStep } from '../../src/core/machine.js';
import { BYPASS_LINE, type PromptContext, carriedOnLines, stepPrompt } from '../../src/runner/prompts.js';

const base: PromptContext = { request: 'Add the five parts', ticketKey: null, baseCommit: 'abc1234', commands: { test: 'npm test' } };
const bypass: PromptContext = { ...base, sizeBypass: true };
const STEPS: ClaudeStep[] = ['understand', 'plan', 'build', 'fix', 'review', 'recheck', 'update'];

describe('a sizeBypass job', () => {
  for (const step of ['build', 'fix'] as const) {
    it(`is told in ${step} that the files and lines limits do not apply and any other limit still holds`, () => {
      const prompt = stepPrompt(step, bypass, null, null);
      expect(prompt).toContain(BYPASS_LINE);
      expect(BYPASS_LINE).toContain('the files limit and the lines limit do not apply');
      expect(BYPASS_LINE).toContain('any other size limit still holds (the migration and schema paths, one repo)');
      expect(prompt).toContain('never split the work or leave pieces out');
      expect(prompt).toContain(step === 'build' ? 'as small as it can be done' : 'Fix only the findings');
    });

    it(`keeps ${step}'s own prompt as it was before the lift line`, () => {
      const plain = stepPrompt(step, base, null, null);
      expect(plain).not.toContain('carries on past size limits');
      expect(stepPrompt(step, { ...base, sizeBypass: false }, null, null)).toBe(plain);
      expect(stepPrompt(step, bypass, null, null).startsWith(plain)).toBe(true);
    });
  }

  it('is told nothing in the other steps', () => {
    for (const step of STEPS.filter((s) => s !== 'build' && s !== 'fix')) {
      expect(stepPrompt(step, bypass, null, null)).toBe(stepPrompt(step, base, null, null));
    }
  });

  it('gets the carry-on lines too once one is recorded, and the guidance only once', () => {
    const carried = carriedOnLines([{ at: '2026-12-30T08:11:00.000Z', by: 'project Ariadne', after: 'build', breaches: [{ limit: 'files', measure: 7, max: 5, paths: [] }] }]);
    const prompt = stepPrompt('build', { ...bypass, carriedOn: carried }, null, null);
    expect(prompt).toContain(BYPASS_LINE);
    expect(prompt).toContain(carried[0]);
    expect(prompt.split('never split the work or leave pieces out').length - 1).toBe(1);
  });
});

describe('a job without sizeBypass', () => {
  it('is told no lift in build or fix', () => {
    for (const step of ['build', 'fix'] as const) {
      expect(stepPrompt(step, base, null, null)).not.toContain('belongs to a project where the engineer carries on');
    }
  });

  it('with a carry-on recorded reads as it did (no bypass line)', () => {
    const carried = carriedOnLines([{ at: '2026-12-30T08:11:00.000Z', by: 'Nick', after: 'build', breaches: [{ limit: 'files', measure: 7, max: 5, paths: [] }] }]);
    const prompt = stepPrompt('build', { ...base, carriedOn: carried }, null, null);
    expect(prompt).not.toContain(BYPASS_LINE);
    expect(prompt).toContain(carried[0]);
  });
});
