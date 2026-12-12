import { describe, expect, it } from 'vitest';
import { isCloneUrl, matchRepo } from '../../src/app/board.js';
import { investigationOf, jobFromBox, newRepoJobOf, ticketKeyIn } from '../../src/app/request.js';

describe('the box with New repo…', () => {
  it('needs the request, which is the repo’s purpose; a ticket key still makes it a ticket job', () => {
    expect(newRepoJobOf('  ')).toContain('Type what the new repo is for');
    expect(newRepoJobOf('Build a thing', () => 'job-1')).toEqual({ id: 'job-1', request: 'Build a thing', kind: 'build', ticketKey: null });
    expect(newRepoJobOf('Read ND-905 and start it fresh', () => 'nd-905-1')).toMatchObject({ kind: 'ticket', ticketKey: 'ND-905' });
  });
});

const repos = [
  { name: 'neuro', path: 'C:/r/nuero' },
  { name: 'work-loop-scratch', path: 'C:/r/scratch' },
];
const id = (key: string | null): string => `${key ?? 'job'}-1`;

describe('the one box', () => {
  it('makes a ticket job from a ticket key, in the repo picked', () => {
    expect(jobFromBox('Read ND-1244, find the problem and fix it', repos, 'C:/r/nuero', id)).toEqual({
      id: 'ND-1244-1',
      request: 'Read ND-1244, find the problem and fix it',
      kind: 'ticket',
      ticketKey: 'ND-1244',
      repoPath: 'C:/r/nuero',
    });
  });

  it('makes a build job from plain words, in the repo the text names', () => {
    expect(jobFromBox('Build a feature in NEURO that snoozes reminders', repos, null, id)).toMatchObject({
      kind: 'build',
      ticketKey: null,
      repoPath: 'C:/r/nuero',
    });
    expect(jobFromBox('In work-loop-scratch, add a farewell', repos, null, id)).toMatchObject({ repoPath: 'C:/r/scratch' });
  });

  it('asks for the repo when the text names none, or more than one', () => {
    expect(jobFromBox('Add a greeting', repos, null, id)).toBe('The request names no repo: pick the repo.');
    expect(jobFromBox('Port neuro code to work-loop-scratch', repos, null, id)).toBe('The request names neuro and work-loop-scratch: pick the repo.');
    expect(jobFromBox('neuroscience notes', repos, null, id)).toBe('The request names no repo: pick the repo.');
  });

  it('takes a ticket key typed in lower case, and keeps it upper case', () => {
    expect(jobFromBox('read nd-905, find the problem and fix it', repos, 'C:/r/nuero', id)).toMatchObject({
      kind: 'ticket',
      ticketKey: 'ND-905',
    });
    expect(jobFromBox('make the neuro output utf-8', repos, null, id)).toMatchObject({ kind: 'build', ticketKey: null });
  });

  it('asks for the repo of a ticket job that names none, never picking one itself', () => {
    expect(jobFromBox('read nd-905, find the problem and fix it', repos, null, id)).toBe('The request names no repo: pick the repo.');
  });

  it('refuses an empty box', () => {
    expect(jobFromBox('   ', repos, null, id)).toContain('Type what you want done');
  });

  it('makes ids that fit a branch name', () => {
    const made = jobFromBox('Fix ND-12 in neuro', repos, null);
    expect(typeof made !== 'string' && made.id).toMatch(/^nd-12-[0-9a-f]{6}$/);
  });
});

describe('a ticket key in the text', () => {
  it('is found as people type it, upper-cased, and utf-8 is not one', () => {
    expect(ticketKeyIn('please look at nd-905 today')).toBe('ND-905');
    expect(ticketKeyIn('the file is utf-8')).toBeNull();
  });
});

describe('investigating first', () => {
  it('makes a job with no repo for a ticket', () => {
    expect(investigationOf('Read ND-917, find the problem and fix it.', 'ND-917', () => 'nd-917-abc')).toEqual({
      id: 'nd-917-abc',
      request: 'Read ND-917, find the problem and fix it.',
      kind: 'investigate',
      ticketKey: 'ND-917',
      repoPath: '',
      baseBranch: '',
    });
  });

  it('matches the repo found to a known one by name, folder or clone URL, and only when one matches', () => {
    const repos = [
      { name: 'hub', path: 'C:/r/members-hub' },
      { name: 'leadpro-admin', path: 'C:/r/leadpro-admin' },
    ];
    expect(matchRepo('Hub', repos)?.path).toBe('C:/r/members-hub');
    expect(matchRepo('members-hub', repos)?.path).toBe('C:/r/members-hub');
    expect(matchRepo('https://dev.azure.com/o/p/_git/leadpro-admin', repos)?.name).toBe('leadpro-admin');
    expect(matchRepo('git@github.com:o/leadpro-admin.git', repos)?.name).toBe('leadpro-admin');
    expect(matchRepo('yomdel', repos)).toBeNull();
    expect(isCloneUrl('https://dev.azure.com/o/p/_git/yomdel')).toBe(true);
    expect(isCloneUrl('yomdel')).toBe(false);
  });

  it('offers to clone a GitHub repo an investigation found that the app does not know, with its URL filled in', async () => {
    // ND-615: leadpro-admin found by gh search, but not in repos.json. RepoFound opens Add a repo with initialUrl
    // when matchRepo is null and isCloneUrl is true.
    const { parseFound } = await import('../../src/runner/handover.js');
    const others = [{ name: 'hub', path: 'C:/r/members-hub' }];
    for (const url of ['https://github.com/PropertyTechnology/leadpro-admin.git', 'https://github.com/PropertyTechnology/leadpro-admin']) {
      const found = parseFound(`Repo: ${url}\nWhy: the admin site's Node version`);
      expect(found?.repo).toBe(url);
      expect(matchRepo(url, others), url).toBeNull();
      expect(isCloneUrl(url), url).toBe(true);
      expect(matchRepo(url, [...others, { name: 'leadpro-admin', path: 'C:/r/leadpro-admin' }])?.name, url).toBe('leadpro-admin');
    }
  });
});
