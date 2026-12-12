// "New repo…" for brand-new work. The app makes the repo locally, under the work root where clones go, with one starter
// commit on main; the job then waits on a card before anything is made on GitHub or Azure DevOps. On Yes, publishRepo
// makes the remote, pushes main and adds the repo to repos.json. Every program runs through Exec, so the remote calls
// and the push are faked in tests. Nothing here ever deletes: a repo left half made stays for Nick to look at.

import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { GITHUB_OWNERS, type NewRepoSpec, type RepoKind, type Starter } from '../core/job.js';
import { type Exec, run } from './exec.js';
import { az } from './pr.js';
import { type RepoConfig, addRepoEntry, guardrailsFor, hasRepoEntry, isPlainRepoName, workRoot } from './repos.js';

/**
 * An Azure DevOps project as typed: `<organisation>/<project>`. az runs through cmd.exe on Windows, so nothing cmd
 * treats specially (`&`, `|`, `<`, `>`, `^`, `%`, `!`, quotes) may be in either part.
 */
const ADO_OWNER = /^([A-Za-z0-9][A-Za-z0-9-]*)\/([A-Za-z0-9][A-Za-z0-9 ._-]*)$/;

/** The versions this app's own package.json uses: a new Node/TypeScript repo starts on the same. */
const NODE_DEV_DEPENDENCIES = { '@types/node': '^26.6.12', typescript: '^7.0.2', vitest: '^5.1.2' };

/** A new Node/TypeScript repo's repos.json commands. No lockfile yet, so its setup is `npm install`, not `npm ci`. */
const NODE_CONFIG: Pick<RepoConfig, 'setup' | 'commands'> = {
  setup: 'npm install',
  commands: { test: 'npm test', typecheck: 'npm run typecheck' },
};

/** The new repo as the window sent it, checked. Throws with what is wrong. */
export function newRepoSpec(input: unknown): NewRepoSpec {
  const o = (typeof input === 'object' && input !== null ? input : {}) as Record<string, unknown>;
  const str = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');
  const name = str(o['name']);
  checkName(name);
  const host = o['host'];
  if (host !== 'github' && host !== 'azure-devops') throw new Error('Say where the repo lives: GitHub or Azure DevOps.');
  const owner = str(o['owner']);
  if (host === 'github' && !(GITHUB_OWNERS as readonly string[]).includes(owner)) {
    throw new Error(`On GitHub, the repo lives under ${GITHUB_OWNERS.join(' or ')}.`);
  }
  if (host === 'azure-devops' && !ADO_OWNER.test(owner)) {
    throw new Error('Give the Azure DevOps project as organisation/project: letters, digits, spaces, ".", "_" and "-".');
  }
  const repoKind = o['repoKind'];
  if (repoKind !== 'business' && repoKind !== 'personal') throw new Error('Say whether it is a business repo or a personal one.');
  const starter = o['starter'];
  if (starter !== 'empty' && starter !== 'node') throw new Error('Pick a starting point: empty, or Node/TypeScript.');
  return { name, host, owner, repoKind: repoKind as RepoKind, starter: starter as Starter };
}

function checkName(name: string): void {
  if (name === '') throw new Error('Give the new repo a name.');
  if (!isPlainRepoName(name)) {
    throw new Error(`"${name}" isn't a plain folder name: use letters, digits, ".", "_" and "-", not starting with a dot.`);
  }
}

/** Where a new repo goes: `<data>/work/repos/<name>`, as clones do. Refused if the folder or its entry is already there. */
export function newRepoTarget(dataDir: string, name: string): string {
  checkName(name);
  const path = join(workRoot(dataDir), 'repos', name).replace(/\\/g, '/');
  if (existsSync(path)) throw new Error(`${path} is already there: pick another name, or add it as a repo already cloned.`);
  if (hasRepoEntry(dataDir, path)) throw new Error(`${path} is already in repos.json.`);
  return path;
}

/** The starter commit's files, by path in the repo. AGENTS.md gives the box's request as the repo's purpose. */
export function starterFiles(spec: NewRepoSpec, request: string): Record<string, string> {
  const purpose = request.trim();
  const node = spec.starter === 'node';
  const files: Record<string, string> = {
    'README.md': `# ${spec.name}\n\n${purpose.split(/\r?\n/)[0] ?? ''}\n`,
    '.gitignore': [...(node ? ['node_modules/', 'dist/', 'coverage/'] : []), '.env', '.env.*', '*.log', '.DS_Store', 'Thumbs.db', ''].join('\n'),
    'AGENTS.md': [
      `# ${spec.name}`,
      '',
      '## Purpose',
      '',
      purpose,
      '',
      '## Working here',
      '',
      '- The trunk is `main`. Work on a branch; changes reach `main` through a PR.',
      ...(node ? ['- `npm test` runs the tests (Vitest); `npm run typecheck` checks the types; `npm run build` compiles to `dist/`.'] : []),
      '',
    ].join('\n'),
  };
  if (!node) return files;
  files['package.json'] = `${JSON.stringify(
    {
      name: spec.name.toLowerCase().replace(/^[._]+/, ''),
      version: '0.1.0',
      private: true,
      type: 'module',
      scripts: { build: 'tsc', test: 'vitest run --passWithNoTests', typecheck: 'tsc --noEmit' },
      devDependencies: NODE_DEV_DEPENDENCIES,
    },
    null,
    2,
  )}\n`;
  files['tsconfig.json'] = `${JSON.stringify(
    {
      compilerOptions: {
        target: 'ES2023',
        module: 'NodeNext',
        moduleResolution: 'NodeNext',
        strict: true,
        noUncheckedIndexedAccess: true,
        esModuleInterop: true,
        skipLibCheck: true,
        types: ['node'],
        rootDir: 'src',
        outDir: 'dist',
      },
      include: ['src'],
    },
    null,
    2,
  )}\n`;
  files['src/index.ts'] = `// ${spec.name}: see AGENTS.md for what this repo is for.\nexport {};\n`;
  return files;
}

/**
 * Makes the new repo locally: `git init` on main, the starter files, one commit under Nick's own git identity. Nothing
 * is installed (installs are network) and nothing remote is touched. Returns its path. If a step fails, the folder is
 * left as it is, and the error says where.
 */
export async function createLocalRepo(exec: Exec, dataDir: string, spec: NewRepoSpec, request: string): Promise<string> {
  if (!request.trim()) throw new Error('Type what the new repo is for: it goes in its AGENTS.md.');
  const path = newRepoTarget(dataDir, spec.name);
  mkdirSync(path, { recursive: true });
  try {
    await run(exec, 'git', ['init', '-q', '-b', 'main'], path);
    for (const [file, text] of Object.entries(starterFiles(spec, request))) {
      mkdirSync(dirname(join(path, file)), { recursive: true });
      writeFileSync(join(path, file), text);
    }
    await run(exec, 'git', ['add', '-A'], path);
    await run(exec, 'git', ['commit', '-q', '-m', 'Starter: README, .gitignore and AGENTS.md'], path);
  } catch (err) {
    throw new Error(`couldn't finish the new repo at ${path}, which is left as it is: ${err instanceof Error ? err.message : String(err)}`);
  }
  return path;
}

/**
 * On Yes: makes the remote, pushes main, and adds the repo to repos.json with `trunk: "main"` and the guardrails for
 * its kind. Each part already done is skipped (an origin already set, an entry already there), so Yes can be answered
 * again after a failure. git and gh use Nick's own credentials; the app holds none.
 */
export async function publishRepo(exec: Exec, dataDir: string, spec: NewRepoSpec, path: string): Promise<{ name: string; path: string }> {
  const origin = await exec('git', ['remote', 'get-url', 'origin'], { cwd: path });
  if (origin.code !== 0) {
    if (spec.host === 'github') {
      // Creates the private repo from the local one and adds it as origin. No --push: the push is the app's, below.
      await run(exec, 'gh', ['repo', 'create', `${spec.owner}/${spec.name}`, '--private', '--source', path, '--remote', 'origin'], path);
    } else {
      const m = ADO_OWNER.exec(spec.owner);
      if (!m?.[1] || !m[2]) throw new Error(`"${spec.owner}" isn't an Azure DevOps organisation/project`);
      const out = await az(exec, path, [
        'repos', 'create', '--name', spec.name, '--org', `https://dev.azure.com/${m[1]}`, '--project', m[2], '--detect', 'false', '--output', 'json',
      ]);
      const remoteUrl = (JSON.parse(out) as { remoteUrl?: string }).remoteUrl;
      if (!remoteUrl) throw new Error(`az repos create gave no remote URL: ${out.slice(0, 200)}`);
      await run(exec, 'git', ['remote', 'add', 'origin', remoteUrl], path);
    }
  }
  await run(exec, 'git', ['push', '-u', 'origin', 'main'], path);
  if (!hasRepoEntry(dataDir, path)) {
    addRepoEntry(dataDir, path, {
      name: spec.name,
      trunk: 'main',
      ...guardrailsFor(spec.repoKind),
      ...(spec.starter === 'node' ? NODE_CONFIG : {}),
    });
  }
  return { name: spec.name, path };
}
