import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { readKnownRepos, repoList } from '../../src/runner/repos.js';

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'work-loop-repos-window-'));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

it('returns a repos.json whose entry is null as an error, without throwing', () => {
  writeFileSync(join(dir, 'repos.json'), JSON.stringify({ 'C:/r/hub': null }));
  expect(() => readKnownRepos(dir)).not.toThrow();
  expect('error' in readKnownRepos(dir)).toBe(true);
});

it('keeps the last good list, without throwing, while an entry is null', () => {
  const list = repoList(dir);
  writeFileSync(join(dir, 'repos.json'), JSON.stringify({ 'C:/r/hub': { name: 'hub' } }));
  expect(list().repos).toEqual([{ name: 'hub', path: 'C:/r/hub' }]);
  writeFileSync(join(dir, 'repos.json'), JSON.stringify({ 'C:/r/hub': { name: 'hub' }, 'C:/r/tally': null }));
  expect(() => list()).not.toThrow();
});
