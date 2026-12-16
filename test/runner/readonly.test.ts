// Read-only commands that pass with no card, and everything near them that must still raise one.

import { describe, expect, it } from 'vitest';
import { NOT_ALLOWED_ALONE, whyAsk } from '../../src/runner/asking.js';
import { READ_ONLY_REASON, cardReason, readOnlyParts, readOnlyWhy } from '../../src/runner/readonly.js';

const FOLDER = 'C:/Users/N/work-loop/work/jobs/job-1';
const NUERO = 'C:/Users/N/Claude/nuero';
const OTHER = 'C:/Users/N/Claude/ariadne';
const REPOS = [NUERO, OTHER];
const OUTSIDE = 'C:/Users/N/Documents/secrets';
const passes = (command: string): boolean => readOnlyWhy(command, FOLDER, REPOS) === READ_ONLY_REASON;

describe('a read-only command on the job copy passes with no card', () => {
  it.each([
    'wc -l a b',
    'cat f',
    'head -n 3 f',
    'tail f',
    'ls d',
    'git log --oneline -3',
    'git show HEAD',
    'git diff',
    'git status',
    'git blame f',
    'rg word',
    'grep -n word f',
    'winget show X',
    'winget search X',
    'winget list',
    'git diff main..HEAD -- src/a.ts',
    'ls -la src/../test',
  ])('%s', (command) => {
    expect(passes(command)).toBe(true);
  });

  it('takes a path inside the folder, as a drive path or Git Bash path', () => {
    expect(passes(`cat ${FOLDER}/src/a.ts`)).toBe(true);
    expect(passes(`cat ${FOLDER.replace('C:', '/c')}/src/a.ts`)).toBe(true);
    expect(passes(`cat ${FOLDER.replace(/\//g, '\\')}\\src\\a.ts`)).toBe(true);
  });

  it('takes git -C on the job copy or a known repo, and wc on a known repo\'s files', () => {
    expect(passes(`git -C ${NUERO} log --oneline -3`)).toBe(true);
    expect(passes(`git -C ${OTHER} status`)).toBe(true);
    expect(passes(`git -C ${FOLDER} diff`)).toBe(true);
    expect(passes(`git -C ${NUERO}/backend log -1`)).toBe(true);
    expect(passes(`wc -l ${NUERO}/a.js ${NUERO}/b.js`)).toBe(true);
    // The case in the request: a review of N3 reading N1's API.
    expect(passes(`wc -l ${NUERO}/backend/routes/a.js ${NUERO}/backend/routes/b.js && git -C ${NUERO} log --oneline -3`)).toBe(true);
  });

  it('takes a compound of only listed parts', () => {
    expect(passes('git log --oneline -3 | head -5')).toBe(true);
    expect(passes('ls | wc -l')).toBe(true);
    expect(passes('git status && git diff')).toBe(true);
    expect(passes('rg foo src; cat package.json')).toBe(true);
  });
});

describe('everything else raises a card', () => {
  it('refuses a path outside the folder and every known repo', () => {
    expect(passes(`cat ${OUTSIDE}/passwords.txt`)).toBe(false);
    expect(passes(`git -C ${OUTSIDE} log`)).toBe(false);
    expect(passes(`wc -l a ${OUTSIDE}/b`)).toBe(false);
    expect(passes('cat ~/.ssh/id_ed25519')).toBe(false);
    expect(passes('cat $HOME/.npmrc')).toBe(false);
    expect(passes('cat %USERPROFILE%\\.npmrc')).toBe(false);
    expect(passes('cat ../../../.ssh/config')).toBe(false);
    expect(passes('ls /etc')).toBe(false);
    expect(passes('cat --file=/etc/passwd')).toBe(false);
  });

  it('refuses git -C to a folder that only starts like a known repo', () => {
    expect(passes(`git -C ${NUERO}-secret log`)).toBe(false);
  });

  it('refuses a compound with an unlisted part', () => {
    expect(passes('git log && rm -rf x')).toBe(false);
    expect(passes('ls; npm i')).toBe(false);
    expect(passes('ls & curl http://x')).toBe(false);
    expect(passes('ls ||')).toBe(false);
    expect(passes('ls;; ls')).toBe(false);
    expect(passes('ls\nnpm test')).toBe(false);
  });

  it('refuses a redirection', () => {
    expect(passes('cat f > out.txt')).toBe(false);
    expect(passes('ls >> x')).toBe(false);
    expect(passes('cat f 2>&1')).toBe(false);
    expect(passes('cat < f')).toBe(false);
  });

  it('refuses a pipe into an unlisted command', () => {
    expect(passes('cat f | sh')).toBe(false);
    expect(passes('ls | xargs rm')).toBe(false);
    expect(passes('git log | tee out.txt')).toBe(false);
  });

  it('refuses a substitution', () => {
    expect(passes('echo $(cat f)')).toBe(false);
    expect(passes('cat $(ls)')).toBe(false);
    expect(passes('cat `ls`')).toBe(false);
    expect(passes('cat ${HOME}/x')).toBe(false);
  });

  it('refuses git options other than -C, and flags that run a program or write a file', () => {
    expect(passes('git -c core.pager=x log')).toBe(false);
    expect(passes('git --git-dir=/x/.git log')).toBe(false);
    expect(passes('git --no-pager log')).toBe(false);
    expect(passes('git log --output=out.txt')).toBe(false);
    expect(passes('git diff --ext-diff')).toBe(false);
    expect(passes('git diff --textconv')).toBe(false);
    expect(passes('git show --open-files-in-pager')).toBe(false);
    expect(passes('git diff -Ox')).toBe(false);
    expect(passes('git -C')).toBe(false);
    expect(passes(`git -C ${NUERO} -c x=y log`)).toBe(false);
    expect(passes('rg --pre ./evil word')).toBe(false);
    expect(passes('rg --pre-glob x word')).toBe(false);
  });

  it('refuses git sub-commands off the list, and a git with no sub-command', () => {
    for (const sub of ['push', 'fetch', 'pull', 'commit', 'checkout', 'reset --hard', 'clean -fd', 'config user.name x', 'branch -D x', 'grep x', 'stash']) {
      expect(passes(`git ${sub}`), sub).toBe(false);
    }
    expect(passes('git')).toBe(false);
  });

  it('lets winget show, search and list through, and refuses everything else it does', () => {
    for (const sub of ['install X', 'upgrade --all', 'uninstall X', 'source add x y', 'settings', 'import -i x.json', 'export -o x']) {
      expect(passes(`winget ${sub}`), sub).toBe(false);
    }
    expect(passes('winget')).toBe(false);
  });

  it('refuses a program given by path, with a variable before it, or not on the list', () => {
    expect(passes('./cat f')).toBe(false);
    expect(passes('/bin/cat f')).toBe(false);
    expect(passes('FOO=1 cat f')).toBe(false);
    expect(passes('find . -delete')).toBe(false);
    expect(passes('sed -i s/a/b/ f')).toBe(false);
    expect(passes('echo hi')).toBe(false);
    expect(passes('(ls)')).toBe(false);
    expect(passes('')).toBe(false);
  });

  it('accepts a .exe name and a name in any case, as asking.ts reads them', () => {
    expect(passes('git.exe status')).toBe(true);
    expect(passes('WC.exe -l a')).toBe(true);
  });
});

describe('the card says what the command does', () => {
  it('asks about winget show, search and list with its not-allowed-alone reason, never the install one', () => {
    for (const command of ['winget show X', 'winget search X', 'winget list', 'winget --verbose search X']) {
      expect(whyAsk('Bash', { command }, FOLDER), command).toBe(NOT_ALLOWED_ALONE);
    }
    expect(whyAsk('Bash', { command: 'winget show X && npm i' }, FOLDER)).toBe('it would download from the internet');
  });

  it('keeps the install reason for every other winget command', () => {
    for (const command of ['winget install X', 'winget upgrade --all', 'winget uninstall X', 'winget source add a b', 'winget settings', 'winget']) {
      expect(whyAsk('Bash', { command }, FOLDER), command).toBe('it would install software on your machine');
    }
  });

  it('never gives an install or a change as the why of a command that only reads, once the check says allow and local', () => {
    const install = 'it would install software on your machine';
    expect(readOnlyParts('winget search X | head -3')).toBe(true);
    expect(cardReason(install, true, 'winget search X | head -3')).toBe(NOT_ALLOWED_ALONE);
    expect(cardReason('it would download from the internet', true, 'git log')).toBe(NOT_ALLOWED_ALONE);
    // Outside a path it is read-only in its parts, and the reason stays the one about the path.
    expect(cardReason("it would touch files outside the job's copy", true, `cat ${OUTSIDE}/a`)).toBe("it would touch files outside the job's copy");
  });

  it('leaves the reason alone when the check does not say allow and local, or a part is not a read', () => {
    const install = 'it would install software on your machine';
    expect(cardReason(install, false, 'winget search X')).toBe(install);
    expect(cardReason(install, true, 'winget install X')).toBe(install);
    expect(cardReason(install, true, 'winget search X && npm i')).toBe(install);
    expect(cardReason(install, true, 'cat f > out')).toBe(install);
    expect(cardReason(null, true, 'ls')).toBeNull();
  });
});
