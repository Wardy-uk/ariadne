// A fake git for the mirror tests: commits as a parent map, remotes as branch tips, FETCH_HEAD, and a log of every call.
// It refuses a push that is not a fast-forward, as git does, so a test can see a push that would have needed force.

import { type Exec, type ExecResult } from '../../src/runner/exec.js';

export const sha = (n: number): string => n.toString(16).padStart(40, '0');

export interface World {
  /** Each commit's parent (a root has none). */
  parents: Record<string, string | null>;
  /** The branch tips on each remote. */
  remotes: Record<string, Record<string, string>>;
  /** The local copy of the PR remote's trunk, and the last fetch's FETCH_HEAD. */
  tracking: Record<string, string>;
  fetchHead: string;
  /** Remotes whose fetch or push fails, with git's stderr. */
  failFetch: Record<string, string>;
  failPush: Record<string, string>;
}

const history = (): Pick<World, 'parents'> => ({ parents: { [sha(1)]: null, [sha(2)]: sha(1), [sha(3)]: sha(2), [sha(4)]: sha(1) } });
export const world = (remotes: World['remotes']): World => ({ ...history(), remotes, tracking: {}, fetchHead: '', failFetch: {}, failPush: {} });

function ancestor(w: World, a: string, b: string): boolean {
  for (let at: string | null | undefined = b; at; at = w.parents[at]) if (at === a) return true;
  return false;
}

export interface Call {
  file: string;
  args: string[];
  cwd?: string;
  env?: NodeJS.ProcessEnv;
}

export function fakeGit(w: World): { exec: Exec; calls: Call[] } {
  const calls: Call[] = [];
  const exec: Exec = async (file, args, opts) => {
    calls.push({ file, args, ...(opts?.cwd !== undefined ? { cwd: opts.cwd } : {}), ...(opts?.env ? { env: opts.env } : {}) });
    const ok = (stdout = ''): ExecResult => ({ code: 0, stdout, stderr: '' });
    const fail = (stderr: string, code = 1): ExecResult => ({ code, stdout: '', stderr });
    const [sub, a, b] = args;
    if (sub === 'remote' && a === 'get-url') return a && b && w.remotes[b] ? ok(`https://example.test/${b}.git\n`) : fail(`error: No such remote '${b}'`, 2);
    if (sub === 'config') return ok(`https://example.test/${args[2]}\n`);
    if (sub === 'fetch' && b?.startsWith('+refs/heads/')) {
      if (w.failFetch[a as string]) return fail(w.failFetch[a as string] as string, 128);
      const trunk = b.slice('+refs/heads/'.length).split(':')[0] as string;
      const tip = w.remotes[a as string]?.[trunk];
      if (!tip) return fail(`fatal: couldn't find remote ref refs/heads/${trunk}`, 128);
      w.tracking[`${a}/${trunk}`] = tip;
      return ok();
    }
    if (sub === 'fetch') {
      if (w.failFetch[a as string]) return fail(w.failFetch[a as string] as string, 128);
      const tip = w.remotes[a as string]?.[(b ?? '').replace('refs/heads/', '')];
      if (!tip) return fail(`fatal: couldn't find remote ref ${b}`, 128);
      w.fetchHead = tip;
      return ok();
    }
    if (sub === 'rev-parse' && a === 'FETCH_HEAD') return ok(`${w.fetchHead}\n`);
    if (sub === 'rev-parse' && a?.startsWith('refs/remotes/')) {
      const [, , remote, ...trunk] = a.split('/');
      return ok(`${w.tracking[`${remote}/${trunk.join('/')}`] ?? ''}\n`);
    }
    if (sub === 'merge-base' && a === '--is-ancestor') return ancestor(w, b as string, args[3] as string) ? ok() : fail('', 1);
    if (sub === 'push') {
      if (w.failPush[a as string]) return fail(`To https://example.test/${a}.git\n${w.failPush[a as string]}`, 1);
      const [src, dst] = (b as string).split(':');
      const remote = w.remotes[a as string] as Record<string, string>;
      const target = (dst as string).replace('refs/heads/', '');
      const tip = (src as string).startsWith('refs/heads/') ? sha(9) : (src as string);
      // A plain push: refused unless it moves the branch forward, as git does.
      const current = remote[target];
      if (current !== undefined && !ancestor(w, current, tip)) return fail(` ! [rejected]        ${dst} (non-fast-forward)`, 1);
      remote[target] = tip;
      return ok();
    }
    return ok();
  };
  return { exec, calls };
}

/** The calls of a fake git, as `git <args>` lines. */
export const lines = (calls: Call[]): string[] => calls.map((c) => `${c.file} ${c.args.join(' ')}`);
