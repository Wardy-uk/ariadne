import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { type Job, createJob, waitsOnYou } from '../../src/core/job.js';
import { transition } from '../../src/core/machine.js';
import { type ExtraRepo, MAX_REPOS, PER_REPO_FIELDS, emptyRepoPr, extrasOf, primaryPrOf, reposOf } from '../../src/core/multirepo.js';

const base = (): Job => createJob({ id: 'j', request: 'r', kind: 'build', repoPath: 'C:/repos/primary', baseBranch: 'main' }, 'T0');
const extra = (name: string, after: string | null = null): ExtraRepo => ({
  name,
  repoPath: `C:/repos/${name}`,
  baseBranch: 'trunk',
  prRemote: 'origin',
  after,
});

describe('multi-repo jobs: the data model (MR1)', () => {
  it('has at most three repos in all', () => {
    expect(MAX_REPOS).toBe(3);
  });

  it('gives a job no extras by itself: a new job and every move of the machine leave the field out', () => {
    const job = base();
    expect('extras' in job).toBe(false);
    expect(extrasOf(job)).toEqual([]);
    const moved = transition(job, { type: 'SlotGranted' }, 'T1').job;
    expect('extras' in moved).toBe(false);
    expect(extrasOf(moved)).toEqual([]);
  });

  it('reads a job saved before extras (no field) and one with an empty list as the same single-repo job', () => {
    const old = base();
    const empty = { ...base(), extras: [] };
    expect(extrasOf(old)).toEqual([]);
    expect(extrasOf(empty)).toEqual([]);
    expect(reposOf(empty, 'primary')).toEqual(reposOf(old, 'primary'));
  });

  it("gives a single-repo job one repo whose PR state is the job's own fields, reading what they read", () => {
    const job: Job = {
      ...base(),
      stage: 'pr',
      prUrl: 'https://github.com/o/r/pull/7',
      prOpenedAt: 'T5',
      prMerge: { state: 'mergeable', files: [], at: 'T6', pr: 'open', checks: { total: 2, passed: 2, pending: [], failed: [] } },
      prDraft: { title: 't', body: 'b' },
      mergeWhenReady: { at: 'T7' },
      mergeError: 'nope',
      deploy: { sha: 'abc1234', repo: 'primary', restart: false, state: 'done', steps: [], log: null, error: null, waitingFor: null },
    };
    const repos = reposOf(job, 'primary');
    expect(repos).toHaveLength(1);
    expect(repos[0]).toEqual({
      name: 'primary',
      primary: true,
      repoPath: 'C:/repos/primary',
      baseBranch: 'main',
      prRemote: null,
      after: null,
      pr: {
        url: 'https://github.com/o/r/pull/7',
        state: 'open',
        merge: job.prMerge,
        sha: 'abc1234',
        openedAt: 'T5',
        prDraft: { title: 't', body: 'b' },
        deploy: job.deploy,
        mergeWhenReady: { at: 'T7' },
        merging: null,
        mergeError: 'nope',
      },
    });
  });

  it('reads the primary of a job saved before the optional PR fields as nothing yet', () => {
    const { prDraft: _a, deploy: _b, mergeWhenReady: _c, merging: _d, mergeError: _e, ...old } = base();
    expect(primaryPrOf(old as Job)).toEqual(emptyRepoPr());
  });

  it("lists a multi-repo job's repos primary first, then the extras as stored, each with its own PR state", () => {
    const withPr: ExtraRepo = { ...extra('b', 'primary'), pr: { ...emptyRepoPr(), url: 'https://github.com/o/b/pull/3', state: 'draft' } };
    const job: Job = { ...base(), prUrl: 'https://github.com/o/a/pull/1', extras: [withPr, extra('c', 'b')] };
    const repos = reposOf(job, 'primary');
    expect(repos.map((r) => [r.name, r.primary, r.after, r.prRemote])).toEqual([
      ['primary', true, null, null],
      ['b', false, 'primary', 'origin'],
      ['c', false, 'b', 'origin'],
    ]);
    expect(repos[0]?.pr.url).toBe('https://github.com/o/a/pull/1');
    expect(repos[1]?.pr).toMatchObject({ url: 'https://github.com/o/b/pull/3', state: 'draft' });
    // An extra with no PR yet has an empty one, and the primary's fields are never read for it.
    expect(repos[2]?.pr).toEqual(emptyRepoPr());
  });

  describe('waitsOnYou is unchanged by extras', () => {
    const waiting = (patch: Partial<Job>): Job => ({ ...base(), ...patch });
    const jobs: [string, Job][] = [
      ['nothing', waiting({})],
      ['a question', waiting({ waiting: { kind: 'question', text: 'which?' } })],
      ['a stop', waiting({ stopped: { reason: 'it failed' } })],
      ['a new repo being made', waiting({ waiting: { kind: 'create-remote', state: 'creating' } as never })],
      ['a Jira write proposed', waiting({ jiraWrites: [{ id: 'w', ticket: 'ND-1', kind: 'assign', value: 'me', comment: null, title: 't', state: 'proposed', result: null }] })],
      ['a deploy asking', waiting({ deploy: { sha: null, repo: 'r', restart: false, state: 'asking', steps: [], log: null, error: null, waitingFor: null } })],
      ['a mirror issue', waiting({ mirrorIssues: [{ remote: 'gh', kind: 'push', why: 'no' }] })],
      ['cleared', waiting({ stopped: { reason: 'x' }, cleared: { at: 'T9', auto: false } })],
    ];
    for (const [name, job] of jobs) {
      it(`reads the same with no extras, an empty list or two extras: ${name}`, () => {
        const waits = waitsOnYou(job);
        expect(waitsOnYou({ ...job, extras: [] })).toBe(waits);
        expect(waitsOnYou({ ...job, extras: [extra('b'), extra('c', 'b')] })).toBe(waits);
      });
    }
    it('says which of them wait, so the comparison is not of two falses', () => {
      expect(jobs.filter(([, j]) => waitsOnYou(j)).map(([n]) => n)).toEqual(['a question', 'a stop', 'a Jira write proposed', 'a deploy asking', 'a mirror issue']);
    });
  });

  describe('the fields that become per-repo (docs/multi-repo.md)', () => {
    const page = readFileSync('docs/multi-repo.md', 'utf8').replace(/\r\n/g, '\n');
    const section = page.slice(page.indexOf('## Fields that become per-repo'), page.indexOf('\n## ', page.indexOf('## Fields that become per-repo') + 5));

    it('lists each field once, with the part that moves it', () => {
      const names = PER_REPO_FIELDS.map((f) => f.field);
      expect(new Set(names).size).toBe(names.length);
      for (const f of PER_REPO_FIELDS) expect(f.part).toMatch(/^MR(1|2|3|4|5|6|7|8|9|10|11|12)$/);
    });

    it('is held to the design page: every listed field is in its section, and every field in its table is listed', () => {
      expect(section.length).toBeGreaterThan(0);
      for (const f of PER_REPO_FIELDS) expect(section, f.field).toContain(`| \`${f.field}\` |`);
      const inPage = [...section.matchAll(/^\| `(\w+)` \|/gm)].map((m) => m[1]);
      expect(inPage.sort()).toEqual(PER_REPO_FIELDS.map((f) => f.field as string).sort());
    });

    it('says in the page that each primary field is the job\u2019s own and unchanged', () => {
      expect(section).toContain('A job with no extras reads each of these exactly as it always did');
    });
  });
});
