// The token login on TFS needs more than the credential provider (14 Dec 2026, on a real machine): git still negotiates
// NTLM, which TFS refuses (401 TF400813), unless it is told to send Basic from the first request (`proactiveAuth basic`,
// git 2.46 or later) and Git Credential Manager is told not to try the Windows login.

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { gitTooOld, gitVersionOf, loginMessage, loginSteps, problemText } from '../../src/core/gitlogin.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const TFS = 'https://tfs.example.test/tfs/Coll/Proj/_git/Leads';

describe('the steps for a token login on TFS', () => {
  const steps = loginSteps(TFS);
  const text = steps.join('\n');

  it('start with git 2.46 or later and Git Credential Manager', () => {
    expect(steps[0]).toContain('2.46');
    expect(steps[0]).toContain('Git Credential Manager');
  });

  it("turn the Windows login off and send Basic first, for the remote's own host", () => {
    expect(text).toContain('git config --global credential.https://tfs.example.test.provider generic');
    expect(text).toContain('git config --global credential.https://tfs.example.test.allowWindowsAuth false');
    expect(text).toContain('git config --global http.https://tfs.example.test.proactiveAuth basic');
    expect(loginSteps('http://other.test:8080/Coll/_git/Hub').join('\n')).toContain('http.http://other.test:8080.proactiveAuth basic');
  });

  it('go in order: version, token, provider, Windows login off, proactive Basic, then ls-remote', () => {
    const at = (needle: string): number => steps.findIndex((s) => s.includes(needle));
    const order = [at('2.46'), at('personal access token'), at('.provider generic'), at('allowWindowsAuth false'), at('proactiveAuth basic'), at('git ls-remote --symref origin HEAD')];
    expect(order).toEqual([0, 1, 2, 3, 4, 5]);
  });

  it('say any username will do, and the token is the password', () => {
    expect(steps[5]).toMatch(/any username/);
    expect(steps[5]).toMatch(/token as the password/);
  });

  it('say to update Git first when it is older than 2.46, and not when it is new enough or unknown', () => {
    expect(loginSteps(TFS, 'origin', 'remote', '2.45.2')[0]).toContain('Update Git for Windows first');
    expect(loginSteps(TFS, 'origin', 'remote', '2.45.2')[0]).toContain('2.45.2');
    for (const v of ['2.46.0', '2.47.1', '3.0', null]) expect(loginSteps(TFS, 'origin', 'remote', v)[0], String(v)).not.toContain('Update Git');
  });

  it('carry the update line in the whole message too', () => {
    expect(loginMessage(TFS, 'origin', 'Leads', 'remote', '2.40.0')).toContain('Update Git for Windows first');
    expect(problemText({ kind: 'login', url: TFS, remote: 'origin', gitVersion: '2.40.0' }, 'Leads')).toContain('Update Git for Windows first');
    expect(problemText({ kind: 'login', url: TFS, remote: 'origin' }, 'Leads')).not.toContain('Update Git');
  });

  it('are the same for GitHub and ssh as before: no NTLM or token steps', () => {
    for (const url of ['https://github.com/someone/tally.git', 'git@tfs.example.test:Coll/Leads']) {
      expect(loginSteps(url, 'origin', 'remote', '2.30.0').join('\n'), url).not.toMatch(/proactiveAuth|allowWindowsAuth|2\.46/);
    }
  });
});

describe("git's version", () => {
  it('is read from `git --version`, Windows suffix and all', () => {
    expect(gitVersionOf('git version 2.47.1.windows.2\n')).toBe('2.47.1');
    expect(gitVersionOf('git version 2.45\n')).toBe('2.45');
    expect(gitVersionOf('abc123')).toBeNull();
  });

  it('is old below 2.46, by number and not by text', () => {
    expect(gitTooOld('2.45.9')).toBe(true);
    expect(gitTooOld('2.9.0')).toBe(true);
    expect(gitTooOld('1.99')).toBe(true);
    expect(gitTooOld('2.46')).toBe(false);
    expect(gitTooOld('2.46.0')).toBe(false);
    expect(gitTooOld('2.100.0')).toBe(false);
    expect(gitTooOld('3.0.0')).toBe(false);
    expect(gitTooOld(null)).toBe(false);
  });
});

describe('the README and pilot sections', () => {
  for (const file of ['README.md', join('docs', 'pilot.md')]) {
    const text = readFileSync(join(ROOT, file), 'utf8');
    const section = (text.slice(text.indexOf('Repos on TFS')).split(/\n#{1,3} /)[0] ?? '').replace(/\s+/g, ' ');

    it(`${file}: say git 2.46, Windows login off, proactive Basic, any username`, () => {
      expect(section).toContain('2.46');
      expect(section).toContain('allowWindowsAuth false');
      expect(section).toContain('proactiveAuth basic');
      expect(section).toMatch(/any username/);
    });

    it(`${file}: say why (NTLM), that the header route isn't needed, and which collection the token is made in`, () => {
      expect(section).toContain('NTLM');
      expect(section).toMatch(/extraheader[^.]*(isn't needed|must not be used)/);
      expect(section).toMatch(/in the collection the repo is in/);
    });
  }
});
