// On-premises TFS, told apart from GitHub and cloud Azure DevOps by the remote's URL alone, and its create-PR link.

import { describe, expect, it } from 'vitest';
import { prLinkLabel } from '../../src/app/board.js';
import { draftWrites } from '../../src/core/jira.js';
import {
  TFS_DESCRIPTION_MAX,
  chooseApiVersion,
  cutDescription,
  isOnPremTfs,
  isPlainRemoteName,
  maskSecrets,
  opensInBrowser,
  tfsApiBase,
  tfsCreatePrUrl,
  tfsPrApiUrl,
  tfsPrLink,
  tfsWebUrl,
} from '../../src/core/tfs.js';
import { hostOf } from '../../src/runner/pr.js';

const TFS = 'https://nickw@tfs.example.com/Coll/Proj/_git/Repo';
const LINK = 'https://tfs.example.com/Coll/Proj/_git/Repo/pullrequestcreate?sourceRef=work-loop%2Fjob-abc&targetRef=main';

describe('telling the host apart (check 1)', () => {
  it('gives tfs for an on-premises TFS on https with a user part, and on plain http with a port', () => {
    expect(hostOf(TFS)).toBe('tfs');
    expect(hostOf('http://tfs:8080/tfs/DefaultCollection/Proj/_git/Repo')).toBe('tfs');
    expect(isOnPremTfs('http://tfs:8080/tfs/DefaultCollection/Proj/_git/Repo')).toBe(true);
    // ssh to the same server counts too.
    expect(hostOf('ssh://tfs.example.com:22/Coll/Proj/_git/Repo')).toBe('tfs');
  });

  it('still gives github and azure-devops for theirs', () => {
    expect(hostOf('https://github.com/Wardy-uk/neuro.git')).toBe('github');
    expect(hostOf('git@github.com:Wardy-uk/neuro.git')).toBe('github');
    expect(hostOf('https://dev.azure.com/org/proj/_git/repo')).toBe('azure-devops');
    expect(hostOf('https://org@dev.azure.com/org/proj/_git/repo')).toBe('azure-devops');
    expect(hostOf('https://org.visualstudio.com/proj/_git/repo')).toBe('azure-devops');
    for (const cloud of ['https://dev.azure.com/org/proj/_git/repo', 'https://org.visualstudio.com/proj/_git/repo', 'https://github.com/a/_git/b']) {
      expect(isOnPremTfs(cloud), cloud).toBe(false);
    }
  });

  it('gives none for a local path, a URL with no /_git/, or nothing', () => {
    expect(hostOf('C:/scratch/remote.git')).toBeNull();
    expect(hostOf('https://git.example.com/team/repo.git')).toBeNull();
    expect(hostOf('https://tfs.example.com/Coll/Proj/_git/')).toBeNull();
    expect(hostOf('')).toBeNull();
  });
});

describe("TFS's create-PR link (check 2)", () => {
  it('fills in the branch and the trunk, URL-encoded, with no user part', () => {
    expect(tfsCreatePrUrl(TFS, 'work-loop/job-abc', 'main')).toBe(LINK);
  });

  it('leaves out a trailing .git or / on the remote', () => {
    for (const remote of [`${TFS}.git`, `${TFS}/`, `${TFS}.git/`]) expect(tfsCreatePrUrl(remote, 'work-loop/job-abc', 'main'), remote).toBe(LINK);
  });

  it('keeps an http server on http with its port; an ssh remote opens on https without the ssh port', () => {
    expect(tfsWebUrl('http://tfs:8080/tfs/DefaultCollection/Proj/_git/Repo')).toBe('http://tfs:8080/tfs/DefaultCollection/Proj/_git/Repo');
    expect(tfsWebUrl('ssh://tfs.example.com:22/Coll/Proj/_git/Repo')).toBe('https://tfs.example.com/Coll/Proj/_git/Repo');
    expect(() => tfsWebUrl('https://github.com/a/b.git')).toThrow("isn't an on-premises TFS repo");
  });

  it('the link itself reads as TFS, so the job screen says "Make the PR:" and the card opens it in TFS', () => {
    expect(hostOf(LINK)).toBe('tfs');
    expect(prLinkLabel(LINK)).toBe('Make the PR:');
    expect(prLinkLabel('https://github.com/a/b/pull/1')).toBe('PR:');
    expect(prLinkLabel('https://dev.azure.com/org/proj/_git/repo/pullrequest/7')).toBe('PR:');
  });
});

describe('a remote name from repos.json', () => {
  it('is a plain name, never an option or a path', () => {
    for (const ok of ['origin', 'azdo', 'tfs-2', 'my.remote']) expect(isPlainRemoteName(ok), ok).toBe(true);
    for (const bad of ['--upload-pack=x', '-x', '.hidden', 'a/b', 'C:\\x', 'https://x', '', 'a b']) expect(isPlainRemoteName(bad), bad).toBe(false);
  });
});

describe('opening a PR link from the window', () => {
  it('opens any https link, and plain http only for a job’s own TFS link', () => {
    const http = 'http://tfs:8080/tfs/Coll/Proj/_git/Repo/pullrequestcreate?sourceRef=a&targetRef=main';
    expect(opensInBrowser(LINK, [])).toBe(true);
    expect(opensInBrowser(http, [http])).toBe(true);
    expect(opensInBrowser(http, [])).toBe(false);
    expect(opensInBrowser('http://example.com/x', ['http://example.com/x'])).toBe(false);
    expect(opensInBrowser('file:///C:/x', ['file:///C:/x'])).toBe(false);
  });
});

describe("a TFS job's Jira comments", () => {
  const facts = { me: { accountId: 'acc', name: 'Nick Ward' }, nd: { key: 'ND-1', status: 'In Progress', assigneeId: 'acc' }, nts: ['NT-2'] };

  it('say the branch is pushed to TFS for review, and leave the create-PR link out of the merged note', () => {
    expect(draftWrites('pr', facts, LINK, '13/12')[0]?.comment).toBe(`Branch pushed to TFS for review: ${LINK}`);
    const note = draftWrites('merged', { ...facts, nd: { ...facts.nd, status: 'To Peer Review' } }, LINK, '13/12')[0]?.value ?? '';
    expect(note).toContain('merged by Nick Ward under ND-1.');
    expect(note).not.toContain('pullrequestcreate');
  });

  it('are as before for a GitHub PR', () => {
    const pr = 'https://github.com/a/b/pull/1';
    expect(draftWrites('pr', facts, pr, '13/12')[0]?.comment).toBe(`PR for review: ${pr}`);
    expect(draftWrites('merged', facts, pr, '13/12')[0]?.value).toContain(`under ND-1: ${pr}.`);
  });
});

describe("a TFS job's Jira comments once ARIADNE made the PR itself", () => {
  const facts = { me: { accountId: 'acc', name: 'Nick Ward' }, nd: { key: 'ND-1', status: 'In Progress', assigneeId: 'acc' }, nts: ['NT-2'] };
  const MADE = 'https://tfs.example.com/Coll/Proj/_git/Repo/pullrequest/42';

  it('give the PR for review with its link, and keep the link in the merged note, as for a GitHub PR', () => {
    expect(draftWrites('pr', facts, MADE, '16/12')[0]?.comment).toBe(`PR for review: ${MADE}`);
    expect(draftWrites('merged', { ...facts, nd: { ...facts.nd, status: 'To Peer Review' } }, MADE, '16/12')[0]?.value).toContain(`under ND-1: ${MADE}.`);
  });
});

describe("TFS's Git REST API addresses", () => {
  it.each([
    ['https://nickw@tfs.example.com/Coll/Proj/_git/Repo', 'https://tfs.example.com/Coll/Proj'],
    ['http://tfs.example.com:8080/tfs/Coll/Proj/_git/Repo.git/', 'http://tfs.example.com:8080/tfs/Coll/Proj'],
    ['ssh://tfs.example.com:22/Coll/Proj/_git/Repo', 'https://tfs.example.com/Coll/Proj'],
    ['https://tfs.example.com/Coll/_git/Repo', 'https://tfs.example.com/Coll'],
  ])('%s: the API hangs from %s', (remote, base) => {
    expect(tfsApiBase(remote)).toBe(base);
    expect(tfsPrApiUrl(remote)).toBe(`${base}/_apis/git/repositories/Repo/pullrequests`);
    expect(tfsPrLink(remote, 42)).toBe(`${base}/_git/Repo/pullrequest/42`);
    // The PR's own link is still read as TFS, and is not a create-PR page.
    expect(hostOf(tfsPrLink(remote, 42))).toBe('tfs');
    expect(prLinkLabel(tfsPrLink(remote, 42))).toBe('PR:');
  });
});

describe('the api-version, from the server\'s own list', () => {
  const list = (e: object): string => JSON.stringify({ count: 2, value: [{ resourceName: 'repositories', releasedVersion: '9.9', maxVersion: '9.9' }, e] });
  it('takes the pullRequests entry, whatever its case: its released version, else its max as a preview', () => {
    expect(chooseApiVersion(list({ resourceName: 'pullRequests', releasedVersion: '7.1', maxVersion: '7.2' }))).toBe('7.1');
    expect(chooseApiVersion(list({ resourceName: 'PullRequests', releasedVersion: '6.0', maxVersion: '6.0' }))).toBe('6.0');
    expect(chooseApiVersion(list({ resourceName: 'pullRequests', releasedVersion: '0.0', maxVersion: '5.1' }))).toBe('5.1-preview');
    expect(chooseApiVersion(list({ resourceName: 'pullRequests', maxVersion: '4.1' }))).toBe('4.1-preview');
  });
  it('is null (no guess) when the reply names no usable version', () => {
    expect(chooseApiVersion(list({ resourceName: 'pullRequestQuery', releasedVersion: '7.1' }))).toBeNull();
    expect(chooseApiVersion(list({ resourceName: 'pullRequests', releasedVersion: '0.0', maxVersion: '0.0' }))).toBeNull();
    expect(chooseApiVersion(list({ resourceName: 'pullRequests', releasedVersion: 'x; drop' }))).toBeNull();
    expect(chooseApiVersion('{}')).toBeNull();
    expect(chooseApiVersion('{"value": 3}')).toBeNull();
    expect(chooseApiVersion('not json')).toBeNull();
    expect(chooseApiVersion('null')).toBeNull();
  });
});

describe('the description limit', () => {
  it.each([3999, 4000])('%i characters are sent unchanged', (n) => {
    const body = 'd'.repeat(n);
    expect(cutDescription(body)).toEqual({ text: body, cut: false });
  });
  it('4,100 characters are cut to within 4,000, ending in a line that says so', () => {
    const { text, cut } = cutDescription('d'.repeat(4100));
    expect(cut).toBe(true);
    expect(text.length).toBeLessThanOrEqual(TFS_DESCRIPTION_MAX);
    expect(text.split('\n').pop()).toBe('_Cut to 4,000 characters: the full description is in ARIADNE._');
    expect(text.startsWith('d'.repeat(3900))).toBe(true);
  });
});

describe('hiding a secret from a reason', () => {
  it('replaces each secret, makes one line and keeps it to 200 characters', () => {
    const out = maskSecrets('bad tok-1 and Basic abc==\nsecond line', ['tok-1', 'abc==', '']);
    expect(out).toBe('bad [hidden] and Basic [hidden] second line');
    expect(maskSecrets('z'.repeat(500), []).length).toBe(200);
  });
});
