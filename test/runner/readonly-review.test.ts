// Review findings for readonly.ts and the winget why.

import { describe, expect, it } from 'vitest';
import { whyAsk } from '../../src/runner/asking.js';
import { READ_ONLY_REASON, readOnlyWhy } from '../../src/runner/readonly.js';

const FOLDER = 'C:/Users/N/work-loop/work/jobs/job-1';
const NUERO = 'C:/Users/N/Claude/nuero';
const REPOS = [NUERO];
const passes = (command: string): boolean => readOnlyWhy(command, FOLDER, REPOS) === READ_ONLY_REASON;

describe('an absolute path that climbs out with .. raises a card', () => {
  it('refuses a known repo or the copy followed by .. out of it', () => {
    expect(passes(`cat ${NUERO}/../../.ssh/id_ed25519`)).toBe(false);
    expect(passes(`cat ${FOLDER}/../job-2/secret.txt`)).toBe(false);
    expect(passes(`git -C ${NUERO}/../.. log`)).toBe(false);
  });
  it('still passes a .. that stays inside', () => {
    expect(passes(`cat ${NUERO}/a/../b.txt`)).toBe(true);
  });
});

describe('a word the shell expands into another path raises a card', () => {
  it('refuses brace expansion', () => {
    // bash expands {..,x}/{..,x}/{..,x}/.ssh/id_ed25519 to ../../../.ssh/id_ed25519 among others.
    expect(passes('cat {..,x}/{..,x}/{..,x}/.ssh/id_ed25519')).toBe(false);
  });
  it("refuses $'...' quoting", () => {
    // $'\x2fetc\x2fpasswd' is /etc/passwd.
    expect(passes("cat $'\\x2fetc\\x2fpasswd'")).toBe(false);
  });
});

describe('a winget look-up never hides what the rest of the command does', () => {
  it('keeps the install reason when a winget search sits before a winget install', () => {
    expect(whyAsk('Bash', { command: 'winget search X && winget install X' }, FOLDER)).toBe('it would install software on your machine');
  });
  it('keeps the download reason when a winget show sits before npm i', () => {
    expect(whyAsk('Bash', { command: 'winget show X && npm i' }, FOLDER)).toBe('it would download from the internet');
  });
});
