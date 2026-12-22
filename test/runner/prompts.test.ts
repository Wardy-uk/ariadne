import { describe, expect, it } from 'vitest';
import type { SizeOverride } from '../../src/core/job.js';
import type { ClaudeStep } from '../../src/core/machine.js';
import { type PromptContext, carriedOnLines, stepPrompt } from '../../src/runner/prompts.js';

// What a job's later steps are told once the engineer has carried on past a size card.

const AT = '2026-12-17T08:11:00.000Z';
const seen: SizeOverride = {
  at: AT,
  by: 'Nick',
  after: 'build',
  breaches: [
    { limit: 'files', measure: 7, max: 5, paths: [] },
    { limit: 'lines', measure: 589, max: 200, paths: [] },
  ],
};
const handOff: SizeOverride = { at: AT, by: 'Nick', after: 'understand', breaches: [], reason: { summary: 'Big', limit: 'more than one repo' } };

const base: PromptContext = { request: 'Fix the list card', ticketKey: null, baseCommit: 'abc1234', commands: { test: 'npm test' } };
const withCarry = (overrides: SizeOverride[]): PromptContext => ({ ...base, carriedOn: carriedOnLines(overrides) });
const CARRIED = /The engineer carried on past 7 files \(limit 5\); 589 changed lines \(limit 200\) \(what the card showed\): Nick, 2026-12-17 08:11 UTC\./;

describe('carriedOnLines', () => {
  it('words one line per carry-on: the limits, the figures the card showed, who and when', () => {
    const lines = carriedOnLines([seen]);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(CARRIED);
    expect(lines[0]).toContain("The files limit and the lines limit no longer apply to this job's work; any other size limit still holds.");
  });

  it('says a plan carry-on figure was an estimate', () => {
    expect(carriedOnLines([{ ...seen, after: 'plan' }])[0]).toContain('589 estimated changed lines (limit 200)');
  });

  it('gives a line for each of two carry-ons', () => {
    const later: SizeOverride = { ...seen, at: '2026-12-17T20:56:00.000Z', breaches: [{ limit: 'files', measure: 9, max: 5, paths: [] }] };
    const lines = carriedOnLines([seen, later]);
    expect(lines).toHaveLength(2);
    expect(lines[1]).toContain('9 files (limit 5)');
    expect(lines[1]).toContain('2026-12-17 20:56 UTC');
  });

  it('says nothing for a job that never carried on, or only past understand\'s hand-off (no measured limits)', () => {
    expect(carriedOnLines(undefined)).toEqual([]);
    expect(carriedOnLines(null)).toEqual([]);
    expect(carriedOnLines([])).toEqual([]);
    expect(carriedOnLines([handOff])).toEqual([]);
  });
});

describe('the carry-on in each step\'s prompt', () => {
  it('build, fix, recheck and review are each told the limits, the figures, who and when', () => {
    for (const step of ['build', 'fix', 'recheck', 'review'] as ClaudeStep[]) {
      expect(stepPrompt(step, withCarry([seen]), null, null), step).toMatch(CARRIED);
    }
  });

  it('understand, plan and plan-phase never are', () => {
    for (const step of ['understand', 'plan', 'plan-phase'] as ClaudeStep[]) {
      expect(stepPrompt(step, withCarry([seen]), null, null), step).not.toContain('carried on');
    }
  });

  it('a job that has not carried on gets no such line in any step', () => {
    for (const step of ['understand', 'plan', 'build', 'fix', 'recheck', 'review'] as ClaudeStep[]) {
      for (const c of [base, withCarry([]), withCarry([handOff])]) {
        const prompt = stepPrompt(step, c, null, null);
        expect(prompt, step).not.toContain('carried on');
        expect(prompt, step).not.toContain('size limit');
      }
    }
  });

  it('fix is told the limit no longer stops a justified fix, and the guardrails stay', () => {
    const prompt = stepPrompt('fix', withCarry([seen]), null, null);
    expect(prompt).toContain('the limit no longer stops a justified fix');
    expect(prompt).toContain('Fix only the findings and nothing else');
    expect(prompt).toContain('no refactoring of adjacent code');
    expect(prompt).toContain('never split the work or leave pieces out');
    // It still starts fresh and reads the diff, as every fix does.
    expect(prompt).toContain('This fix starts in a fresh session');
  });

  it('build keeps "never split the work"; review and recheck still check every file', () => {
    expect(stepPrompt('build', withCarry([seen]), null, null)).toContain('never split the work or leave pieces out');
    for (const step of ['review', 'recheck'] as ClaudeStep[]) {
      const prompt = stepPrompt(step, withCarry([seen]), null, null);
      expect(prompt, step).toContain('Check every file in the diff, including the extra ones');
      expect(prompt, step).not.toContain('no longer stops a justified fix');
    }
  });

  it('a carry-on past one limit does not tell the step that every size limit no longer applies', () => {
    // Only these kinds are lifted (liftedLimits): lines, or files, are still held to the limit after the fix.
    const filesOnly: SizeOverride = { ...seen, breaches: [{ limit: 'files', measure: 7, max: 5, paths: [] }] };
    const migrationOnly: SizeOverride = { ...seen, after: 'plan', breaches: [{ limit: 'neverSmall', measure: 1, max: null, paths: ['db/migrations/0001.sql'] }] };
    for (const o of [filesOnly, migrationOnly]) {
      for (const step of ['build', 'fix'] as ClaudeStep[]) {
        const prompt = stepPrompt(step, withCarry([o]), null, null);
        expect(prompt, `${step} ${o.breaches[0]?.limit}`).not.toContain("The size limit does not apply to this job's work.");
        expect(prompt, `${step} ${o.breaches[0]?.limit}`).toContain('any other size limit still holds');
      }
    }
    expect(stepPrompt('fix', withCarry([filesOnly]), null, null)).toContain("The files limit no longer applies to this job's work");
    expect(stepPrompt('fix', withCarry([filesOnly]), null, null)).not.toContain('lines limit');
  });

  it('the line is part of the context, before any message', () => {
    const prompt = stepPrompt('fix', withCarry([seen]), 'Look at the import too', null);
    expect(prompt.indexOf('The engineer carried on')).toBeLessThan(prompt.indexOf('Message:'));
    expect(prompt.indexOf('The engineer carried on')).toBeGreaterThan(prompt.indexOf('The base commit'));
  });
});

describe("the size limits in understand's prompt", () => {
  const limits = { files: null, lines: 400, repos: 2, neverSmall: [] };
  it('names the job\'s limits, "no limit" for a null, to understand only', () => {
    const prompt = stepPrompt('understand', { ...base, limits }, null, null);
    expect(prompt).toContain('The size limits for this job');
    expect(prompt).toContain('files: no limit; lines: 400; repos: 2');
    expect(stepPrompt('build', { ...base, limits }, null, null)).not.toContain('The size limits for this job');
  });
  it('says nothing without limits', () => {
    expect(stepPrompt('understand', base, null, null)).not.toContain('The size limits for this job');
  });
});
