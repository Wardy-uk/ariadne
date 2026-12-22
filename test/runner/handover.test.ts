import { describe, expect, it } from 'vitest';
import { parseStopRepos } from '../../src/runner/handover.js';

describe("stop.md's wrong-repo form (Repo: / Why: pairs)", () => {
  it('gives each pair in order', () => {
    expect(parseStopRepos('Repo: hub\nWhy: the member page lives there\nRepo: web\nWhy: the API call is there\n')).toEqual([
      { repo: 'hub', why: 'the member page lives there' },
      { repo: 'web', why: 'the API call is there' },
    ]);
  });

  it('tolerates markdown and backticks around the labels and the values', () => {
    const text = ['This belongs elsewhere.', '', '- **Repo:** `members-hub`', '- **Why:** the page is built there', '', '> Repo: https://dev.azure.com/org/p/_git/web', '> Why: the API call'].join('\n');
    expect(parseStopRepos(text)).toEqual([
      { repo: 'members-hub', why: 'the page is built there' },
      { repo: 'https://dev.azure.com/org/p/_git/web', why: 'the API call' },
    ]);
  });

  it('gives why "" for a repo with no Why line, and does not let a later pair borrow it', () => {
    expect(parseStopRepos('Repo: hub\nRepo: web\nWhy: the API call')).toEqual([
      { repo: 'hub', why: '' },
      { repo: 'web', why: 'the API call' },
    ]);
  });

  it('gives [] for any other stop: plain text, a Why with no Repo, or a Repo with nothing after it', () => {
    expect(parseStopRepos("needs a person's decision")).toEqual([]);
    expect(parseStopRepos('Why: it is not a code change')).toEqual([]);
    expect(parseStopRepos('Repo:\nWhy: nothing named')).toEqual([]);
    expect(parseStopRepos('')).toEqual([]);
  });

  it('reads CRLF text the same', () => {
    expect(parseStopRepos('Repo: hub\r\nWhy: the page\r\n')).toEqual([{ repo: 'hub', why: 'the page' }]);
  });
});
