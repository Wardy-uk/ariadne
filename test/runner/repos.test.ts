import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Exec } from '../../src/runner/exec.js';
import { addRepoEntry, cloneRepo, cloneTarget, rememberProduct, reposForProduct, workRoot } from '../../src/runner/repos.js';

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'work-loop-repos-'));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const reposJson = (): Record<string, { products?: string[]; protectTrunk?: boolean; askOnStartup?: boolean; name?: string }> =>
  JSON.parse(readFileSync(join(dir, 'repos.json'), 'utf8')) as Record<string, { products?: string[] }>;

describe('repos by product', () => {
  it('finds the repos that serve a product, and remembers a new one once', () => {
    writeFileSync(join(dir, 'repos.json'), JSON.stringify({ 'C:/r/hub': { name: 'hub', products: ['Members Hub'] }, 'C:/r/ndc': {} }));
    expect(reposForProduct(dir, 'members hub')).toEqual([{ name: 'hub', path: 'C:/r/hub' }]);
    rememberProduct(dir, 'C:/r/ndc', 'Nurtur Direct Communications');
    rememberProduct(dir, 'C:/r/ndc', 'Nurtur Direct Communications');
    expect(reposJson()['C:/r/ndc']?.products).toEqual(['Nurtur Direct Communications']);
    expect(reposForProduct(dir, 'Nurtur Direct Communications').map((r) => r.name)).toEqual(['ndc']);
  });

  it('does not add a repo that is not in repos.json when remembering', () => {
    writeFileSync(join(dir, 'repos.json'), JSON.stringify({ 'C:/r/hub': {} }));
    rememberProduct(dir, 'C:/r/other', 'Yomdel');
    expect(Object.keys(reposJson())).toEqual(['C:/r/hub']);
  });
});

describe('adding a repo', () => {
  it('refuses to replace an entry that is already there', () => {
    addRepoEntry(dir, 'C:\\r\\hub', { name: 'hub' });
    expect(() => addRepoEntry(dir, 'C:/r/hub', { name: 'other' })).toThrow('already in repos.json');
    expect(reposJson()).toEqual({ 'C:/r/hub': { name: 'hub' } });
  });

  it('names the clone from its URL and puts it under the work root', () => {
    const root = workRoot(dir).replace(/\\/g, '/');
    expect(cloneTarget(dir, 'https://dev.azure.com/org/project/_git/Members-Hub')).toEqual({ name: 'Members-Hub', path: `${root}/repos/Members-Hub` });
    expect(cloneTarget(dir, 'git@github.com:someone/neuro.git').name).toBe('neuro');
    expect(() => cloneTarget(dir, 'git@github.com:')).toThrow("can't tell the repo's name");
  });

  it('clones with git, the URL after --, and adds the entry with the guardrails for its kind', async () => {
    const calls: string[][] = [];
    const exec: Exec = async (file, args) => {
      calls.push([file, ...args]);
      return { code: 0, stdout: '', stderr: '' };
    };
    const repo = await cloneRepo(exec, dir, 'https://github.com/someone/tally.git', 'personal');
    expect(calls).toEqual([['git', 'clone', '--', 'https://github.com/someone/tally.git', repo.path]]);
    expect(reposJson()[repo.path]).toEqual({ name: 'tally', protectTrunk: false, askOnStartup: false });
  });

  it('refuses anything but an https or ssh URL, without running git', async () => {
    let ran = false;
    const exec: Exec = async () => {
      ran = true;
      return { code: 0, stdout: '', stderr: '' };
    };
    await expect(cloneRepo(exec, dir, '--upload-pack=evil', 'business')).rejects.toThrow('https or ssh clone URL');
    await expect(cloneRepo(exec, dir, 'C:/some/folder', 'business')).rejects.toThrow('https or ssh clone URL');
    expect(ran).toBe(false);
  });
});
