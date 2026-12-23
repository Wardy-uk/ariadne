// Multi-repo size, MR5 (docs/multi-repo.md, "Size, tests and review"): each repo against its own limits, the job against its
// own, and a single-repo job's sizing exactly as it was.

import { describe, expect, it } from 'vitest';
import {
  DEFAULT_JOB_LIMITS,
  DEFAULT_LIMITS,
  type FileChange,
  type JobLimits,
  type RepoMeasure,
  type SizeLimits,
  WHOLE_JOB,
  breachLine,
  breachesLine,
  breachesOf,
  jobBreachesOf,
  jobLimitsOf,
  jobLiftedAfterFix,
  jobMeasureOf,
  jobTotalMeasure,
  jobTotals,
  limitsOf,
  measureDiff,
  measureList,
  measureListByRepo,
  parseFileList,
  sizeWhyLine,
} from '../../src/core/size.js';

const change = (path: string, added = 1): FileChange => ({ path, added, deleted: 0 });
const files = (prefix: string, n: number, lines = 1): FileChange[] => Array.from({ length: n }, (_, i) => change(`${prefix}/f${i}.ts`, lines));
const part = (repo: string, changes: FileChange[], limits: SizeLimits = DEFAULT_LIMITS): RepoMeasure => ({ repo, limits, measure: measureDiff(changes, limits) });
const job = (parts: RepoMeasure[], limits: JobLimits = DEFAULT_JOB_LIMITS) => jobMeasureOf(parts, limits);
const roomy = (files: number, lines: number): SizeLimits => ({ ...DEFAULT_LIMITS, files, lines });

describe('each repo against its own limits', () => {
  it('a migration file in repo B breaches for B only, and the line names B', () => {
    const j = job([part('api', [change('src/a.ts')]), part('web', [change('db/migrations/0042.sql', 3)])]);
    const breaches = jobBreachesOf(j);
    expect(breaches).toEqual([{ limit: 'neverSmall', measure: 1, max: null, paths: ['db/migrations/0042.sql'], repo: 'web' }]);
    expect(breachLine(breaches[0]!)).toBe('web: touches a migration or schema file: db/migrations/0042.sql');
    expect(sizeWhyLine(breaches, false)).toBe('web: touches a migration or schema file: db/migrations/0042.sql');
    expect(breaches.some((b) => b.repo === 'api')).toBe(false);
  });

  it("a repo's own `small` settings hold for that repo alone", () => {
    const tight = limitsOf({ small: { files: 2, lines: 50 } }) as SizeLimits;
    const j = job([part('api', files('src', 3), tight), part('web', files('src', 3))]);
    expect(jobBreachesOf(j).map((b) => [b.limit, b.repo])).toEqual([['files', 'api']]);
    expect(breachesLine(jobBreachesOf(j))).toBe('api: 3 files (limit 2)');
  });

  it("each repo's lock and generated files are left out, as for one repo", () => {
    const j = job([part('api', [...files('src', 5), change('package-lock.json', 9000)]), part('web', [change('dist/app.js', 9000)])]);
    expect(jobBreachesOf(j)).toEqual([]);
  });
});

describe('the whole job', () => {
  it('two repos each under their own limits but over 12 files together raise the card as "whole job"', () => {
    const limits = roomy(8, 400);
    const j = job([part('api', files('src', 7), limits), part('web', files('src', 7), limits)]);
    const breaches = jobBreachesOf(j);
    expect(breaches).toEqual([{ limit: 'files', measure: 14, max: 12, paths: [], wholeJob: true }]);
    expect(breachLine(breaches[0]!)).toBe('whole job: 14 files (limit 12)');
    expect(breaches.some((b) => b.repo !== undefined)).toBe(false);
  });

  it('or over 450 changed lines together', () => {
    const limits = roomy(8, 400);
    const j = job([part('api', [change('src/a.ts', 300)], limits), part('web', [change('src/b.ts', 300)], limits)]);
    const breaches = jobBreachesOf(j);
    expect(breaches).toEqual([{ limit: 'lines', measure: 600, max: 450, paths: [], wholeJob: true }]);
    expect(breachLine(breaches[0]!)).toBe('whole job: 600 changed lines (limit 450)');
  });

  it('exactly 12 files and exactly 450 lines pass', () => {
    const limits = roomy(8, 400);
    const j = job([part('api', files('src', 6, 40), limits), part('web', [...files('src', 5, 40), change('src/big.ts', 10)], limits)]);
    expect(jobTotals(j)).toEqual({ files: 12, lines: 450 });
    expect(jobBreachesOf(j)).toEqual([]);
  });

  it('a fourth repo raises the card (the plan or brief names a repo the job does not have)', () => {
    const repos = [
      { name: 'api', limits: DEFAULT_LIMITS },
      { name: 'web', limits: DEFAULT_LIMITS },
      { name: 'shared', limits: DEFAULT_LIMITS },
    ];
    const list = parseFileList('## Files\n- src/a.ts\n- web:src/b.ts\n- shared:src/c.ts\n- billing:src/d.ts\n')!;
    const j = measureListByRepo(list, repos, DEFAULT_JOB_LIMITS);
    const breaches = jobBreachesOf(j);
    expect(breaches).toEqual([{ limit: 'repos', measure: 4, max: 3, paths: ['billing:src/d.ts'], wholeJob: true }]);
    expect(breachLine(breaches[0]!)).toBe('whole job: touches 4 repos (limit 3): billing:src/d.ts');
  });

  it('a brief naming a repo that is not in the job still breaches repos, even with room under the limit', () => {
    const repos = [{ name: 'api', limits: DEFAULT_LIMITS }, { name: 'web', limits: DEFAULT_LIMITS }];
    const j = measureListByRepo(parseFileList('## Files\n- src/a.ts\n- billing:src/d.ts\n')!, repos, DEFAULT_JOB_LIMITS);
    const breaches = jobBreachesOf(j);
    expect(breaches.map((b) => [b.limit, b.wholeJob])).toEqual([['repos', true]]);
    expect(breachLine(breaches[0]!)).toBe("whole job: touches a repo the job doesn't have: billing:src/d.ts");
  });

  it('a file named in a repo the job has is that repo\'s own, and the other repos\' files are not strays', () => {
    const repos = [{ name: 'api', limits: DEFAULT_LIMITS }, { name: 'Web', limits: DEFAULT_LIMITS }];
    const j = measureListByRepo(parseFileList('## Files\n- src/a.ts (~10 lines)\n- web:src/b.ts (~20 lines)\n- WEB:db/0001.sql\n')!, repos, DEFAULT_JOB_LIMITS);
    expect(j.strays.repos).toEqual([]);
    expect(j.parts.map((p) => [p.repo, p.measure.files])).toEqual([['api', 1], ['Web', 2]]);
    expect(jobBreachesOf(j).map((b) => [b.limit, b.repo])).toEqual([['neverSmall', 'Web']]);
    expect(jobTotals(j)).toEqual({ files: 3, lines: 30 });
  });

  it('the whole job counts a stray repo\'s files too, as one repo\'s list counts another repo\'s', () => {
    const repos = [{ name: 'api', limits: roomy(20, 900) }];
    const list = parseFileList(`## Files\n${files('src', 8).map((c) => `- ${c.path}`).join('\n')}\n${files('x', 5).map((c) => `- billing:${c.path}`).join('\n')}\n`)!;
    const j = measureListByRepo(list, repos, DEFAULT_JOB_LIMITS);
    expect(jobTotals(j).files).toBe(13);
    expect(jobBreachesOf(j).map((b) => [b.limit, b.wholeJob])).toEqual([['repos', true], ['files', true]]);
  });

  it('the job totals as one measure, for the plan card', () => {
    const j = job([part('api', [change('src/a.ts', 5)]), part('web', [change('db/schema.sql', 7)])]);
    expect(jobTotalMeasure(j)).toMatchObject({ files: 2, lines: 12, estimated: false, neverSmall: ['web:db/schema.sql'], otherRepos: [] });
  });
});

describe("the whole-job limit is overridden in the primary repo's settings", () => {
  it('is 3 repos, 12 files and 450 lines with nothing set', () => {
    expect(jobLimitsOf({})).toEqual({ repos: 3, files: 12, lines: 450 });
    expect(DEFAULT_JOB_LIMITS).toEqual({ repos: 3, files: 12, lines: 450 });
  });

  it('takes `jobSmall` field by field, over the defaults', () => {
    expect(jobLimitsOf({ jobSmall: { files: 20 } })).toEqual({ repos: 3, files: 20, lines: 450 });
    const raised = jobLimitsOf({ jobSmall: { files: 20, lines: 900 } }) as JobLimits;
    const limits = roomy(30, 900);
    const j = job([part('api', files('src', 8, 50), limits), part('web', files('src', 8, 50), limits)], raised);
    expect(jobTotals(j)).toEqual({ files: 16, lines: 800 });
    expect(jobBreachesOf(j)).toEqual([]);
    // The same work against the defaults is over, as the card would say.
    expect(jobBreachesOf(job(j.parts)).map((b) => [b.limit, b.wholeJob])).toEqual([['files', true], ['lines', true]]);
  });

  it('refuses a value it cannot read, naming it, and never falls back to the default', () => {
    expect(jobLimitsOf({ jobSmall: [] })).toHaveProperty('error');
    expect(jobLimitsOf({ jobSmall: { files: 0 } })).toEqual({ error: '"jobSmall.files" is 0: it should be a whole number above 0' });
    expect(jobLimitsOf({ jobSmall: { size: 3 } })).toEqual({ error: '"jobSmall" has "size": only "repos", "files" and "lines" are read' });
  });

  it('a lower repos limit is held to as well', () => {
    const j = job([part('api', [change('a.ts')]), part('web', [change('b.ts')])], { repos: 1, files: 12, lines: 450 });
    expect(jobBreachesOf(j)).toEqual([{ limit: 'repos', measure: 2, max: 1, paths: [], wholeJob: true }]);
    expect(breachLine(jobBreachesOf(j)[0]!)).toBe('whole job: touches 2 repos (limit 1)');
  });
});

describe('carrying on past a multi-repo breach lifts it where it was, and nowhere else', () => {
  it("B's files breach lifted does not lift A's, nor the whole job's", () => {
    const tight = roomy(2, 200);
    const j = job([part('api', files('src', 3), tight), part('web', files('src', 3), tight)]);
    const all = jobBreachesOf(j);
    expect(all.map((b) => [b.limit, b.repo])).toEqual([['files', 'api'], ['files', 'web']]);
    const carried = all.filter((b) => b.repo === 'web');
    expect(jobBreachesOf(j, carried).map((b) => b.repo)).toEqual(['api']);
    expect(jobBreachesOf(j, [{ limit: 'files', measure: 6, max: 12, paths: [], wholeJob: true }]).map((b) => b.repo)).toEqual(['api', 'web']);
  });

  it('after a fix a lifted limit holds only while that place is within 1.5 times what was seen', () => {
    const tight = roomy(2, 900);
    const seen = [{ limit: 'files' as const, measure: 4, max: 2, paths: [], repo: 'web' }];
    const within = job([part('api', files('src', 1), tight), part('web', files('src', 6), tight)]);
    expect(jobLiftedAfterFix(seen, within)).toEqual(seen);
    const past = job([part('api', files('src', 1), tight), part('web', files('src', 7), tight)]);
    expect(jobLiftedAfterFix(seen, past)).toEqual([]);
    // Another repo's growth does not matter to it.
    const other = job([part('api', files('src', 9), tight), part('web', files('src', 4), tight)]);
    expect(jobLiftedAfterFix(seen, other)).toEqual(seen);
  });
});

describe('a single-repo job is sized exactly as it was', () => {
  it('its breaches carry neither a repo nor a whole-job mark, and read as they always did', () => {
    const m = measureDiff([...files('src', 6), change('db/0001.sql')], DEFAULT_LIMITS);
    const breaches = breachesOf(m, DEFAULT_LIMITS);
    expect(breaches).toEqual([
      { limit: 'files', measure: 7, max: 5, paths: [] },
      { limit: 'neverSmall', measure: 1, max: null, paths: ['db/0001.sql'] },
    ]);
    for (const b of breaches) expect(Object.keys(b)).not.toContain('repo');
    for (const b of breaches) expect(Object.keys(b)).not.toContain('wholeJob');
    expect(breachesLine(breaches)).toBe('7 files (limit 5); touches a migration or schema file: db/0001.sql');
  });

  it('a list naming another repo still breaches repos with the old words', () => {
    const m = measureList(parseFileList('## Files\n- src/a.ts\n- billing:src/d.ts\n')!, DEFAULT_LIMITS);
    const breaches = breachesOf(m, DEFAULT_LIMITS);
    expect(breaches).toEqual([{ limit: 'repos', measure: 2, max: 1, paths: ['billing:src/d.ts'] }]);
    expect(breachLine(breaches[0]!)).toBe('touches more than one repo: billing:src/d.ts');
  });

  it('whole-job is a separate name that no single-repo line contains', () => {
    const m = measureDiff(files('src', 20), DEFAULT_LIMITS);
    expect(breachesLine(breachesOf(m, DEFAULT_LIMITS))).not.toContain(WHOLE_JOB);
  });
});
