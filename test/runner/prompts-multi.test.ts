// What a step of a job across repos is told (D41, MR6): the folders, both diff bases, the allowed command forms, "not run" per
// repo, the merge order, and what the reviewer must write. The single-repo prompts are pinned apart (prompts-single-repo.test.ts).

import { describe, expect, it } from 'vitest';
import type { ClaudeStep } from '../../src/core/machine.js';
import { type MultiRepoPrompt, type PromptContext, stepPrompt } from '../../src/runner/prompts.js';

const job = (dirs: 'build' | 'review', affected?: string[] | null): MultiRepoPrompt => {
  const folder = dirs === 'build' ? 'C:/data/work/jobs/job-m1' : 'C:/data/work/jobs/job-m1-review';
  return {
    folder,
    repos: [
      { name: 'alpha', dir: `${folder}/alpha`, baseCommit: 'aaaaaaa1111', commands: { test: 'npm test', typecheck: 'npm run typecheck' }, after: null, primary: true },
      { name: 'beta', dir: `${folder}/beta`, baseCommit: 'bbbbbbb2222', commands: {}, after: 'alpha', primary: false },
    ],
    ...(affected === undefined ? {} : { affected }),
  };
};
const ctx = (multi: MultiRepoPrompt): PromptContext => ({ request: 'Change the contract', ticketKey: null, baseCommit: 'aaaaaaa1111', commands: { test: 'npm test' }, multi });
const prompt = (step: ClaudeStep, multi: MultiRepoPrompt): string => stepPrompt(step, ctx(multi), null, null);

describe('the review prompt of a two-repo job', () => {
  const text = prompt('review', job('review'));

  it('names both review folders and both diff bases, with the diff command for each', () => {
    expect(text).toContain('Your working folder is C:/data/work/jobs/job-m1-review');
    expect(text).toContain('- alpha: C:/data/work/jobs/job-m1-review/alpha; diff base aaaaaaa1111, so `git -C C:/data/work/jobs/job-m1-review/alpha diff aaaaaaa1111`');
    expect(text).toContain('- beta: C:/data/work/jobs/job-m1-review/beta; diff base bbbbbbb2222, so `git -C C:/data/work/jobs/job-m1-review/beta diff bbbbbbb2222`');
  });

  it('is told the merge order, the allowed command forms, and each repo\'s commands in its own folder', () => {
    expect(text).toContain('This job changes 2 repos as one piece of work: alpha (primary), beta.');
    expect(text).toContain('They merge in this order, the engineer\'s, fixed when the plan is approved: alpha, then beta.');
    expect(text).toContain("`cd <that repo's folder> && <its command>`");
    expect(text).toContain("`git -C <that repo's folder> <git command>`");
    expect(text).toContain("alpha's commands, each run as `cd C:/data/work/jobs/job-m1-review/alpha && <command>`: test: `npm test`; typecheck: `npm run typecheck`.");
  });

  it('says "not run" for the repo with no test command, and never for the job', () => {
    expect(text).toContain('beta has no commands set in the work-loop app\'s repos.json. Its tests are "not run (no test command)": say so for beta, never for the job.');
    expect(text).not.toMatch(/alpha[^\n]*Its tests are "not run/);
    expect(text).toContain('Write one `Tests: <repo>: <command> <result>` line for each repo (alpha, beta)');
    expect(text).toContain('`Tests: <repo>: not run (no test command)`');
  });

  it('requires the contract check and findings that carry a repo, and has no single-repo base commit line', () => {
    expect(text).toContain('The contract check is required');
    expect(text).toContain('## Contract check');
    expect(text).toContain('A mismatch is a finding for the repo that is wrong, with a failing test in that repo.');
    expect(text).toContain('`Repo: <name>`');
    expect(text).not.toContain('The base commit:');
    expect(text).not.toContain("The repo's commands, run from the repo's root");
  });

  it('keeps the request first and the skill, as every prompt does', () => {
    expect(text.startsWith("/work-loop:review\n\nThe job's context, from the work-loop app:\nThe request: Change the contract\n")).toBe(true);
  });
});

describe('the recheck prompt', () => {
  it('rechecks the repos with open findings and the contract check again', () => {
    const text = prompt('recheck', job('review', ['beta']));
    expect(text).toContain('Recheck the repos with open findings (beta) and the contract check again; the other repos are only read.');
    expect(text).toContain('diff base bbbbbbb2222');
    expect(text).toContain('diff base aaaaaaa1111');
    expect(prompt('recheck', job('review', null))).toContain('Recheck every repo with an open finding, and the contract check again.');
  });
});

describe('the builder prompts', () => {
  it('give the job folder, each worktree with its own base commit, and the command forms, for every builder step', () => {
    for (const step of ['understand', 'plan', 'build', 'fix'] as const) {
      const text = prompt(step, job('build'));
      expect(text, step).toContain('Your working folder is the job folder, C:/data/work/jobs/job-m1.');
      expect(text, step).toContain('- alpha: C:/data/work/jobs/job-m1/alpha; base commit aaaaaaa1111');
      expect(text, step).toContain('- beta: C:/data/work/jobs/job-m1/beta; base commit bbbbbbb2222');
      expect(text, step).toContain('For this job the rule to run every command from one root without `cd` does not apply.');
      expect(text, step).toContain('beta has no commands set');
      expect(text, step).not.toContain('The contract check is required');
      expect(text, step).not.toContain('The base commit:');
    }
  });

  it("tells a fix which repo's findings are open, and to change only that one", () => {
    const text = prompt('fix', job('build', ['beta']));
    expect(text).toContain('This fix starts in a fresh session, with no memory of the build.');
    expect(text).toContain('`git -C C:/data/work/jobs/job-m1/alpha diff aaaaaaa1111`, `git -C C:/data/work/jobs/job-m1/beta diff bbbbbbb2222`');
    expect(text).toContain('The open findings are for beta: change only that repo, run its commands, and leave the others as they are.');
    expect(prompt('fix', job('build', ['alpha', 'beta']))).toContain('Change each repo an open finding is for');
    expect(prompt('fix', job('build', null))).toContain('Change each repo an open finding is for');
  });

  it('still carries the request, ticket, size limits and carry-on lines the same way', () => {
    const c: PromptContext = { ...ctx(job('build')), ticketKey: 'ND-905', limits: { files: 5, lines: 200, repos: 1, neverSmall: [] }, carriedOn: ['The engineer carried on.'] };
    const text = stepPrompt('build', c, 'go', null);
    expect(text).toContain('The ticket: ND-905');
    expect(text).toContain('The engineer carried on.');
    expect(text.endsWith('\n\nMessage:\ngo')).toBe(true);
    expect(stepPrompt('understand', c, null, null)).toContain('The size limits for this job');
  });
});
