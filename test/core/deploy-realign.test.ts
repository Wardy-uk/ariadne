// The failed deployedSha check, pure: the recipe's `checkout`, what a diagnosis says in each of its three cases, and the
// two commands Realign runs (which can never force, delete or move more than the one branch).

import { describe, expect, it } from 'vitest';
import {
  type DiagnoseInput,
  type RealignPlan,
  checkPlan,
  checkRecipe,
  diagnoseLive,
  diagnosisLine,
  isBranchName,
  isHostName,
  isHostPath,
  parseHostLog,
  parseHostState,
  parseTrunkLog,
  realignHostCommand,
  realignLines,
  realignPushArgs,
} from '../../src/core/deploy.js';

const sha = (c: string): string => c.repeat(40);
const LIVE = sha('a');
const MATCH = sha('b');
const TREE = sha('1');
const PARENT = sha('2');

const recipe = (deployedSha: object) => ({ deployedSha, steps: [{ name: 'a', type: 'run', command: 'x' }] });

const plan: RealignPlan = { host: 'pi5', checkout: '/mnt/data/nuero', branch: 'main', live: LIVE, match: MATCH, tree: TREE };

const input = (over: Partial<DiagnoseInput> = {}): DiagnoseInput => ({
  host: 'pi5',
  checkout: '/mnt/data/nuero',
  trunk: 'main',
  live: LIVE,
  hostLog: [{ sha: LIVE, tree: TREE, parents: [PARENT], subject: 'docs: tidy' }],
  state: { branch: 'main', head: LIVE, dirty: [] },
  trunkLog: [
    { sha: sha('c'), tree: sha('3'), parents: [MATCH] },
    { sha: MATCH, tree: TREE, parents: [PARENT] },
  ],
  localHas: new Set([PARENT]),
  ...over,
});

describe("deployedSha's checkout", () => {
  it('is optional, and a plain absolute path on a plain host when given', () => {
    expect(checkRecipe(recipe({ command: 'git rev-parse HEAD' }))).toBeNull();
    expect(checkRecipe(recipe({ host: 'pi5', command: 'git -C /mnt/data/nuero rev-parse HEAD', checkout: '/mnt/data/nuero' }))).toBeNull();
    expect(checkRecipe(recipe({ command: 'git rev-parse HEAD', checkout: '/mnt/data/nuero' }))).toBe("deployedSha's checkout needs a host");
    for (const bad of ['mnt/data', '/mnt/data nuero', "/mnt/'x", '/mnt/../etc', '/mnt/./x', '/mnt/$HOME', '/mnt/x;rm', '/', '', 5]) {
      expect(checkRecipe(recipe({ host: 'pi5', command: 'x', checkout: bad })), String(bad)).toMatch(/checkout should be an absolute path/);
    }
    expect(checkRecipe(recipe({ host: '-oProxyCommand=x', command: 'x', checkout: '/mnt/n' }))).toMatch(/plain ssh host/);
  });

  it('names only what a command may carry', () => {
    expect(isHostName('pi5')).toBe(true);
    expect(isHostName('nick@pi5.local')).toBe(true);
    expect(isHostName('-pi5')).toBe(false);
    expect(isHostName('pi 5')).toBe(false);
    expect(isHostPath('/mnt/data/nuero')).toBe(true);
    expect(isHostPath('/mnt/data/nuero/')).toBe(false);
    expect(isBranchName('main')).toBe(true);
    expect(isBranchName('release/1.2')).toBe(true);
    for (const bad of ['', '-x', 'a..b', 'a b', "a'b", 'a/', 'x.lock', 'a$(b)']) expect(isBranchName(bad), bad).toBe(false);
  });
});

describe('the commands Realign runs', () => {
  it('the push is one new ref named for the commit: never a branch, forced, or deleted', () => {
    expect(realignPushArgs(plan)).toEqual(['push', 'pi5:/mnt/data/nuero', `${MATCH}:refs/ariadne/realign-bbbbbbb`]);
    const args = realignPushArgs(plan).join(' ');
    expect(args).not.toMatch(/--force|--delete|--mirror|-f\b|\+/);
    expect(realignPushArgs(plan)[2]).toMatch(/^[0-9a-f]{40}:refs\/ariadne\//);
  });

  it('the host command checks first, then moves the one branch from the live commit by compare-and-swap', () => {
    const c = realignHostCommand(plan);
    expect(c.startsWith("cd '/mnt/data/nuero' && ")).toBe(true);
    // Every guard comes before the move, and the move is the last thing.
    const move = c.indexOf('git update-ref');
    expect(move).toBeGreaterThan(c.indexOf('git status --porcelain --untracked-files=no'));
    expect(c.slice(move)).toBe(`git update-ref -m 'ariadne: realign to bbbbbbb' refs/heads/main ${MATCH} ${LIVE}`);
    expect(c).toContain(`[ "$(git symbolic-ref --short -q HEAD)" = 'main' ]`);
    expect(c).toContain(`[ "$(git rev-parse HEAD)" = '${LIVE}' ]`);
    expect(c).toContain(`[ "$(git rev-parse '${LIVE}^{tree}')" = '${TREE}' ]`);
    expect(c).toContain(`[ "$(git rev-parse '${MATCH}^{tree}')" = '${TREE}' ]`);
    // Tracked files only: untracked files are fine.
    expect(c).toContain('git status --porcelain --untracked-files=no');
    // Nothing that rewrites a working tree, a history or a remote.
    expect(c).not.toMatch(/reset|checkout|clean|stash|--force|push|rm |merge/);
    expect(c.match(/&&/g)).toHaveLength(6);
  });

  it('refuses a plan with anything a shell or git could take for more than a name or a sha', () => {
    const bad: Partial<RealignPlan>[] = [
      { host: '-oProxyCommand=x' },
      { host: 'pi5;reboot' },
      { checkout: "/mnt/x'; reboot; '" },
      { checkout: '/mnt/../x' },
      { branch: 'main; reboot' },
      { branch: '--force' },
      { live: 'HEAD' },
      { match: 'main' },
      { tree: `${TREE}x` },
    ];
    for (const b of bad) {
      const p = { ...plan, ...b };
      expect(() => checkPlan(p), JSON.stringify(b)).toThrow();
      expect(() => realignPushArgs(p)).toThrow();
      expect(() => realignHostCommand(p)).toThrow();
    }
  });

  it('shows the push, then the ssh command, exactly as they run', () => {
    expect(realignLines(plan)).toEqual([`git ${realignPushArgs(plan).join(' ')}`, `ssh pi5 ${realignHostCommand(plan)}`]);
  });
});

describe('reading what the host and the trunk said', () => {
  it("parses the host's log, the trunk's log and the host's state, and refuses anything else", () => {
    expect(parseHostLog(`${LIVE}\t${TREE}\t${PARENT}\tdocs: tidy\n${PARENT}\t${sha('3')}\t\tstart\n`)).toEqual([
      { sha: LIVE, tree: TREE, parents: [PARENT], subject: 'docs: tidy' },
      { sha: PARENT, tree: sha('3'), parents: [], subject: 'start' },
    ]);
    expect(parseHostLog('fatal: not a git repository')).toBeNull();
    expect(parseTrunkLog(`${LIVE} ${TREE} ${PARENT}\n${PARENT} ${sha('3')}\n`)).toEqual([
      { sha: LIVE, tree: TREE, parents: [PARENT] },
      { sha: PARENT, tree: sha('3'), parents: [] },
    ]);
    expect(parseTrunkLog('nonsense')).toBeNull();
    expect(parseHostState(`branch=main\nhead=${LIVE}\n M docs/a.md\n`)).toEqual({ branch: 'main', head: LIVE, dirty: ['docs/a.md'] });
    expect(parseHostState(`branch=\nhead=${LIVE}\n`)).toEqual({ branch: '', head: LIVE, dirty: [] });
    expect(parseHostState('bash: cd: no such directory')).toBeNull();
  });
});

describe('diagnoseLive: which of the three cases it is', () => {
  it('(a) the same tree and parent under another id: same content, with Realign to the matching commit', () => {
    const d = diagnoseLive(input());
    expect(d).toMatchObject({ case: 'same-content', host: 'pi5', live: LIVE, match: MATCH, refused: null, plan });
    expect(diagnosisLine(d, 'C:/nuero')).toBe(
      `the live commit aaaaaaa isn't in C:/nuero: pi5 holds the same files and parent as bbbbbbb here: the same change committed twice, under two commit ids. Realign pi5 to bbbbbbb puts it right.`,
    );
  });

  it('(a) is refused, and says why, when the host checkout has uncommitted changes to tracked files, a detached HEAD or another HEAD', () => {
    const dirty = diagnoseLive(input({ state: { branch: 'main', head: LIVE, dirty: ['a.js', 'b.js'] } }));
    expect(dirty).toMatchObject({ case: 'same-content', refused: "pi5's checkout has uncommitted changes to tracked files (a.js, b.js): commit or undo them there first" });
    expect(diagnosisLine(dirty, 'C:/nuero')).toContain('Realign is refused: pi5\'s checkout has uncommitted changes');
    expect(diagnoseLive(input({ state: { branch: '', head: LIVE, dirty: [] } }))).toMatchObject({ refused: expect.stringMatching(/detached HEAD/) });
    expect(diagnoseLive(input({ state: { branch: 'main', head: sha('9'), dirty: [] } }))).toMatchObject({ refused: expect.stringMatching(/not the live commit/) });
  });

  it('is not case (a) when the trees differ, or the parent does: the host has commits of its own', () => {
    for (const trunkLog of [
      [{ sha: MATCH, tree: sha('4'), parents: [PARENT] }],
      [{ sha: MATCH, tree: TREE, parents: [sha('5')] }],
      [{ sha: MATCH, tree: TREE, parents: [PARENT, sha('5')] }],
    ]) {
      const d = diagnoseLive(input({ trunkLog }));
      expect(d.case).toBe('diverged');
    }
  });

  it('(b) lists the commits only the host has, newest first, up to the first one this checkout knows; it offers nothing to reset', () => {
    const second = { sha: sha('d'), tree: sha('6'), parents: [PARENT], subject: 'hotfix on the host' };
    const d = diagnoseLive(
      input({
        trunkLog: [{ sha: sha('c'), tree: sha('3'), parents: [PARENT] }],
        hostLog: [{ sha: LIVE, tree: TREE, parents: [second.sha], subject: 'second' }, second, { sha: PARENT, tree: sha('7'), parents: [], subject: 'shared' }],
      }),
    );
    expect(d).toEqual({
      case: 'diverged',
      host: 'pi5',
      live: LIVE,
      trunk: 'main',
      hostOnly: [
        { sha: LIVE, subject: 'second' },
        { sha: second.sha, subject: 'hotfix on the host' },
      ],
      more: false,
    });
    const line = diagnosisLine(d, 'C:/nuero');
    expect(line).toBe("the live commit aaaaaaa isn't in C:/nuero: pi5 has 2 commits that main doesn't (aaaaaaa second; ddddddd hotfix on the host). ARIADNE never resets a host: bring them into main by a PR or by hand, then Deploy now.");
    expect(d).not.toHaveProperty('plan');
  });

  it('(b) says "or more" when the host log ran out before any commit this checkout knows', () => {
    const many = Array.from({ length: 30 }, (_, i) => ({ sha: (i + 10).toString(16).padStart(2, '0').repeat(20), tree: sha('6'), parents: [], subject: `c${i}` }));
    const d = diagnoseLive(input({ trunkLog: [], hostLog: [{ ...many[0]!, sha: LIVE }, ...many.slice(1)], localHas: new Set() }));
    expect(d).toMatchObject({ case: 'diverged', more: true });
    expect(diagnosisLine(d, 'C:/nuero')).toContain('30 or more commits');
  });

  it("(c) can't tell when the host's log doesn't start at the live commit", () => {
    const d = diagnoseLive(input({ hostLog: [{ sha: sha('e'), tree: TREE, parents: [PARENT], subject: 'x' }] }));
    expect(d).toMatchObject({ case: 'unknown', why: "pi5's log doesn't start at the live commit aaaaaaa" });
    expect(diagnosisLine(d, 'C:/nuero')).toBe("the live commit aaaaaaa isn't in C:/nuero, and ARIADNE couldn't tell why: pi5's log doesn't start at the live commit aaaaaaa.");
  });

  it('shows a host commit message as one safe line, cut', () => {
    const d = diagnoseLive(input({ trunkLog: [], hostLog: [{ sha: LIVE, tree: TREE, parents: [], subject: `a\u0007b\nc${'x'.repeat(200)}` }], localHas: new Set() }));
    const subject = (d as { hostOnly: { subject: string }[] }).hostOnly[0]?.subject ?? '';
    expect(subject).not.toMatch(/[\u0000-\u001f]/);
    expect(subject.length).toBeLessThanOrEqual(80);
  });
});
