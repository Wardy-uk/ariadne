import { describe, expect, it } from 'vitest';
import { isCloneUrl, matchRepo } from '../../src/app/board.js';
import {
  investigationFromBox,
  investigationOf,
  isTicketAsk,
  jobFromBox,
  leadingTicketKey,
  newRepoJobOf,
  planPhaseJobOf,
  ticketKeyIn,
  ticketOfBox,
  withTicketTitle,
} from '../../src/app/request.js';
import { ticketRequest } from '../../src/core/upnext.js';

describe('the box with New repo…', () => {
  it('needs the request, which is the repo’s purpose; only a leading ticket key makes it a ticket job', () => {
    expect(newRepoJobOf('  ')).toContain('Type what the new repo is for');
    expect(newRepoJobOf('Build a thing', () => 'job-1')).toEqual({ id: 'job-1', request: 'Build a thing', title: null, summary: null, kind: 'build', ticketKey: null });
    expect(newRepoJobOf('ND-905: start it fresh', () => 'nd-905-1')).toMatchObject({ kind: 'ticket', ticketKey: 'ND-905' });
    expect(newRepoJobOf('Read ND-905 and start it fresh', () => 'job-2')).toMatchObject({ kind: 'build', ticketKey: null });
  });
});

describe("a planning job, from New project or a project's Plan the next phase", () => {
  const BRIEF = String.raw`C:\Users\N\vault\Projects\ARIADNE — build jobs.md`;

  it('makes a planning job: no repo, no ticket, no base, with its project and brief', () => {
    expect(planPhaseJobOf('ARIADNE', BRIEF, '', () => 'job-1')).toEqual({
      id: 'job-1',
      request: `Plan a phase of ARIADNE from ${BRIEF}`,
      title: 'Plan ARIADNE: ARIADNE — build jobs',
      summary: null,
      kind: 'plan-phase',
      ticketKey: null,
      repoPath: '',
      baseBranch: '',
      planning: { project: 'ARIADNE', brief: BRIEF },
    });
  });

  it("takes Explorer's quoted path, and the box's text as a note to the planner", () => {
    const job = planPhaseJobOf(' New thing ', `"${BRIEF}"`, 'One phase per lane', () => 'job-1');
    expect(job).toMatchObject({ planning: { project: 'New thing', brief: BRIEF }, request: `Plan a phase of New thing from ${BRIEF}\n\nNick's note: One phase per lane` });
  });

  it('refuses an empty project, an empty brief or a path that is not full, with the reason', () => {
    expect(planPhaseJobOf('  ', BRIEF, '')).toBe('Name the project.');
    expect(planPhaseJobOf('ARIADNE', ' ', '')).toBe("Give the brief's full path: the note or file the phase is planned from.");
    expect(planPhaseJobOf('ARIADNE', 'Projects/brief.md', '')).toMatch(/Give the brief's full path, from the drive/);
    expect(planPhaseJobOf('ARIADNE', '//server/share/brief.md', '')).toMatchObject({ kind: 'plan-phase' });
  });
});

const repos = [
  { name: 'neuro', path: 'C:/r/nuero' },
  { name: 'work-loop-scratch', path: 'C:/r/scratch' },
];
const id = (key: string | null): string => `${key ?? 'job'}-1`;

describe('the one box', () => {
  it('marks the job hard when the box says so (check 11), and leaves it out otherwise', () => {
    expect(jobFromBox('fix the export', repos, 'C:/r/nuero', { id, hard: true })).toMatchObject({ hard: true });
    expect(jobFromBox('fix the export', repos, 'C:/r/nuero', { id })).not.toHaveProperty('hard');
  });

  it('makes a ticket job from a ticket key, in the repo picked', () => {
    expect(jobFromBox('ND-1244 find the problem and fix it', repos, 'C:/r/nuero', { id })).toEqual({
      id: 'ND-1244-1',
      request: 'ND-1244 find the problem and fix it',
      title: null,
      summary: null,
      kind: 'ticket',
      ticketKey: 'ND-1244',
      repoPath: 'C:/r/nuero',
    });
  });

  it('makes a build job from plain words, in the repo the text names', () => {
    expect(jobFromBox('Build a feature in NEURO that snoozes reminders', repos, null, { id })).toMatchObject({
      kind: 'build',
      ticketKey: null,
      repoPath: 'C:/r/nuero',
    });
    expect(jobFromBox('In work-loop-scratch, add a farewell', repos, null, { id })).toMatchObject({ repoPath: 'C:/r/scratch' });
  });

  it('asks for the repo when the text names none, or more than one', () => {
    expect(jobFromBox('Add a greeting', repos, null, { id })).toBe('The request names no repo: pick the repo.');
    expect(jobFromBox('Port neuro code to work-loop-scratch', repos, null, { id })).toBe('The request names neuro and work-loop-scratch: pick the repo.');
    expect(jobFromBox('neuroscience notes', repos, null, { id })).toBe('The request names no repo: pick the repo.');
  });

  it('takes a ticket key typed in lower case, and keeps it upper case', () => {
    expect(jobFromBox('nd-905 find the problem and fix it', repos, 'C:/r/nuero', { id })).toMatchObject({
      kind: 'ticket',
      ticketKey: 'ND-905',
    });
  });

  it('asks for the repo of a ticket job that names none, never picking one itself', () => {
    expect(jobFromBox('nd-905 find the problem and fix it', repos, null, { id })).toBe('The request names no repo: pick the repo.');
  });

  it('refuses an empty box', () => {
    expect(jobFromBox('   ', repos, null, { id })).toContain('Type what you want done');
  });

  it('makes ids that fit a branch name', () => {
    const made = jobFromBox('ND-12 in neuro', repos, null);
    expect(typeof made !== 'string' && !isTicketAsk(made) && made.id).toMatch(/^nd-12-[0-9a-f]{6}$/);
  });
});

describe('a ticket job from the box only when the text is the key, or starts with it', () => {
  it('makes a ticket job, with no question, from the key alone or first (check 8)', () => {
    for (const text of ['ND-615', 'nd-615', 'ND-615 fix the export', '  ND-615: fix the export']) {
      expect(jobFromBox(text, repos, 'C:/r/nuero', { id }), text).toMatchObject({ kind: 'ticket', ticketKey: 'ND-615', request: text.trim() });
    }
  });

  it('asks "Is this work on ND-615?" when the key is further in, and makes no job (check 9)', () => {
    const text = 'I was investigating ND-615 and the cards are too long';
    // Before the repo: the answer may change which repo it needs.
    expect(jobFromBox(text, repos, null, { id })).toEqual({ ask: 'Is this work on ND-615?', ticketKey: 'ND-615' });
    expect(jobFromBox(text, repos, 'C:/r/nuero', { id })).toEqual({ ask: 'Is this work on ND-615?', ticketKey: 'ND-615' });
    // The earlier rule's examples ask too: the key isn't first.
    expect(isTicketAsk(jobFromBox('Read ND-1244, find the problem and fix it', repos, 'C:/r/nuero', { id }))).toBe(true);
    expect(isTicketAsk(jobFromBox('read nd-905, find the problem and fix it', repos, 'C:/r/nuero', { id }))).toBe(true);
  });

  it('makes a ticket job on yes and a build job on no, with the request unchanged (check 9)', () => {
    const text = 'I was investigating ND-615 and the cards are too long';
    expect(jobFromBox(text, repos, 'C:/r/nuero', { id, ticket: 'ND-615' })).toMatchObject({ kind: 'ticket', ticketKey: 'ND-615', request: text });
    expect(jobFromBox(text, repos, 'C:/r/nuero', { id, ticket: null })).toMatchObject({ kind: 'build', ticketKey: null, request: text });
  });

  it('makes a build job, with no question, from text with no key (check 10)', () => {
    expect(jobFromBox('make the neuro output utf-8', repos, null, { id })).toMatchObject({ kind: 'build', ticketKey: null });
    expect(jobFromBox('make the output utf-8', repos, 'C:/r/nuero', { id })).toMatchObject({ kind: 'build', ticketKey: null });
  });

  it('makes a ticket job, with no question, from Up next or an investigation, whose request does not start with the key (check 11)', () => {
    const request = ticketRequest({ key: 'ND-917', summary: 'Export fails for large branches' });
    expect(request.startsWith('ND-917')).toBe(false);
    expect(jobFromBox(request, repos, 'C:/r/nuero', { id, ticket: 'ND-917' })).toMatchObject({ kind: 'ticket', ticketKey: 'ND-917', request });
  });

  it('finds the key the job is on: the one settled, else the leading one', () => {
    expect(leadingTicketKey('nd-615 fix it')).toBe('ND-615');
    expect(leadingTicketKey('fix nd-615')).toBeNull();
    expect(leadingTicketKey('utf-8 everywhere')).toBeNull();
    expect(ticketOfBox('fix nd-615')).toBeNull();
    expect(ticketOfBox('fix nd-615', 'nd-615')).toBe('ND-615');
    expect(ticketOfBox('ND-615 fix it', null)).toBeNull();
  });
});

describe("a ticket job's title from the box (check 2)", () => {
  const input = (): Exclude<ReturnType<typeof jobFromBox>, string | { ask: string }> => {
    const made = jobFromBox('ND-615', repos, 'C:/r/nuero', { id });
    if (typeof made === 'string' || isTicketAsk(made)) throw new Error('no job');
    return made;
  };

  it("is the key and the ticket's summary, under 60 characters", async () => {
    expect(await withTicketTitle(input(), async () => 'Update admin Node version')).toMatchObject({
      title: 'ND-615 · Update admin Node version',
      summary: 'Update admin Node version',
    });
    const long = await withTicketTitle(input(), async () => 'Update the admin site and every one of its build agents to the current Node LTS release');
    expect(long.title?.length).toBeLessThan(60);
    expect(long.title).toMatch(/^ND-615 · Update the admin .*\w…$/);
  });

  it('is the key alone when the summary cannot be read, and the job still starts', async () => {
    expect(await withTicketTitle(input(), async () => Promise.reject(new Error('twg is not signed in')))).toMatchObject({
      title: 'ND-615',
      kind: 'ticket',
      ticketKey: 'ND-615',
    });
  });

  it('leaves a job in plain words, or one titled already, alone, and reads nothing', async () => {
    let reads = 0;
    const read = async (): Promise<string> => {
      reads++;
      return 's';
    };
    const plain = jobFromBox('make the output utf-8', repos, 'C:/r/nuero', { id });
    if (typeof plain === 'string' || isTicketAsk(plain)) throw new Error('no job');
    expect(await withTicketTitle(plain, read)).toBe(plain);
    const titled = { ...input(), title: 'ND-615 · Already' };
    expect(await withTicketTitle(titled, read)).toBe(titled);
    expect(reads).toBe(0);
  });
});

describe('a ticket key in the text', () => {
  it('is found as people type it, upper-cased, and utf-8 is not one', () => {
    expect(ticketKeyIn('please look at nd-905 today')).toBe('ND-905');
    expect(ticketKeyIn('the file is utf-8')).toBeNull();
  });
});

describe('investigating first', () => {
  it('makes a job with no repo for a ticket, carrying its title', () => {
    expect(investigationOf('Read ND-917, find the problem and fix it.', 'ND-917', { id: () => 'nd-917-abc', title: 'ND-917 · Export fails', summary: 'Export fails' })).toEqual({
      id: 'nd-917-abc',
      request: 'Read ND-917, find the problem and fix it.',
      title: 'ND-917 · Export fails',
      summary: 'Export fails',
      kind: 'investigate',
      ticketKey: 'ND-917',
      repoPath: '',
      baseBranch: '',
    });
  });

  it('with no ticket, makes an investigation with a null key and a job- id', () => {
    const job = investigationOf('customers see a blank page', null);
    expect(job).toMatchObject({ kind: 'investigate', ticketKey: null, repoPath: '', baseBranch: '' });
    expect(job.id).toMatch(/^job-/);
  });

  it('from the box: a ticket, plain words, a key further in, and blank text', () => {
    const ticket = investigationFromBox('ND-917 export fails', {});
    expect(ticket).toMatchObject({ kind: 'investigate', ticketKey: 'ND-917', repoPath: '', baseBranch: '', request: 'ND-917 export fails' });

    const plain = investigationFromBox('customers see a blank page', {});
    expect(plain).toMatchObject({ kind: 'investigate', ticketKey: null, repoPath: '', baseBranch: '' });

    // A key only further in asks first; the answer then settles it.
    expect(investigationFromBox('fix the bug in ND-12 export', {})).toEqual({ ask: 'Is this work on ND-12?', ticketKey: 'ND-12' });
    expect(investigationFromBox('fix the bug in ND-12 export', { ticket: 'ND-12' })).toMatchObject({ kind: 'investigate', ticketKey: 'ND-12' });
    expect(investigationFromBox('fix the bug in ND-12 export', { ticket: null })).toMatchObject({ kind: 'investigate', ticketKey: null });

    const blank = investigationFromBox('   ', {});
    expect(blank).toBe(jobFromBox('   ', [], null));
    expect(blank).toContain('Type what you want done');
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
