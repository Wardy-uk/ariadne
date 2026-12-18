import { describe, expect, it } from 'vitest';
import {
  DEFAULT_LIMITS,
  type FileChange,
  type SizeLimits,
  type SizeMeasure,
  parseProjectLimits,
  breachLine,
  breachesLine,
  breachesOf,
  isExcluded,
  limitsOf,
  measureDiff,
  measureLine,
  measureList,
  parseFileList,
  parseNumstat,
} from '../../src/core/size.js';

const limits = DEFAULT_LIMITS;
const change = (path: string, added = 1, deleted = 0): FileChange => ({ path, added, deleted });
const many = (n: number, lines = 1): FileChange[] => Array.from({ length: n }, (_, i) => change(`src/f${i}.ts`, lines));

describe('what counts as small (checks 9 and 10)', () => {
  it('exactly 5 files and exactly 200 lines pass', () => {
    const m = measureDiff([...many(4, 1), change('src/big.ts', 196)], limits);
    expect(m.files).toBe(5);
    expect(m.lines).toBe(200);
    expect(breachesOf(m, limits)).toEqual([]);
  });

  it('a 6th file hands off, and so does a 201st line (added plus deleted)', () => {
    const six = breachesOf(measureDiff(many(6), limits), limits);
    expect(six).toEqual([{ limit: 'files', measure: 6, max: 5, paths: [] }]);
    expect(breachLine(six[0]!)).toBe('6 files (limit 5)');
    const lines = breachesOf(measureDiff([change('a.ts', 100, 101)], limits), limits);
    expect(lines).toEqual([{ limit: 'lines', measure: 201, max: 200, paths: [] }]);
    expect(breachLine(lines[0]!)).toBe('201 changed lines (limit 200)');
  });

  it('any migration, schema file or .sql hands off, however small', () => {
    for (const path of ['db/migrations/0042_add_x.sql', 'src/Migrations/20261214_Init.cs', 'prisma/schema.prisma', 'sql/report.sql', 'src/Schema/user.ts']) {
      const b = breachesOf(measureDiff([change(path)], limits), limits);
      expect(b, path).toHaveLength(1);
      expect(b[0]?.limit).toBe('neverSmall');
      expect(b[0]?.paths).toEqual([path]);
    }
    expect(breachLine(breachesOf(measureDiff([change('db/0042.sql')], limits), limits)[0]!)).toBe('touches a migration or schema file: db/0042.sql');
  });

  it('a file in another repo (repo:path) is more than one repo', () => {
    const m = measureList(parseFileList('## Files\n- src/a.ts\n- billing:src/b.ts\n') ?? [], limits);
    expect(m.otherRepos).toEqual(['billing:src/b.ts']);
    const b = breachesOf(m, limits);
    expect(b.map((x) => x.limit)).toEqual(['repos']);
    expect(breachLine(b[0]!)).toBe('touches more than one repo: billing:src/b.ts');
  });

  it('lock files and generated files are counted in neither files nor lines', () => {
    const m = measureDiff(
      [
        change('src/a.ts', 10),
        change('package-lock.json', 4000),
        change('web/yarn.lock', 900),
        change('pnpm-lock.yaml', 900),
        change('dist/app.js', 900),
        change('web/dist/app.js', 900),
        change('wwwroot/app.min.js', 900),
        change('Data/Model.Designer.cs', 900),
        change('api/client.generated.ts', 900),
      ],
      limits,
    );
    expect(m.files).toBe(1);
    expect(m.lines).toBe(10);
    expect(isExcluded('src/distance.ts')).toBe(false);
    expect(isExcluded('packages/x/package-lock.json')).toBe(true);
  });

  it('binary files count as 0 lines, and parseNumstat reads git output', () => {
    const out = '3\t1\tsrc/a.ts\n-\t-\tassets/logo.png\n10\t0\tdocs/x.md\n';
    const parsed = parseNumstat(out);
    expect(parsed).toEqual([
      { path: 'src/a.ts', added: 3, deleted: 1 },
      { path: 'assets/logo.png', added: 0, deleted: 0 },
      { path: 'docs/x.md', added: 10, deleted: 0 },
    ]);
    const m = measureDiff(parsed, limits);
    expect(m.files).toBe(3);
    expect(m.lines).toBe(14);
  });

  it('a limit Nick carried on past is lifted; another still trips', () => {
    const m = measureDiff([...many(6, 50)], limits);
    expect(breachesOf(m, limits).map((b) => b.limit)).toEqual(['files', 'lines']);
    expect(breachesOf(m, limits, ['files']).map((b) => b.limit)).toEqual(['lines']);
    expect(breachesOf(m, limits, ['files', 'lines'])).toEqual([]);
  });

  it('the breaches read in one line, and the measure reads for the plan card', () => {
    const m = measureList(parseFileList('## Files\n- a.ts (~60 lines)\n- b.ts (~60 lines)\n') ?? [], limits);
    expect(measureLine(m, limits)).toBe('2 files (limit 5) · 120 lines estimated (limit 200)');
    expect(breachesLine(breachesOf(measureDiff([...many(9, 50)], limits), limits))).toBe('9 files (limit 5); 450 changed lines (limit 200)');
  });
});

describe('parseFileList', () => {
  it('reads paths, repo:path entries and estimates, and stops at the next heading', () => {
    const md = [
      '# Plan',
      '',
      '## Files',
      '',
      '- `src/core/size.ts` (~120 lines)',
      '- src/runner/runner.ts',
      '- billing:src/api.ts (~10 lines) - the other repo',
      '',
      '## Tests',
      '- test/x.test.ts',
    ].join('\n');
    expect(parseFileList(md)).toEqual([
      { path: 'src/core/size.ts', repo: null, lines: 120 },
      { path: 'src/runner/runner.ts', repo: null, lines: null },
      { path: 'src/api.ts', repo: 'billing', lines: 10 },
    ]);
  });

  it('is null with no Files section, and a Windows path is not a repo', () => {
    expect(parseFileList('# Plan\n\nnothing here')).toBeNull();
    expect(parseFileList('## Files\n- C:\\code\\a.ts')?.[0]?.repo).toBeNull();
  });

  it('a list with no estimates has no line count', () => {
    expect(measureList(parseFileList('## Files\n- a.ts\n- b.ts') ?? [], limits).lines).toBeNull();
  });
});

describe("a plan's ## Files list, beside its other sections", () => {
  it('measures the `## Files` section, not an earlier heading that starts with "Files"', () => {
    // The plan skill asks for "the files to change, and how" and, separately, the `## Files` list.
    const plan = [
      '# Plan',
      '',
      '## Files to change, and how',
      '',
      '- `src/a.ts`: add the helper',
      '- `src/b.ts`: call it',
      '',
      '## Files',
      '',
      ...Array.from({ length: 7 }, (_, i) => `- src/f${i}.ts (~10 lines)`),
      '',
    ].join('\n');
    const m = measureList(parseFileList(plan) ?? [], limits);
    expect(m.files).toBe(7);
    expect(breachesOf(m, limits).map((b) => b.limit)).toContain('files');
  });
});

describe("repos.json's small and neverSmall (check 10)", () => {
  it('missing is the defaults', () => {
    expect(limitsOf({})).toEqual(DEFAULT_LIMITS);
  });

  it('small changes the files and lines limits', () => {
    const l = limitsOf({ small: { files: 8, lines: 400 } }) as SizeLimits;
    expect(l.files).toBe(8);
    expect(l.lines).toBe(400);
    expect(breachesOf(measureDiff(many(8, 50), l), l)).toEqual([]);
    expect(breachesOf(measureDiff(many(9), l), l).map((b) => b.limit)).toEqual(['files']);
  });

  it('one limit alone keeps the other default', () => {
    expect(limitsOf({ small: { files: 2 } })).toMatchObject({ files: 2, lines: 200 });
  });

  it('neverSmall adds patterns to the defaults, with a deploy step`s when rules (a ! leaves a path out)', () => {
    const l = limitsOf({ neverSmall: ['config/prod/*', '!config/prod/readme.md'] }) as SizeLimits;
    expect(breachesOf(measureDiff([change('config/prod/db.json')], l), l)[0]?.paths).toEqual(['config/prod/db.json']);
    expect(breachesOf(measureDiff([change('config/prod/readme.md')], l), l)).toEqual([]);
    // The defaults still apply.
    expect(breachesOf(measureDiff([change('db/0001.sql')], l), l)).toHaveLength(1);
  });

  it('a bad value is an error naming it, never the default', () => {
    for (const bad of [{ small: { files: 0 } }, { small: { files: '5' } }, { small: { lines: 1.5 } }, { small: { rows: 3 } }, { small: 5 }, { small: [] }, { neverSmall: 'db/*' }, { neverSmall: [3] }, { neverSmall: [''] }]) {
      const l = limitsOf(bad);
      expect('error' in l, JSON.stringify(bad)).toBe(true);
    }
    expect((limitsOf({ small: { files: 0 } }) as { error: string }).error).toContain('small.files');
  });
});

describe('a project`s own limits (Options): project, then repo, then default', () => {
  const asLimits = (v: ReturnType<typeof limitsOf>): SizeLimits => v as SizeLimits;
  const other = (...repos: string[]): SizeMeasure => measureList(parseFileList(`## Files\n- src/a.ts\n${repos.map((r) => `- ${r}:src/x.ts`).join('\n')}\n`) ?? [], limits);

  it('no project gives 5, 200 and 1, and the repo`s small still applies (check 1)', () => {
    expect(limitsOf({})).toMatchObject({ files: 5, lines: 200, repos: 1 });
    expect(limitsOf({ small: { files: 8 } })).toMatchObject({ files: 8, lines: 200, repos: 1 });
    expect(limitsOf({ small: { files: 8 } }, null)).toMatchObject({ files: 8, lines: 200 });
  });

  it('the project wins per field, and a missing field inherits (check 2)', () => {
    expect(limitsOf({ small: { files: 8, lines: 300 } }, { files: 12 })).toMatchObject({ files: 12, lines: 300, repos: 1 });
    expect(limitsOf({}, { lines: 900, repos: 3 })).toMatchObject({ files: 5, lines: 900, repos: 3 });
  });

  it('null is no limit: 500 files and 100000 lines breach nothing, and the line says so (check 3)', () => {
    const l = asLimits(limitsOf({}, { files: null, lines: null }));
    const m = measureDiff(many(500, 200), l);
    expect(m.lines).toBe(100000);
    expect(breachesOf(m, l)).toEqual([]);
    expect(measureLine(m, l)).toBe('500 files (no limit) · 100000 lines (no limit)');
    expect(measureLine({ ...m, lines: 120, estimated: true }, { files: 3, lines: null })).toBe('500 files (limit 3) · 120 lines estimated (no limit)');
  });

  it('repos: 1 keeps the old wording, 2 allows one other repo but not two, null allows any (check 4)', () => {
    const one = asLimits(limitsOf({}));
    const b = breachesOf(other('billing'), one);
    expect(b).toEqual([{ limit: 'repos', measure: 2, max: 1, paths: ['billing:src/x.ts'] }]);
    expect(breachLine(b[0]!)).toBe('touches more than one repo: billing:src/x.ts');

    const two = asLimits(limitsOf({}, { repos: 2 }));
    expect(breachesOf(other('billing'), two)).toEqual([]);
    const over = breachesOf(other('billing', 'auth'), two);
    expect(over.map((x) => x.limit)).toEqual(['repos']);
    expect(breachLine(over[0]!)).toBe('touches 3 repos (limit 2): billing:src/x.ts, auth:src/x.ts');

    const none = asLimits(limitsOf({}, { repos: null }));
    expect(breachesOf(other('billing', 'auth', 'web', 'api'), none)).toEqual([]);
  });

  it('two files in the same other repo are still two repos, not three', () => {
    const m = measureList(parseFileList('## Files\n- src/a.ts\n- billing:src/x.ts\n- billing:src/y.ts\n') ?? [], limits);
    expect(breachesOf(m, asLimits(limitsOf({}, { repos: 2 })))).toEqual([]);
  });

  it('a breach saved before the repos limit (no max) reads as it did', () => {
    expect(breachLine({ limit: 'repos', measure: 1, max: null, paths: ['billing:src/x.ts'] })).toBe('touches more than one repo: billing:src/x.ts');
  });

  it('a migration or schema file breaches whatever the project sets, no limit included (check 5)', () => {
    const l = asLimits(limitsOf({}, { files: null, lines: null, repos: null }));
    const b = breachesOf(measureDiff([change('db/migrations/0042_add_x.sql')], l), l);
    expect(b.map((x) => x.limit)).toEqual(['neverSmall']);
    const repoOnly = asLimits(limitsOf({ neverSmall: ['config/prod/*'] }, { files: 99 }));
    expect(breachesOf(measureDiff([change('config/prod/db.json')], repoOnly), repoOnly).map((x) => x.limit)).toEqual(['neverSmall']);
  });

  it('parseProjectLimits takes whole numbers above 0 and null, known fields only', () => {
    expect(parseProjectLimits({ files: 3, lines: null })).toEqual({ limits: { files: 3, lines: null } });
    expect(parseProjectLimits({})).toEqual({ limits: {} });
    for (const bad of [{ files: 0 }, { files: -3 }, { lines: 2.5 }, { repos: '5' }, { rows: 3 }, 5, null, []]) {
      expect('error' in parseProjectLimits(bad), JSON.stringify(bad)).toBe(true);
    }
    expect((parseProjectLimits({ lines: 2.5 }) as { error: string }).error).toContain('"lines"');
  });
});
