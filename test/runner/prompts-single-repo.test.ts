// D41, MR6: a job with one repo reads exactly as it did. The prompts below were made by the code BEFORE this part, over every
// step and several contexts, and are held byte for byte in fixtures/single-repo-prompts.json; the skills' own text, up to the
// section this part appended to each, is held by hash (fixtures/single-repo-skills.json). A change that touches a
// single-repo prompt or skill line fails here.

import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { ClaudeStep } from '../../src/core/machine.js';
import { METHOD_DIR, type PromptContext, carriedOnLines, skillFile, stepPrompt } from '../../src/runner/prompts.js';

const STEPS: ClaudeStep[] = ['understand', 'plan', 'build', 'fix', 'review', 'recheck', 'update'];
const base: PromptContext = { request: 'Fix the list card', ticketKey: null, baseCommit: 'abc1234', commands: { test: 'npm test', typecheck: 'npm run typecheck' } };
const contexts: Record<string, PromptContext> = {
  plain: base,
  ticket: { ...base, ticketKey: 'ND-905' },
  noCommands: { ...base, commands: {} },
  plan: { ...base, hasPlan: true },
  carried: {
    ...base,
    carriedOn: carriedOnLines([{ at: '2026-12-17T08:11:00.000Z', by: 'Nick', after: 'build', breaches: [{ limit: 'files', measure: 7, max: 5, paths: [] }] }]),
  },
  limits: { ...base, limits: { files: 5, lines: 200, repos: 1, neverSmall: [] } },
};

function prompts(): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, c] of Object.entries(contexts)) {
    for (const step of STEPS) {
      out[`${name}/${step}`] = stepPrompt(step, c, null, null);
      out[`${name}/${step}/message`] = stepPrompt(step, c, 'carry on', null);
      out[`${name}/${step}/answer`] = stepPrompt(step, c, 'yes', 'Which one?');
    }
  }
  return out;
}

/** The marker of the section this part appends to a skill: everything before it is the single-repo skill, unchanged. */
const SECTION = '## If the job spans several repos';
const sha = (text: string): string => createHash('sha256').update(text.replace(/\r\n/g, '\n')).digest('hex');
const skills = (): Record<string, string> =>
  Object.fromEntries(STEPS.map((s) => {
    const text = readFileSync(skillFile(METHOD_DIR, s), 'utf8').replace(/\r\n/g, '\n');
    const at = text.indexOf(SECTION);
    return [s, sha(at < 0 ? text : text.slice(0, at).trimEnd() + '\n')];
  }));

const FIXTURES = join(import.meta.dirname, 'fixtures');
const PROMPTS = join(FIXTURES, 'single-repo-prompts.json');
const SKILLS = join(FIXTURES, 'single-repo-skills.json');
if (process.env.MR6_WRITE_FIXTURES === '1' && !existsSync(PROMPTS)) {
  writeFileSync(PROMPTS, `${JSON.stringify(prompts(), null, 2)}\n`);
  writeFileSync(SKILLS, `${JSON.stringify(skills(), null, 2)}\n`);
}

describe('a single-repo job reads exactly as before (MR6)', () => {
  it('gets the same prompt for every step and context', () => {
    const want = JSON.parse(readFileSync(PROMPTS, 'utf8')) as Record<string, string>;
    const got = prompts();
    expect(Object.keys(got)).toEqual(Object.keys(want));
    for (const key of Object.keys(want)) expect(got[key], key).toBe(want[key]);
  });

  it("has every skill's text, up to the multi-repo section, as it was", () => {
    expect(skills()).toEqual(JSON.parse(readFileSync(SKILLS, 'utf8')));
  });

  it('never mentions a second repo, a contract or a job folder in a single-repo prompt', () => {
    for (const [key, text] of Object.entries(prompts())) {
      expect(text, key).not.toMatch(/several repos|contract|job folder|merge order|git -C/i);
    }
  });
});
