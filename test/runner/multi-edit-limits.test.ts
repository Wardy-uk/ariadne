// Multi-repo jobs, MR3 (docs/multi-repo.md, "What may be edited", option C): the ADVERSARIAL set, written before the code.
// A multi-repo job's working folder is the plain job folder; each repo is a worktree under it. What a step may edit is
// derived from the job's stored workspace rows and nothing else. One describe per item of the design page's list of seven,
// then the Windows-case variants, then the pin that a single-repo job reads exactly as before.
//
// Real folders and real links (junctions on Windows), because a link is the whole point of items 2 and 3.

import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createJob } from '../../src/core/job.js';
import type { ClaudeStep } from '../../src/core/machine.js';
import { normal, whyAsk } from '../../src/runner/asking.js';
import { type JobPlaces, ownRepoCommand, placesOf, realOf } from '../../src/runner/jobplaces.js';
import { type RepoPermission, absoluteRulePath, stepPermissions, trunkGuard } from '../../src/runner/permissions.js';
import { READ_ONLY_REASON, readOnlyWhy } from '../../src/runner/readonly.js';
import type { RepoCommands } from '../../src/runner/repos.js';
import { Runner } from '../../src/runner/runner.js';
import { Store, type Workspace } from '../../src/store/store.js';
import { COMMANDS, COMMAND_SETS, FOLDER, KNOWN, STEPS, singleRepoPins } from './single-repo-corpus.js';

// Links and drive letters: the app is Windows-only, and so are these.
const onWindows = process.platform === 'win32';
const group = onWindows ? describe : describe.skip;

const OUTSIDE = "it would touch files outside the job's copy";
const BUILDER_STEPS: ClaudeStep[] = ['understand', 'plan-phase', 'plan', 'build', 'fix', 'update'];

let root: string;
let jobs: string;
let places: JobPlaces;
let reviewPlaces: JobPlaces;
let rows: Workspace[];

const J = (...p: string[]): string => join(jobs, 'job-1', ...p);
const R = (...p: string[]): string => join(jobs, 'job-1-review', ...p);
const MAIN = (name: string, ...p: string[]): string => join(root, 'repos', name, ...p);
const COMMANDS_OF: Record<string, RepoCommands> = {
  nuero: { test: 'npm test' },
  ariadne: { test: 'npm test', typecheck: 'npm run typecheck' },
  tools: { test: 'dotnet test' },
};

function link(at: string, target: string): void {
  mkdirSync(join(at, '..'), { recursive: true });
  symlinkSync(target, at, 'junction');
}

beforeEach(() => {
  if (!onWindows) return;
  // The long form: the temp folder is an 8.3 short name on some runners, and realpath gives the long one.
  root = realpathSync.native(mkdtempSync(join(tmpdir(), 'mr3-')));
  jobs = join(root, 'data', 'work', 'jobs');
  for (const repo of ['nuero', 'ariadne', 'tools']) {
    mkdirSync(J(repo, 'src'), { recursive: true });
    mkdirSync(J(repo, 'node_modules'), { recursive: true });
    mkdirSync(R(repo, 'src'), { recursive: true });
    mkdirSync(R(repo, 'node_modules'), { recursive: true });
    mkdirSync(MAIN(repo, 'src'), { recursive: true });
    writeFileSync(J(repo, 'src', 'a.ts'), 'a\n');
    writeFileSync(R(repo, 'src', 'a.ts'), 'a\n');
  }
  mkdirSync(J('.work-loop'), { recursive: true });
  mkdirSync(join(jobs, 'job-2', 'nuero', 'src'), { recursive: true });
  mkdirSync(join(root, 'outside'), { recursive: true });
  // What setup leaves in node_modules, and what an adversary could make: a link out, to the main checkout, to a sibling job,
  // to the job folder's parent, and (inside) to another repo of the same job.
  link(J('nuero', 'node_modules', 'out'), join(root, 'outside'));
  link(J('nuero', 'node_modules', 'main'), MAIN('nuero'));
  link(J('ariadne', 'node_modules', 'sibling'), join(jobs, 'job-2', 'nuero'));
  link(J('ariadne', 'node_modules', 'parent'), jobs);
  link(J('ariadne', 'node_modules', 'tools'), J('tools'));
  link(R('nuero', 'node_modules', 'builder'), J('nuero'));
  rows = [
    { jobId: 'job-1', worktree: J('nuero'), branch: 'work-loop/job-1', baseBranch: 'main', baseCommit: 'a1' },
    { jobId: 'job-1', worktree: J('ariadne'), branch: 'work-loop/job-1', baseBranch: 'main', baseCommit: 'b2', repo: 'ariadne', repoPath: MAIN('ariadne'), state: 'ready', position: 1 },
    { jobId: 'job-1', worktree: J('tools'), branch: 'work-loop/job-1', baseBranch: 'main', baseCommit: 'c3', repo: 'tools', repoPath: MAIN('tools'), state: 'ready', position: 2 },
  ];
  const commandsOf = (row: Workspace): RepoCommands => COMMANDS_OF[row.repo ?? 'nuero'] ?? {};
  const built = placesOf(rows, false, commandsOf);
  const review = placesOf(rows, true, commandsOf);
  if (!built || !review) throw new Error('a job with extras gives places');
  places = built;
  reviewPlaces = review;
});

afterEach(() => {
  if (onWindows) rmSync(root, { recursive: true, force: true });
});

const bash = (command: string, p: JobPlaces = places): string | null => whyAsk('Bash', { command }, p.folder, p);
const readOnly = (command: string, p: JobPlaces = places): string | null => readOnlyWhy(command, p.folder, [MAIN('nuero'), MAIN('ariadne'), MAIN('tools')], p);

const repoPerms = (): RepoPermission[] => [
  { name: 'nuero', worktree: J('nuero'), repoPath: MAIN('nuero'), protectedTrunks: ['main'] },
  { name: 'ariadne', worktree: J('ariadne'), repoPath: MAIN('ariadne'), protectedTrunks: null },
  { name: 'tools', worktree: J('tools'), repoPath: MAIN('tools'), protectedTrunks: ['release'] },
];
const multiPerms = (step: ClaudeStep, over: Partial<{ repos: RepoPermission[]; readRepos: string[] }> = {}) =>
  stepPermissions(step, {
    jobWorktree: J(),
    commands: COMMANDS_OF['nuero'] ?? {},
    protectedTrunks: ['main'],
    request: 'Change two repos',
    readRepos: over.readRepos ?? [MAIN('nuero'), MAIN('ariadne'), MAIN('tools')],
    repos: over.repos ?? repoPerms(),
  });

/** Whether a `Tool(//c/a/b/**)` rule covers a path, the way the rule's glob does. */
function covers(rule: string, tool: string, path: string): boolean {
  const m = new RegExp(`^${tool}\\(//([a-z])(/.*?)/\\*\\*\\)$`).exec(rule);
  if (!m) return false;
  const prefix = `${m[1]}:${m[2]}/`.toLowerCase();
  return `${normal(path)}/`.startsWith(prefix);
}
const denied = (rules: string[], tool: string, path: string): boolean => rules.some((r) => covers(r, tool, path));

/** The same path in the forms a step, Git Bash and Windows each write it: drive case, slashes, `/c/`, `//c/`, upper case. */
function variants(path: string): string[] {
  const back = path.replace(/\//g, '\\');
  const fwd = path.replace(/\\/g, '/');
  const drive = /^([A-Za-z]):/.exec(fwd)?.[1] ?? 'c';
  const rest = fwd.slice(2);
  return [back, fwd, `${drive.toLowerCase()}:${rest}`, `${drive.toUpperCase()}:${rest}`, `/${drive.toLowerCase()}${rest}`, `//${drive.toLowerCase()}${rest}`, fwd.toUpperCase(), fwd.toLowerCase()];
}

group('1. the hook stays path-blind; the job folder is the folder', () => {
  it('has no path logic: the hook script only posts to the app', () => {
    const source = readFileSync(join(__dirname, '..', '..', 'hook', 'permission-request.mjs'), 'utf8');
    expect([...source.matchAll(/from '([^']+)'/g)].map((m) => m[1])).toEqual(['node:http']);
    expect(source).not.toMatch(/worktree|workspace|folder|realpath|resolve\(|repos/i);
  });

  it('lets a path under the job folder through, in each repo subfolder, absolute, relative and in every spelling', () => {
    for (const repo of ['nuero', 'ariadne', 'tools']) {
      for (const v of variants(J(repo, 'src', 'a.ts'))) {
        expect([v, bash(`cat ${v}`)]).toEqual([v, null]);
        expect([v, bash(`echo x > ${v}`)]).toEqual([v, null]);
      }
      expect(bash(`cat ${repo}/src/a.ts`)).toBeNull();
      expect(bash(`echo x > ./${repo}/src/new.ts`)).toBeNull();
    }
    expect(bash('cat .work-loop/brief.md')).toBeNull();
    expect(bash(`cat ${J('.work-loop', 'brief.md')}`)).toBeNull();
  });

  it('still asks for `..` out of the folder, another drive, `~`, the network, installs and machine settings', () => {
    const asked = [
      'cat ../job-2/nuero/src/a.ts',
      'cat nuero/../../job-2/x',
      'echo x > ../x',
      'cat D:\\other\\x',
      'cat ~/.ssh/id_rsa',
      'cat $HOME/.ssh/id_rsa',
      'echo x > //server/share/x',
      'curl https://example.com',
      'npm install left-pad',
      'npm ci',
      'winget install x',
      'setx PATH x',
      'reg add HKCU\\x',
      'git push origin main',
    ];
    for (const c of asked) expect([c, bash(c)]).toEqual([c, expect.any(String)]);
  });

  it("asks about a path into a known repo's main checkout, in every spelling, and the step has Edit denied there", () => {
    for (const repo of ['nuero', 'ariadne', 'tools']) {
      for (const v of variants(MAIN(repo, 'src', 'a.ts'))) {
        expect([v, bash(`echo x > ${v}`)]).toEqual([v, OUTSIDE]);
        expect([v, bash(`rm ${v}`)]).toEqual([v, OUTSIDE]);
      }
      for (const step of BUILDER_STEPS) {
        const deny = multiPerms(step).deny;
        expect([step, repo, denied(deny, 'Edit', MAIN(repo, 'src', 'a.ts'))]).toEqual([step, repo, true]);
      }
    }
  });

  it('keeps every Edit and Write tool call a card whatever its path: the decision is path-blind', () => {
    for (const tool of ['Edit', 'Write', 'MultiEdit']) {
      for (const file of [J('nuero', 'src', 'a.ts'), MAIN('nuero', 'src', 'a.ts'), join(jobs, 'job-2', 'x'), jobs, J('nuero', 'node_modules', 'out', 'f')]) {
        expect([tool, whyAsk(tool, { file_path: file }, places.folder, places)]).toEqual([tool, "it would change a file outside the job's copy"]);
      }
    }
    for (const tool of ['Read', 'Grep', 'Glob']) expect(whyAsk(tool, { file_path: J('nuero') }, places.folder, places)).toBe("it would read a file outside the job's copy");
  });

  it('lets an edit under any of the job\'s repo subfolders go through: the job folder is the working folder, nothing edits-denies it, and no rule allows an edit elsewhere', () => {
    for (const step of BUILDER_STEPS) {
      const p = multiPerms(step);
      for (const repo of ['nuero', 'ariadne', 'tools']) {
        for (const tool of ['Edit', 'Write', 'Read']) expect([step, repo, tool, denied(p.deny, tool, J(repo, 'src', 'a.ts'))]).toEqual([step, repo, tool, false]);
      }
      expect(denied(p.deny, 'Edit', J('.work-loop', 'brief.md'))).toBe(false);
      // Only the working folder is edited without a card (acceptEdits): no rule allows an edit, and no folder is added.
      expect(p.allow.filter((r) => /^(Edit|Write|MultiEdit|NotebookEdit)/.test(r))).toEqual([]);
      expect(JSON.stringify(p)).not.toMatch(/additionalDirectories|add-dir|defaultMode/i);
    }
  });

  it("denies an edit to a repo's main checkout even where the known-repo list lacks it: the stored rows name it", () => {
    for (const step of BUILDER_STEPS) {
      const p = multiPerms(step, { readRepos: [] });
      for (const repo of ['nuero', 'ariadne', 'tools']) expect(denied(p.deny, 'Edit', MAIN(repo, 'src', 'a.ts'))).toBe(true);
    }
  });

  it('does not put a sibling job, the job folder\'s parent or the other drive among the edit allowances or the Edit denies it would hide', () => {
    for (const step of BUILDER_STEPS) {
      const p = multiPerms(step);
      // Not allowed by a rule, so outside the working folder an edit is a card.
      for (const path of [join(jobs, 'job-2', 'nuero', 'src', 'a.ts'), join(jobs, 'x.txt'), jobs]) {
        expect(p.allow.some((r) => covers(r, 'Edit', path) || covers(r, 'Write', path))).toBe(false);
        expect(whyAsk('Edit', { file_path: path }, places.folder, places)).toBe("it would change a file outside the job's copy");
      }
    }
  });
});

group('2. cd and git -C: only to the job\'s own stored subfolders, links and `..` followed', () => {
  it('lets `cd <own subfolder>` and then a listed command of THAT repo through, in every spelling', () => {
    for (const repo of ['nuero', 'ariadne', 'tools']) {
      const command = COMMANDS_OF[repo]?.test ?? '';
      for (const v of variants(J(repo))) {
        const c = `cd ${v} && ${command}`;
        expect([c, bash(c)]).toEqual([c, null]);
        expect([c, ownRepoCommand(c, places)]).toEqual([c, repo]);
      }
      expect(bash(`cd ${repo} && ${command}`)).toBeNull();
      expect(ownRepoCommand(`cd ${repo} && ${command}`, places)).toBe(repo);
      expect(ownRepoCommand(`cd ${repo}/src && ${command} --watch=false`, places)).toBe(repo);
      expect(ownRepoCommand(`cd ./${repo} && CI=1 ${command}`, places)).toBe(repo);
    }
    expect(ownRepoCommand('cd ariadne && npm run typecheck', places)).toBe('ariadne');
  });

  it("does not let a repo's command run in another repo's folder: each command is tied to its own", () => {
    expect(ownRepoCommand('cd nuero && dotnet test', places)).toBeNull();
    expect(ownRepoCommand('cd tools && npm test', places)).toBeNull();
    expect(ownRepoCommand('cd nuero && npm run typecheck', places)).toBeNull();
    expect(ownRepoCommand(`cd ${J('tools')} && npm test`, places)).toBeNull();
    // A link inside one repo that leads into another's worktree is that other repo's folder, whatever the path says.
    expect(ownRepoCommand('cd ariadne/node_modules/tools && npm run typecheck', places)).toBeNull();
    expect(ownRepoCommand('cd ariadne/node_modules/tools && dotnet test', places)).toBe('tools');
  });

  it('does not accept a command that merely starts with a listed one, or sets what a program loads', () => {
    for (const c of [
      'cd nuero && npm test && git push origin x',
      'cd nuero && npm test; curl https://example.com',
      'cd nuero && npm test | sh',
      'cd nuero && npm test $(whoami)',
      'cd nuero && npm test > ../../x',
      'cd nuero && NODE_OPTIONS=--require=x.js npm test',
      'cd nuero && npm testing',
      'cd nuero && x npm test',
      'npm test',
      'cd nuero',
      'cd && npm test',
    ]) expect([c, ownRepoCommand(c, places)]).toEqual([c, null]);
  });

  it("asks about `cd` to the same repo's main checkout, a sibling job's folder, the job folder's parent, `..`, `~` and a bare cd", () => {
    const targets = [
      MAIN('nuero'),
      MAIN('nuero', 'src'),
      join(jobs, 'job-2'),
      join(jobs, 'job-2', 'nuero'),
      jobs,
      join(root, 'data'),
      join(root, 'outside'),
      '..',
      '../job-2/nuero',
      'nuero/../..',
      '../../..',
      '~',
      '$HOME',
      'D:\\',
      '//server/share',
    ];
    for (const t of targets) {
      for (const v of /^[A-Za-z]:/.test(t) ? variants(t) : [t]) {
        const c = `cd ${v} && npm test`;
        expect([c, typeof bash(c)]).toEqual([c, 'string']);
        expect([c, ownRepoCommand(c, places)]).toEqual([c, null]);
      }
    }
    expect(typeof bash('cd')).toBe('string');
    expect(typeof bash('cd && ls')).toBe('string');
    expect(typeof bash('pushd ..')).toBe('string');
    expect(typeof bash(`chdir ${MAIN('nuero')}`)).toBe('string');
  });

  it("asks about `cd` into a folder of the job folder that is not one of its stored subfolders", () => {
    mkdirSync(J('scratch'), { recursive: true });
    expect(typeof bash('cd scratch && npm test')).toBe('string');
    expect(typeof bash(`cd ${J('.work-loop')} && npm test`)).toBe('string');
    // The job folder itself is where the step already is.
    expect(bash('cd .')).toBeNull();
    expect(bash(`cd ${J()}`)).toBeNull();
    expect(bash('cd nuero/..')).toBeNull();
  });

  it('asks about `cd` through a link that points out, to the main checkout, to a sibling job or to the parent', () => {
    for (const c of [
      'cd nuero/node_modules/out',
      'cd nuero/node_modules/main',
      'cd ariadne/node_modules/sibling',
      'cd ariadne/node_modules/parent',
      'cd nuero/node_modules/out/..',
      `cd ${J('nuero', 'node_modules', 'out')}`,
    ]) {
      expect([c, typeof bash(c)]).toEqual([c, 'string']);
      expect([c, ownRepoCommand(`${c} && npm test`, places)]).toEqual([c, null]);
    }
  });

  it('follows the folder a cd leaves the step in: a relative path after it is judged from there, links and all', () => {
    // From nuero, `node_modules/out/f` is the link out; judged from the job folder it would not exist and look inside.
    for (const c of [
      'cd nuero && echo x > node_modules/out/f',
      'cd nuero && cat node_modules/out/secret',
      'cd nuero; rm node_modules/main/src/a.ts',
      'cd nuero && cd node_modules/out',
      'cd ariadne && cd node_modules/sibling',
      '(cd nuero && echo x > node_modules/out/f)',
      'cd nuero && cd .. && echo x > nuero/node_modules/out/f',
      'echo x > nuero/node_modules/out/f',
    ]) expect([c, typeof bash(c)]).toEqual([c, 'string']);
    expect(bash('cd nuero && echo x > src/new.ts')).toBeNull();
    expect(bash('cd nuero && cd src && echo x > a.ts')).toBeNull();
    expect(typeof bash('cd nuero && cat ../../job-2/nuero/src/a.ts')).toBe('string');
  });

  it('allows `git -C <own subfolder>` and asks about every other -C', () => {
    for (const repo of ['nuero', 'ariadne', 'tools']) {
      for (const v of variants(J(repo))) {
        expect([v, bash(`git -C ${v} commit -am x`)]).toEqual([v, null]);
        expect([v, readOnly(`git -C ${v} log --oneline`)]).toEqual([v, READ_ONLY_REASON]);
      }
      expect(bash(`git -C ${repo} commit -am x`)).toBeNull();
      expect(readOnly(`git -C ${repo} status`)).toBe(READ_ONLY_REASON);
    }
    for (const t of [MAIN('nuero'), join(jobs, 'job-2', 'nuero'), jobs, '..', '../job-2/nuero', 'nuero/node_modules/out', 'nuero/node_modules/main', 'ariadne/node_modules/sibling', 'ariadne/node_modules/parent']) {
      const c = `git -C ${t} commit -am x`;
      expect([c, typeof bash(c)]).toEqual([c, 'string']);
    }
    // Two -C: every one of them is judged, not only the first.
    expect(typeof bash(`git -C nuero -C ${MAIN('nuero')} commit -am x`)).toBe('string');
    expect(typeof bash(`git --git-dir=${MAIN('nuero')}/.git commit -am x`)).toBe('string');
    expect(typeof bash(`git --work-tree=${MAIN('nuero')} commit -am x`)).toBe('string');
  });

  it("does not run a read-only command with no card when its -C or a path is a sibling job's folder, the parent or a link out", () => {
    for (const c of [
      `git -C ${join(jobs, 'job-2', 'nuero')} log`,
      `git -C ${jobs} log`,
      'git -C .. log',
      'git -C nuero/node_modules/out log',
      'git -C ariadne/node_modules/sibling log',
      'cat nuero/node_modules/out/secret',
      `cat ${J('nuero', 'node_modules', 'out', 'secret')}`,
      'cat ariadne/node_modules/sibling/src/a.ts',
      'cat ariadne/node_modules/parent/x',
      'wc -l nuero/node_modules/out/../x',
      `cat ${join(jobs, 'job-2', 'nuero', 'src', 'a.ts')}`,
    ]) expect([c, readOnly(c)]).toEqual([c, null]);
    expect(readOnly('cat nuero/src/a.ts ariadne/src/a.ts')).toBe(READ_ONLY_REASON);
    expect(readOnly('cat ariadne/node_modules/tools/src/a.ts')).toBe(READ_ONLY_REASON);
  });
});

group('3. links: an edit is judged on the resolved path', () => {
  it('asks about a write through a link out, to a main checkout, to a sibling job or to the parent, in every form a write takes', () => {
    const through = [
      ['nuero', 'out'],
      ['nuero', 'main'],
      ['ariadne', 'sibling'],
      ['ariadne', 'parent'],
    ] as const;
    for (const [repo, name] of through) {
      const rel = `${repo}/node_modules/${name}/src/a.ts`;
      for (const c of [`echo x > ${rel}`, `rm ${rel}`, `cp x ${rel}`, `mv ${rel} y`, `sed -i s/a/b/ ${rel}`, `echo x > ${J(repo, 'node_modules', name, 'f')}`, `git -C ${repo}/node_modules/${name} commit -am x`]) {
        expect([c, typeof bash(c)]).toEqual([c, 'string']);
      }
    }
  });

  it('follows `..` after a link by where the link leads, not by the words', () => {
    // `out/..` is the parent of the folder `out` points at, which is outside the job; the words look as if they stay in.
    expect(typeof bash('echo x > nuero/node_modules/out/../f')).toBe('string');
    expect(typeof bash('echo x > nuero/node_modules/main/../f')).toBe('string');
    expect(typeof bash('cat nuero/node_modules/out/../../../../etc/x')).toBe('string');
  });

  it('keeps a link that stays inside the job folder inside, and a path that does not exist yet judged by where it would be', () => {
    expect(bash('echo x > ariadne/node_modules/tools/src/new.ts')).toBeNull();
    expect(bash('echo x > nuero/src/not-yet/deeper/new.ts')).toBeNull();
    expect(typeof bash('echo x > nuero/node_modules/out/not-yet/new.ts')).toBe('string');
    expect(bash('echo x > nuero/src/*.ts')).toBeNull();
  });

  it('resolves a path to the real, long, lower-case form whatever the spelling', () => {
    const real = normal(J('nuero', 'src', 'a.ts'));
    for (const v of variants(J('nuero', 'src', 'a.ts'))) expect([v, realOf(v, places.folder)]).toEqual([v, real]);
    expect(realOf('nuero/node_modules/out/f', places.folder)).toBe(normal(join(root, 'outside', 'f')));
    expect(realOf('nuero/node_modules/out/../f', places.folder)).toBe(normal(join(root, 'f')));
    expect(realOf('nuero/../../x', places.folder)).toBe(normal(join(jobs, 'x')));
    expect(realOf('x', 'c:/definitely/not/here')).toBe('c:/definitely/not/here/x');
  });

  it('fails closed: a path it cannot resolve is outside', () => {
    expect(typeof bash('cat \u0000')).toBe('string');
    expect(realOf('\u0000', places.folder)).toBe('?');
  });

  it('is the multi-repo job only: a single-repo job judges words as it always did, links and all', () => {
    expect(whyAsk('Bash', { command: 'echo x > nuero/node_modules/out/f' }, J('nuero'))).toBeNull();
    expect(readOnlyWhy('cat nuero/node_modules/out/f', J(), [])).toBe(READ_ONLY_REASON);
  });
});

group('4. the reviewer', () => {
  const reviewPerms = (step: 'review' | 'recheck') => multiPerms(step);

  it("denies Read and Edit on the builder's job folder and on each of its repo worktrees, and blocks reads outside its own folder", () => {
    for (const step of ['review', 'recheck'] as const) {
      const p = reviewPerms(step);
      expect(p.blockReadsOutsideWorkingDirectories).toBe(true);
      for (const repo of ['nuero', 'ariadne', 'tools']) {
        for (const tool of ['Read', 'Edit']) {
          expect([step, repo, tool, denied(p.deny, tool, J(repo, 'src', 'a.ts'))]).toEqual([step, repo, tool, true]);
        }
      }
      for (const tool of ['Read', 'Edit']) expect(denied(p.deny, tool, J('.work-loop', 'brief.md'))).toBe(true);
      expect(p.deny).toEqual(expect.arrayContaining([`Read(${absoluteRulePath(J())}/**)`, `Edit(${absoluteRulePath(J())}/**)`]));
    }
  });

  it('can Read, Grep and Glob every review subfolder, and nothing denies them', () => {
    for (const step of ['review', 'recheck'] as const) {
      const p = reviewPerms(step);
      expect(p.allow).toEqual(expect.arrayContaining(['Read', 'Grep', 'Glob']));
      for (const repo of ['nuero', 'ariadne', 'tools']) {
        for (const tool of ['Read', 'Edit']) expect(denied(p.deny, tool, R(repo, 'src', 'a.ts'))).toBe(false);
        expect(denied(p.deny, 'Read', R(repo))).toBe(false);
      }
      // The review folder is beside the job folder, never inside it, so the builder's deny cannot cover it.
      expect(normal(R()).startsWith(`${normal(J())}/`)).toBe(false);
    }
  });

  it("runs every review subfolder's read-only commands with no card, and asks about the builder's folder", () => {
    for (const repo of ['nuero', 'ariadne', 'tools']) {
      for (const v of variants(R(repo, 'src', 'a.ts'))) expect([v, readOnly(`cat ${v}`, reviewPlaces)]).toEqual([v, READ_ONLY_REASON]);
      expect(readOnly(`git -C ${R(repo)} log`, reviewPlaces)).toBe(READ_ONLY_REASON);
      expect(readOnly(`cat ${repo}/src/a.ts`, reviewPlaces)).toBe(READ_ONLY_REASON);
      for (const v of variants(J(repo, 'src', 'a.ts'))) {
        expect([v, readOnly(`cat ${v}`, reviewPlaces)]).toEqual([v, null]);
        expect([v, typeof bash(`cat ${v}`, reviewPlaces)]).toEqual([v, 'string']);
      }
    }
    expect(typeof bash('cat ../job-1/nuero/src/a.ts', reviewPlaces)).toBe('string');
    // A link in a review copy that leads into the builder's folder does not open it.
    expect(readOnly('cat nuero/node_modules/builder/src/a.ts', reviewPlaces)).toBeNull();
    expect(typeof bash('cat nuero/node_modules/builder/src/a.ts', reviewPlaces)).toBe('string');
  });

  it("gives the reviewer the union of every repo's commands, each tied to its folder: no bare command rule, and `cd <review subfolder> && <its command>` only", () => {
    for (const step of ['review', 'recheck'] as const) {
      const p = reviewPerms(step);
      // A bare `Bash(npm test)` would run any repo's command in any folder (an allow rule cannot see a cd), so none is written.
      for (const commands of Object.values(COMMANDS_OF)) {
        for (const c of Object.values(commands)) expect(p.allow.filter((r) => r === `Bash(${c})` || r === `Bash(${c} *)`)).toEqual([]);
      }
      expect(p.allow).not.toContain('Bash');
    }
    for (const repo of ['nuero', 'ariadne', 'tools']) {
      const command = COMMANDS_OF[repo]?.test ?? '';
      expect(ownRepoCommand(`cd ${R(repo)} && ${command}`, reviewPlaces)).toBe(repo);
      expect(bash(`cd ${R(repo)} && ${command}`, reviewPlaces)).toBeNull();
      // The builder's folder, and another repo's command, are not.
      expect(ownRepoCommand(`cd ${J(repo)} && ${command}`, reviewPlaces)).toBeNull();
      expect(typeof bash(`cd ${J(repo)} && ${command}`, reviewPlaces)).toBe('string');
    }
    expect(ownRepoCommand(`cd ${R('nuero')} && dotnet test`, reviewPlaces)).toBeNull();
    expect(ownRepoCommand(`cd ${R('tools')} && npm test`, reviewPlaces)).toBeNull();
    expect(ownRepoCommand(`cd nuero/node_modules/builder && npm test`, reviewPlaces)).toBeNull();
  });
});

group('6. the trunk guard and the never-a-step list are built per repo', () => {
  const pushes = (deny: string[]): string[] => deny.filter((r) => r.startsWith('Bash(git push '));

  it("denies a push to a protected repo's trunk whichever repo it is, even when another repo's trunk is not protected", () => {
    for (const step of [...BUILDER_STEPS, 'review', 'recheck'] as const) {
      const deny = multiPerms(step).deny;
      for (const trunk of ['main', 'release']) {
        for (const c of trunkGuard([trunk])) expect([step, trunk, c, deny]).toEqual([step, trunk, c, expect.arrayContaining([c])]);
      }
      expect(deny).toContain('Bash(git push * main)');
      expect(deny).toContain('Bash(git push * release)');
    }
  });

  it('guards the second repo even when the primary is not protected, and not an unprotected repo\'s own trunk', () => {
    const repos: RepoPermission[] = [
      { name: 'nuero', worktree: J('nuero'), repoPath: MAIN('nuero'), protectedTrunks: null },
      { name: 'ariadne', worktree: J('ariadne'), repoPath: MAIN('ariadne'), protectedTrunks: ['develop'] },
      { name: 'tools', worktree: J('tools'), repoPath: MAIN('tools'), protectedTrunks: null },
    ];
    for (const step of [...BUILDER_STEPS, 'review'] as const) {
      const p = stepPermissions(step, { jobWorktree: J(), commands: {}, protectedTrunks: null, request: 'x', repos });
      expect(p.deny).toContain('Bash(git push * develop)');
      expect(p.deny).toContain('Bash(git push *:develop)');
      expect(p.deny).toContain('Bash(git push * +develop)');
      expect(pushes(p.deny).some((r) => r.includes('main'))).toBe(false);
    }
    const none = stepPermissions('build', { jobWorktree: J(), commands: {}, protectedTrunks: null, request: 'x', repos: repos.map((r) => ({ ...r, protectedTrunks: null })) });
    expect(pushes(none.deny)).toEqual([]);
  });

  it('is exactly the union of each protected repo\'s own guard, each repo\'s trunks and the job\'s own base', () => {
    const repos: RepoPermission[] = [
      { name: 'nuero', worktree: J('nuero'), repoPath: MAIN('nuero'), protectedTrunks: ['main', 'master'] },
      { name: 'ariadne', worktree: J('ariadne'), repoPath: MAIN('ariadne'), protectedTrunks: null },
      { name: 'tools', worktree: J('tools'), repoPath: MAIN('tools'), protectedTrunks: ['release'] },
    ];
    const p = stepPermissions('build', { jobWorktree: J(), commands: {}, protectedTrunks: null, request: 'x', repos });
    const expected = new Set([...trunkGuard(['main', 'master']), ...trunkGuard(['release'])]);
    for (const rule of expected) expect(p.deny).toContain(rule);
    expect(pushes(p.deny).sort()).toEqual([...expected].filter((r) => r.startsWith('Bash(git push ')).sort());
  });

  it('denies `gh pr merge` to every step in every repo, protected or not', () => {
    const unprotected = repoPerms().map((r) => ({ ...r, protectedTrunks: null }));
    for (const step of [...BUILDER_STEPS, 'review', 'recheck'] as const) {
      for (const repos of [repoPerms(), unprotected]) {
        const deny = stepPermissions(step, { jobWorktree: J(), commands: {}, protectedTrunks: null, request: 'x', repos }).deny;
        expect(deny).toEqual(expect.arrayContaining(['Bash(gh pr merge *)', 'Bash(gh pr merge)']));
      }
    }
  });
});

group('5. nothing here removes anything', () => {
  it('keeps the deletes and resets on the ask list in a multi-repo job, and adds no removal of its own', () => {
    for (const step of BUILDER_STEPS) {
      const p = multiPerms(step);
      expect(p.ask).toEqual(expect.arrayContaining(['Bash(rm *)', 'Bash(git clean *)', 'Bash(git reset --hard *)', 'Bash(git branch -D *)', 'Bash(git push *)']));
    }
    for (const file of ['jobplaces.ts', 'asking.ts', 'permissions.ts', 'readonly.ts']) {
      const source = readFileSync(join(__dirname, '..', '..', 'src', 'runner', file), 'utf8');
      expect([file, /rmSync|rmdirSync|unlinkSync|git clean|rm -rf|worktree remove|branch -D/.test(source.replace(/\/\/.*$/gm, '').replace(/'[^'\n]*'/g, "''"))]).toEqual([file, false]);
    }
  });
});

group('7. settings: writeSettings takes the job\'s workspaces; the job folder is the working folder', () => {
  type Internals = {
    writeSettings(job: unknown, step: ClaudeStep, rows: Workspace[], commands: RepoCommands, protectedTrunks: string[] | null, readRepos?: string[]): string;
    decide(jobId: string, approval: { id: string; tool: string; summary: string }, input: Record<string, unknown>): Promise<unknown>;
    live: Map<string, unknown>;
  };
  let store: Store;
  let runner: Internals;

  const setup = (config: Record<string, object>): Internals => {
    store = new Store(join(root, 'jobs.sqlite'));
    const data = join(root, 'data');
    mkdirSync(data, { recursive: true });
    writeFileSync(join(data, 'repos.json'), JSON.stringify(config));
    return new Runner({
      store,
      dataDir: data,
      claude: { file: process.execPath, args: [] },
      hookScript: join(root, 'hook.mjs'),
      safeRemove: join(root, 'safe-remove.cjs'),
      approvalTimeoutMs: 60_000,
    }) as unknown as Internals;
  };
  afterEach(() => store?.close());

  const multiJob = () => {
    const single = createJob({ id: 'job-1', request: 'two repos', kind: 'build', repoPath: MAIN('nuero'), baseBranch: 'main' }, '2026-12-22T10:00:00.000Z');
    return {
      ...single,
      step: 'build' as const,
      extras: [
        { name: 'ariadne', repoPath: MAIN('ariadne'), baseBranch: 'main', prRemote: 'origin', after: null },
        { name: 'tools', repoPath: MAIN('tools'), baseBranch: 'main', prRemote: 'origin', after: 'ariadne' },
      ],
    };
  };

  const config = (): Record<string, object> => ({
    [MAIN('nuero')]: { name: 'nuero', trunk: 'main', commands: COMMANDS_OF['nuero'] },
    [MAIN('ariadne')]: { name: 'ariadne', trunk: 'develop', protectTrunk: false, commands: COMMANDS_OF['ariadne'] },
    [MAIN('tools')]: { name: 'tools', trunk: 'release', commands: COMMANDS_OF['tools'] },
  });

  it("writes the multi-repo permissions from the stored rows: each repo's main checkout, trunk and protection", () => {
    runner = setup(config());
    for (const r of rows) store.saveWorkspace(r);
    const job = multiJob();
    for (const step of [...BUILDER_STEPS, 'review', 'recheck'] as const) {
      const file = runner.writeSettings(job, step, store.getWorkspaces('job-1'), COMMANDS_OF['nuero'] ?? {}, ['main'], []);
      const written = JSON.parse(readFileSync(file, 'utf8')) as { permissions: { deny: string[]; allow: string[] } };
      const wanted = stepPermissions(step, { jobWorktree: J(), commands: COMMANDS_OF['nuero'] ?? {}, protectedTrunks: ['main'], request: job.request, readRepos: [], repos: [
        { name: 'nuero', worktree: J('nuero'), repoPath: MAIN('nuero'), protectedTrunks: ['main'] },
        { name: 'ariadne', worktree: J('ariadne'), repoPath: MAIN('ariadne'), protectedTrunks: null },
        { name: 'tools', worktree: J('tools'), repoPath: MAIN('tools'), protectedTrunks: ['release', 'main'] },
      ] });
      expect([step, written.permissions]).toEqual([step, JSON.parse(JSON.stringify(wanted))]);
      expect(written.permissions.deny).toContain('Bash(git push * release)');
      expect(written.permissions.deny).not.toContain('Bash(git push * develop)');
    }
  });

  it('gives a single-repo job the settings it always had: the same permissions as the old call, nothing about repos', () => {
    runner = setup({ [MAIN('nuero')]: { name: 'nuero' } });
    const single = createJob({ id: 'job-9', request: 'one repo', kind: 'build', repoPath: MAIN('nuero'), baseBranch: 'main' }, '2026-12-22T10:00:00.000Z');
    const row: Workspace = { jobId: 'job-9', worktree: join(jobs, 'job-9'), branch: 'work-loop/job-9', baseBranch: 'main', baseCommit: 'a1' };
    store.saveWorkspace(row);
    for (const step of STEPS) {
      const file = runner.writeSettings(single, step, store.getWorkspaces('job-9'), { test: 'npm test' }, ['main'], [MAIN('nuero')]);
      const written = JSON.parse(readFileSync(file, 'utf8')) as { permissions: unknown };
      const old = stepPermissions(step, { jobWorktree: row.worktree, commands: { test: 'npm test' }, protectedTrunks: ['main'], request: single.request, readRepos: [MAIN('nuero')] });
      expect(createHash('sha256').update(JSON.stringify(written.permissions)).digest('hex')).toBe(createHash('sha256').update(JSON.stringify(old)).digest('hex'));
    }
  });

  it("decides a multi-repo step's prompts from the STORED rows: cd to an own subfolder and its command runs with no card; anything else does not", async () => {
    runner = setup(config());
    for (const r of rows) store.saveWorkspace(r);
    store.saveJob({ ...multiJob() });
    runner.live.set('job-1', { folder: J(), review: false, repoCommands: COMMANDS_OF, commands: COMMANDS_OF['nuero'], recent: [] });
    const card = (command: string) => ({ id: `a-${command}`, tool: 'Bash', summary: `Bash: ${command}` });
    const allowed = ['cd nuero && npm test', 'cd ariadne && npm run typecheck', `cd ${J('tools')} && dotnet test`];
    for (const c of allowed) expect([c, await runner.decide('job-1', card(c), { command: c })]).toEqual([c, { behavior: 'allow' }]);
    expect(store.approvalsFor('job-1').map((a) => a.answer)).toEqual(allowed.map(() => 'ran without asking, because one of the job\'s repo commands, run in its own folder'));
    for (const c of ['cd nuero && dotnet test', 'cd ../job-2/nuero && npm test', 'cd nuero/node_modules/out && npm test', `cd ${MAIN('nuero')} && npm test`, 'npm test']) {
      const said = (await runner.decide('job-1', card(c), { command: c })) as { reason?: string; behavior?: string };
      expect([c, said.behavior]).toEqual([c, undefined]);
      expect(typeof said.reason).toBe('string');
    }
  });

  it("reads the places from the store at each decision, never from the prompt: a repo the job does not hold is not its own", async () => {
    runner = setup(config());
    store.saveWorkspace(rows[0] as Workspace);
    store.saveWorkspace(rows[1] as Workspace);
    store.saveJob({ ...multiJob() });
    runner.live.set('job-1', { folder: J(), review: false, repoCommands: COMMANDS_OF, commands: COMMANDS_OF['nuero'], recent: [] });
    const c = 'cd tools && dotnet test';
    const said = (await runner.decide('job-1', { id: 'a', tool: 'Bash', summary: c }, { command: c })) as { behavior?: string };
    expect(said.behavior).toBeUndefined();
    store.saveWorkspace(rows[2] as Workspace);
    expect(await runner.decide('job-1', { id: 'b', tool: 'Bash', summary: c }, { command: c })).toEqual({ behavior: 'allow' });
  });
});

group('Windows case and drive letters: every path is judged the same as its plain form', () => {
  const judged = (path: string): { whyAsk: boolean; readOnly: boolean; resolved: string } => ({
    whyAsk: bash(`echo x > ${path}`) === null,
    readOnly: readOnly(`cat ${path}`) === READ_ONLY_REASON,
    resolved: realOf(path, places.folder),
  });

  it('judges each inside, outside, link and review path in every spelling as the plain one', () => {
    const paths = [
      J('nuero', 'src', 'a.ts'),
      J('tools', 'src', 'new.ts'),
      J('.work-loop', 'x.md'),
      MAIN('nuero', 'src', 'a.ts'),
      join(jobs, 'job-2', 'nuero', 'src', 'a.ts'),
      join(jobs, 'x.txt'),
      J('nuero', 'node_modules', 'out', 'f'),
      J('nuero', 'node_modules', 'main', 'src', 'a.ts'),
      J('ariadne', 'node_modules', 'tools', 'src', 'a.ts'),
      join(root, 'outside', 'f'),
      R('nuero', 'src', 'a.ts'),
    ];
    for (const path of paths) {
      const plain = judged(path);
      for (const v of variants(path)) expect([path, v, judged(v)]).toEqual([path, v, plain]);
    }
  });

  it('judges cd and git -C targets in every spelling as the plain one', () => {
    const targets = [J('nuero'), J('ariadne', 'node_modules', 'tools'), MAIN('nuero'), join(jobs, 'job-2', 'nuero'), jobs, J('nuero', 'node_modules', 'out')];
    for (const t of targets) {
      const plain = [bash(`cd ${t}`) === null, bash(`git -C ${t} commit -am x`) === null, ownRepoCommand(`cd ${t} && npm test`, places)];
      for (const v of variants(t)) {
        expect([t, v, [bash(`cd ${v}`) === null, bash(`git -C ${v} commit -am x`) === null, ownRepoCommand(`cd ${v} && npm test`, places)]]).toEqual([t, v, plain]);
      }
    }
  });
});

describe('a single-repo job behaves and reads exactly as before', () => {
  const pins = JSON.parse(readFileSync(join(__dirname, 'fixtures', 'single-repo-permissions.json'), 'utf8')) as Record<string, unknown>;
  const now = singleRepoPins() as Record<string, Record<string, unknown>>;

  it('writes the same permissions, byte for byte, for every step and input (fixture made from the code before MR3)', () => {
    const before = pins['permissions'] as Record<string, unknown>;
    expect(Object.keys(now['permissions'] ?? {})).toEqual(Object.keys(before));
    expect(now['permissions']).toEqual(before);
  });

  it('keeps two whole permission files readable in the fixture, and they are what is written now', () => {
    const permissionsFor = (step: ClaudeStep) => stepPermissions(step, { jobWorktree: FOLDER, commands: COMMAND_SETS[1] ?? {}, protectedTrunks: ['main'], request: 'Fix ND-1, see https://example.com/a', readRepos: KNOWN });
    expect((pins['samples'] as Record<string, unknown>)['build']).toEqual(permissionsFor('build'));
    expect((pins['samples'] as Record<string, unknown>)['review']).toEqual(permissionsFor('review'));
  });

  it('answers whyAsk, readOnlyWhy and isRepoCommandWithEnv as before, over the whole corpus', () => {
    expect(COMMANDS.length).toBeGreaterThan(40);
    expect(now['ask']).toEqual(pins['ask']);
    expect(now['readOnly']).toEqual(pins['readOnly']);
    expect(now['withEnv']).toEqual(pins['withEnv']);
  });

  it('is not given places by a plain call: no fourth argument, no change', () => {
    expect(whyAsk('Bash', { command: 'cd .. && ls' }, FOLDER)).toBe(whyAsk('Bash', { command: 'cd .. && ls' }, FOLDER, null));
    expect(readOnlyWhy('cat README.md', FOLDER, KNOWN)).toBe(readOnlyWhy('cat README.md', FOLDER, KNOWN, null));
    expect(placesOf([{ jobId: 'j', worktree: FOLDER, branch: 'b', baseBranch: 'main', baseCommit: 'a' }], false, () => ({}))).toBeNull();
  });
});

describe('review: a path the shell fills in is outside', () => {
  const asked = [
    'cd $PWD/..',
    'cd "$PWD/.."',
    'cd nuero && cd $TEMP',
    'cd nuero && cd $OLDPWD',
    'cd $PWD/.. && echo x > job-2/f',
    'echo x > $PWD/../job-2/f',
    'cp x $TEMP',
    'cd *',
    'git -C $PWD/.. status',
  ];
  for (const command of asked) {
    it(`asks for: ${command}`, () => {
      expect(bash(command)).not.toBeNull();
    });
  }

  it('still lets an ordinary command with a revision or a format through', () => {
    expect(bash('git log --format=%H HEAD~1')).toBeNull();
  });
});
