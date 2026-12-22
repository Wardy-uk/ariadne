// followTrunk must not read a mirror's trunk from FETCH_HEAD, which every `git fetch` in the same checkout rewrites. A job
// starting in that checkout (createWorktree's fetchTrunk) or a deploy's fetch, both of which a merge can set off at the
// same moment, may land between the mirror's fetch and the read. The mirror must still be read as it is.

import { describe, expect, it } from 'vitest';
import { fakeGit, sha, world } from '../helpers/fake-git.js';
import type { Exec } from '../../src/runner/exec.js';
import { followTrunk } from '../../src/runner/mirrors.js';

describe('followTrunk with another fetch in the same checkout', () => {
  it("still pushes a mirror that is behind when another fetch of the PR remote's trunk lands before the mirror is read", async () => {
    // The PR remote's trunk is at 3; the mirror lags at 2, its ancestor: it must be fast-forwarded to 3.
    const w = world({ azdo: { main: sha(3) }, gh: { main: sha(2) } });
    const git = fakeGit(w);
    const exec: Exec = async (file, args, opts) => {
      const r = await git.exec(file, args, opts);
      // Just after the mirror's fetch, another job's start (or a deploy) fetches azdo's main in the same checkout:
      // git writes FETCH_HEAD for that fetch too.
      if (args[0] === 'fetch' && args[1] === 'gh') w.fetchHead = sha(3);
      return r;
    };
    const results = await followTrunk(exec, 'C:/repo', 'azdo', 'main', ['gh']);
    expect(results).toEqual([{ remote: 'gh', state: 'pushed' }]);
    expect(w.remotes.gh?.main).toBe(sha(3));
  });
});
