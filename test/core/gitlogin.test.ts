import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  GIT_LOGIN_LEAD,
  GIT_NO_PROMPT,
  isAuthFailure,
  isLoginMessage,
  loginMessage,
  loginParts,
  loginSteps,
  problemText,
  remoteCheckOf,
} from '../../src/core/gitlogin.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const TFS = 'https://tfs.example.test/tfs/Coll/Proj/_git/Leads';
const OTHER = 'http://other.test:8080/tfs/Coll/_git/Hub';

/** Every kind of remote, for the scans that must hold for all of them. */
const URLS = [TFS, OTHER, 'https://alice@tfs.example.test/Coll/_git/Leads', 'https://github.com/someone/tally.git', 'git@tfs.example.test:Coll/Leads', 'ssh://svc@tfs.example.test:22/Coll/_git/Leads', 'not a url'];

/** Everything the module can say for a URL. */
function allText(url: string): string[] {
  return [
    ...loginSteps(url),
    ...loginSteps(url, 'azdo'),
    ...loginSteps(url, 'origin', 'url'),
    ...loginSteps(url, 'origin', 'remote', '2.45.1'),
    loginMessage(url, 'origin', 'Leads'),
    loginMessage(url, 'origin', 'Leads', 'url'),
    loginParts(url, 'origin', 'Leads').lead,
  ];
}

describe('what counts as an authentication failure', () => {
  it('knows the words git, Git Credential Manager and TFS use', () => {
    for (const text of [
      "fatal: Authentication failed for 'https://tfs.example.test/Coll/_git/Leads/'",
      "fatal: could not read Username for 'https://tfs.example.test': terminal prompts disabled",
      'fatal: could not read Password for https://tfs.example.test',
      "remote: HTTP Basic: Access denied",
      "fatal: unable to access 'https://tfs.example.test/x/': The requested URL returned error: 401",
      "fatal: unable to access 'https://tfs.example.test/x/': The requested URL returned error: 403",
      'Logon failed, use ctrl+alt+del to change the password',
      'TF400813: The user is not authorized to access this resource.',
      'git@tfs.example.test: Permission denied (publickey).',
    ]) {
      expect(isAuthFailure(text), text).toBe(true);
    }
  });

  it("doesn't take a missing network, host or repo for one", () => {
    for (const text of [
      "fatal: unable to access 'https://tfs.example.test/x/': Could not resolve host: tfs.example.test",
      "fatal: unable to access 'https://tfs.example.test/x/': Failed to connect to tfs.example.test port 443",
      "fatal: repository 'https://tfs.example.test/x/' not found",
      "fatal: 'origin' does not appear to be a git repository",
      "fatal: unable to access 'https://tfs.example.test/x/': The requested URL returned error: 404",
      '',
    ]) {
      expect(isAuthFailure(text), text).toBe(false);
    }
  });
});

describe('classifying one ls-remote', () => {
  const AUTH = "fatal: Authentication failed for 'https://tfs.example.test/Coll/_git/Leads/'";

  it('answers with the trunk its HEAD names (check 5)', () => {
    expect(remoteCheckOf('origin', TFS, { code: 0, stdout: 'ref: refs/heads/main\tHEAD\nabc123\tHEAD\n', stderr: '' })).toEqual({ kind: 'ok', trunk: 'main' });
    expect(remoteCheckOf('origin', TFS, { code: 0, stdout: 'ref: refs/heads/release/2\tHEAD\n', stderr: '' })).toEqual({ kind: 'ok', trunk: 'release/2' });
  });

  it('answers with no trunk when it names no HEAD (check 7)', () => {
    expect(remoteCheckOf('origin', TFS, { code: 0, stdout: '', stderr: '' })).toEqual({ kind: 'ok', trunk: null });
    expect(remoteCheckOf('origin', TFS, { code: 0, stdout: 'abc123\tHEAD\n', stderr: '' })).toEqual({ kind: 'ok', trunk: null });
  });

  it('is a login problem on an authentication failure (check 1)', () => {
    expect(remoteCheckOf('origin', TFS, { code: 128, stdout: '', stderr: AUTH })).toEqual({ kind: 'login', url: TFS, remote: 'origin' });
  });

  it("is unreachable, saying what git said, on anything else; never the login steps (check 6)", () => {
    const check = remoteCheckOf('origin', TFS, { code: 128, stdout: '', stderr: "fatal: unable to access 'https://tfs.example.test/x/': Could not resolve host: tfs.example.test\n" });
    expect(check.kind).toBe('unreachable');
    if (check.kind === 'ok') throw new Error('not a problem');
    const text = problemText(check, 'Leads');
    expect(text).toContain("can't reach https://tfs.example.test (the remote of Leads)");
    expect(text).toContain('Could not resolve host');
    expect(text).not.toContain(GIT_LOGIN_LEAD);
    expect(text).not.toContain('personal access token');
    expect(text).not.toContain('git config');
    expect(remoteCheckOf('origin', TFS, { code: 1, stdout: '', stderr: '' })).toMatchObject({ kind: 'unreachable', why: 'git exited with code 1' });
  });

  it('says a checkout with no remote has none, not the login steps (check 6)', () => {
    const text = problemText({ kind: 'no-remote', why: 'C:/r/leads has no remote origin' }, 'leads');
    expect(text).toBe('C:/r/leads has no remote origin');
  });
});

describe("the steps name the remote's own host (check 2)", () => {
  it('for an https TFS remote: a token with Code (read & write), the credential line, and ls-remote in a terminal', () => {
    const steps = loginSteps(TFS);
    expect(steps).toHaveLength(6);
    expect(steps[1]).toContain('https://tfs.example.test');
    expect(steps[1]).toContain('Code (read & write)');
    expect(steps[2]).toContain('git config --global credential.https://tfs.example.test.provider generic');
    expect(steps[5]).toContain('git ls-remote --symref origin HEAD');
    expect(steps[5]).toContain('terminal in the repo');
    expect(steps[5]).toContain('Windows Credential Manager');
  });

  it("for another host and scheme it names that one, with its port, and not the first", () => {
    const text = loginSteps(OTHER).join('\n');
    expect(text).toContain('credential.http://other.test:8080.provider generic');
    expect(text).not.toContain('tfs.example.test');
    expect(loginSteps(TFS).join('\n')).not.toContain('other.test');
  });

  it("never names a user part of the URL, and names the remote's own name when it isn't origin", () => {
    expect(loginSteps('https://alice@tfs.example.test/Coll/_git/Leads').join('\n')).not.toContain('alice');
    expect(loginSteps(TFS, 'azdo')[5]).toContain('git ls-remote --symref azdo HEAD');
  });

  it("with no folder yet (a clone that didn't happen) runs ls-remote on the URL, without any user part", () => {
    const step = loginSteps('https://alice:secret@tfs.example.test/Coll/_git/Leads', 'origin', 'url')[5] ?? '';
    expect(step).toContain('git ls-remote --symref https://tfs.example.test/Coll/_git/Leads HEAD');
    expect(step).not.toContain('alice');
    expect(step).not.toContain('secret');
    expect(step).not.toContain('in the repo');
  });

  it('the lead names the remote and the repo, and starts with the line the window tells a login message by', () => {
    const message = loginMessage(TFS, 'origin', 'Leads');
    expect(message.startsWith(GIT_LOGIN_LEAD)).toBe(true);
    expect(message.split('\n')[0]).toContain('https://tfs.example.test (the remote of Leads)');
    expect(message.split('\n')[0]).toContain("Git Credential Manager can't ask you");
    expect(message).toContain('2. In https://tfs.example.test, create');
    expect(isLoginMessage(message)).toBe(true);
    expect(isLoginMessage(`understand failed: ${message}`)).toBe(true);
    expect(isLoginMessage("understand failed: can't reach https://tfs.example.test (the remote of Leads): Could not resolve host")).toBe(false);
    expect(isLoginMessage("can't reach https://tfs.example.test (the remote of Leads): Could not resolve host")).toBe(false);
    expect(isLoginMessage('git fetch failed: something else')).toBe(false);
  });

  it('writes no host into the code', () => {
    const source = readFileSync(join(ROOT, 'src', 'core', 'gitlogin.ts'), 'utf8');
    expect(source).not.toMatch(/github\.com|dev\.azure\.com|visualstudio\.com|example\.(test|com)/i);
    expect(source).not.toMatch(/https?:\/\/[a-z0-9]/i);
  });
});

describe('never a token in git config or a file (check 3)', () => {
  const SUGGESTS = /extraheader|\b(token|password)\b[^\n]*\b(config|file)\b|\b(config|file)\b[^\n]*\b(token|password)\b/i;

  it('says it nowhere, for any kind of remote', () => {
    for (const url of URLS) {
      for (const text of allText(url)) expect(text, `${url}: ${text}`).not.toMatch(SUGGESTS);
    }
  });

  it('has only git config lines that hold no secret: the credential provider, Windows login off, proactive Basic', () => {
    for (const url of URLS) {
      const configs = allText(url).flatMap((t) => [...t.matchAll(/git config[^`\n]*/g)].map((m) => m[0]));
      for (const line of configs) {
        expect(line, url).toMatch(/^git config --global (credential\.\S+\.(provider generic|allowWindowsAuth false)|http\.\S+\.proactiveAuth basic)$/);
      }
    }
  });

  it('is held over the README and pilot sections too', () => {
    for (const file of [join(ROOT, 'README.md'), join(ROOT, 'docs', 'pilot.md')]) {
      const text = readFileSync(file, 'utf8');
      const at = text.indexOf('Repos on TFS');
      expect(at, file).toBeGreaterThan(-1);
      const section = text.slice(at).split(/\n#{1,3} /)[0] ?? '';
      // The one place the header route is named is to say it must not be used.
      const sentences = section.replace(/\s+/g, ' ').split(/(?<=[.:]) /);
      for (const sentence of sentences.filter((s) => /extraheader/i.test(s))) expect(sentence, file).toMatch(/\bnot\b|\bnever\b|n't\b/i);
      expect(sentences.filter((s) => !/extraheader/i.test(s)).join('\n'), file).not.toMatch(SUGGESTS);
      expect(section).toContain('credential.<scheme>://<your TFS host>.provider generic');
      expect(section).toContain('Code (read & write)');
      expect(section).toContain('git ls-remote --symref origin HEAD');
      expect(section).toContain('Windows Credential Manager');
      expect(section).toMatch(/GitHub-only work/);
    }
  });
});

describe('other remotes (check 4)', () => {
  it("GitHub: sign in with gh on the Setup screen, no token or credential steps", () => {
    const steps = loginSteps('https://github.com/someone/tally.git');
    expect(steps).toEqual(['Sign in to GitHub with gh on the Setup screen.']);
    const message = loginMessage('https://github.com/someone/tally.git', 'origin', 'tally');
    expect(message).toContain('Setup screen');
    expect(message).not.toContain('personal access token');
    expect(message).not.toContain('credential.');
  });

  it("ssh, in either form: the ssh key, never a token", () => {
    for (const url of ['git@tfs.example.test:Coll/Leads', 'ssh://svc@tfs.example.test:22/Coll/_git/Leads']) {
      const text = loginSteps(url).join('\n');
      expect(text, url).toContain('ssh key');
      expect(text, url).toContain('tfs.example.test');
      expect(text, url).not.toMatch(/token|credential\./i);
    }
    expect(loginSteps('git@tfs.example.test:Coll/Leads').join('\n')).toContain('ssh -T git@tfs.example.test');
    expect(loginSteps('ssh://svc@tfs.example.test:22/Coll/_git/Leads').join('\n')).toContain('ssh -T svc@tfs.example.test');
  });
});

describe('git runs with prompts off', () => {
  it('sets git and Git Credential Manager not to ask', () => {
    expect(GIT_NO_PROMPT).toEqual({ GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' });
  });
});
