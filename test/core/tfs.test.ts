// On-premises TFS, told apart from GitHub and cloud Azure DevOps by the remote's URL alone, and its create-PR link.

import { describe, expect, it } from 'vitest';
import { prLinkLabel } from '../../src/app/board.js';
import { draftWrites } from '../../src/core/jira.js';
import { isOnPremTfs, isPlainRemoteName, opensInBrowser, tfsCreatePrUrl, tfsWebUrl } from '../../src/core/tfs.js';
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
