// Deploy recipes, pure: the `when` rule against neuro's own recipe, the recipe check, the placeholders and redaction.

import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { type DeployRecipe, checkRecipe, fill, matchesWhen, pathMatches, redact } from '../../src/core/deploy.js';

const NEURO = JSON.parse(readFileSync('test/fixtures/neuro-deploy.json', 'utf8')) as DeployRecipe;

/** Each step of neuro's recipe, and whether `when` runs it for these changed files. */
const decide = (files: string[]): Record<string, boolean> =>
  Object.fromEntries(NEURO.steps.map((s) => [s.name, matchesWhen(s.when, files).run]));

const ALWAYS = { 'fast-forward live': true, 'push to pi5': true, 'merge on pi5': true, 'check pi5 HEAD': true, 'check live version': true };
const NONE = { 'build frontend on pi5': false, 'build vesta': false, 'upload vesta to Netlify': false, 'restart backend': false };

describe("when, with neuro's recipe", () => {
  it('is a valid recipe', () => {
    expect(checkRecipe(NEURO)).toBeNull();
  });

  it('frontend only: only the frontend build among the when steps', () => {
    expect(decide(['frontend/src/x.js'])).toEqual({ ...ALWAYS, ...NONE, 'build frontend on pi5': true });
  });

  it('vesta only: the vesta build and the Netlify upload', () => {
    expect(decide(['vesta/src/x.jsx'])).toEqual({ ...ALWAYS, ...NONE, 'build vesta': true, 'upload vesta to Netlify': true });
  });

  it('shared: vesta, Netlify and the backend restart, not the frontend', () => {
    expect(decide(['shared/x.cjs'])).toEqual({ ...ALWAYS, ...NONE, 'build vesta': true, 'upload vesta to Netlify': true, 'restart backend': true });
  });

  it('backend: only the restart', () => {
    expect(decide(['backend/routes/x.js'])).toEqual({ ...ALWAYS, ...NONE, 'restart backend': true });
  });

  it.each([[['backend/routes/x.test.js']], [['docs/x.md']], [['backend/test-support/fake.js', 'backend/README.md', 'backend/x.test.cjs']]])(
    'tests or docs only (%j): every when step skips, the checks still run',
    (files) => {
      expect(decide(files)).toEqual({ ...ALWAYS, ...NONE });
    },
  );

  it('a backend change beside a test still restarts', () => {
    expect(decide(['backend/routes/x.test.js', 'backend/routes/x.js'])['restart backend']).toBe(true);
  });

  it('says why a step skips or runs', () => {
    const restart = NEURO.steps.find((s) => s.name === 'restart backend');
    const frontend = NEURO.steps.find((s) => s.name === 'build frontend on pi5');
    expect(matchesWhen(frontend?.when, ['docs/x.md'])).toEqual({ run: false, why: 'nothing under frontend/ changed' });
    expect(matchesWhen(restart?.when, ['backend/x.test.js']).why).toBe(
      'nothing under backend/, shared/ changed (not counting *.test.js, *.test.cjs, *.test.mjs, *.md, backend/test-support/)',
    );
    expect(matchesWhen(frontend?.when, [])).toEqual({ run: false, why: 'no files changed' });
    expect(matchesWhen(frontend?.when, ['frontend/a.js', 'frontend/b.js'])).toEqual({ run: true, why: 'frontend/a.js and 1 more changed' });
    expect(matchesWhen(undefined, [])).toEqual({ run: true, why: 'always runs' });
  });

  it('a pattern with * matches the whole path; one without is a prefix', () => {
    expect(pathMatches('*.md', 'docs/a.md')).toBe(true);
    expect(pathMatches('*.md', 'docs/a.mdx')).toBe(false);
    expect(pathMatches('frontend/', 'frontend/src/a.js')).toBe(true);
    expect(pathMatches('frontend/', 'frontends/a.js')).toBe(false);
    expect(pathMatches('assets/index-*.js', 'assets/index-AbC12.js')).toBe(true);
    expect(pathMatches('assets/index-*.js', 'assets/index-AbC12.js.map')).toBe(false);
  });
});

describe('checkRecipe', () => {
  const ok = { deployedSha: { command: 'git rev-parse HEAD' }, steps: [{ name: 'a', type: 'run', command: 'x' }] };

  it('refuses an unknown type, naming the step', () => {
    expect(checkRecipe({ ...ok, steps: [{ name: 'a', type: 'scp', command: 'x' }] })).toContain('step a has an unknown type (scp)');
  });

  it('refuses a missing field', () => {
    expect(checkRecipe({ ...ok, steps: [{ name: 'a', type: 'ssh', command: 'x' }] })).toBe('step a (ssh) needs host');
    expect(checkRecipe({ ...ok, steps: [{ name: 'n', type: 'netlify', folder: 'd', site: 's' }] })).toBe('step n (netlify) needs check');
    expect(checkRecipe({ ...ok, steps: [{ type: 'ff-trunk' }] })).toBe('step 1 needs a name');
    expect(checkRecipe({ steps: ok.steps })).toBe('deployedSha needs a command');
    expect(checkRecipe({ ...ok, steps: [] })).toContain('at least one step');
    expect(checkRecipe(undefined)).toContain('deploy should be an object');
  });

  it('refuses a bad when, a duplicate name and a bad time limit', () => {
    expect(checkRecipe({ ...ok, steps: [{ name: 'a', type: 'ff-trunk', when: 'frontend/' }] })).toContain('when should be a list');
    expect(checkRecipe({ ...ok, steps: [{ name: 'a', type: 'ff-trunk', when: ['!*.md'] }] })).toContain("isn't an exclude");
    expect(checkRecipe({ ...ok, steps: [ok.steps[0], ok.steps[0]] })).toBe('two steps are called a');
    expect(checkRecipe({ ...ok, steps: [{ name: 'c', type: 'check-url', url: 'u', withinSeconds: 0 }] })).toContain('withinSeconds');
  });
});

describe('fill and redact', () => {
  it('fills <sha>, <sha7> and <from>', () => {
    expect(fill('git push x <sha>:y; v=<sha7>; from <from>', { sha: 'a'.repeat(40), sha7: 'a'.repeat(7), from: 'b'.repeat(40) })).toBe(
      `git push x ${'a'.repeat(40)}:y; v=${'a'.repeat(7)}; from ${'b'.repeat(40)}`,
    );
  });

  it('replaces every copy of a secret', () => {
    expect(redact('Bearer s3cret and s3cret again', ['s3cret'])).toBe('Bearer [hidden] and [hidden] again');
    expect(redact('nothing', [''])).toBe('nothing');
  });
});
