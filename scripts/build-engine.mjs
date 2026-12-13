// Builds the two packages NEURO depends on, with no registry and no token (docs/engine.md), into release/ (or --out):
//
//   ariadne-engine/   the engine (src/engine/index.ts) bundled as dist/engine.mjs (ESM) and dist/engine.cjs (CommonJS,
//                     for NEURO's backend), its type declarations, and the files it runs beside its code: method/,
//                     hook/permission-request.mjs and scripts/safe-remove/. No dependencies at all: the bundles import
//                     only node: built-ins, which this script checks.
//   ariadne-screens/  the board's screens (src/app/screens.ts) as dist/screens.mjs, its declarations and styles.css;
//                     react and react-dom are the host's (peer dependencies, >=18), imported, never bundled.
//
//   npm run engine:build [-- --out <dir>]

import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const outArg = process.argv.indexOf('--out');
const out = resolve(outArg === -1 ? join(root, 'release') : (process.argv[outArg + 1] ?? 'release'));
const app = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
const version = app.version;

/** NEURO runs Node 22 (22.13 is the first with node:sqlite unflagged); the app keeps Node 24. */
const NODE_RANGE = '>=22.13';
const SCREEN_IMPORTS = ['react', 'react-dom', 'react/jsx-runtime'];

const engineDir = join(out, 'ariadne-engine');
const screensDir = join(out, 'ariadne-screens');
for (const dir of [engineDir, screensDir]) rmSync(dir, { recursive: true, force: true });
mkdirSync(join(engineDir, 'dist'), { recursive: true });
mkdirSync(join(screensDir, 'dist'), { recursive: true });

const common = { bundle: true, logLevel: 'warning', metafile: true, legalComments: 'none', absWorkingDir: root };

// The engine. The CommonJS bundle has no import.meta: the module's own URL stands in for it, so the engine still finds
// its method, hook and safe-remove beside itself (src/engine/assets.ts).
const engineEsm = await build({
  ...common,
  entryPoints: ['src/engine/index.ts'],
  outfile: join(engineDir, 'dist', 'engine.mjs'),
  platform: 'node',
  format: 'esm',
  target: 'node22',
});
const engineCjs = await build({
  ...common,
  entryPoints: ['src/engine/index.ts'],
  outfile: join(engineDir, 'dist', 'engine.cjs'),
  platform: 'node',
  format: 'cjs',
  target: 'node22',
  banner: { js: "const __ariadneModuleUrl = require('node:url').pathToFileURL(__filename).href;" },
  define: { 'import.meta.url': '__ariadneModuleUrl' },
});
for (const result of [engineEsm, engineCjs]) {
  const wrong = importsOf(result).filter((path) => !path.startsWith('node:'));
  if (wrong.length > 0) throw new Error(`the engine bundle imports more than node: built-ins: ${wrong.join(', ')}`);
}

// The screens: one ESM module for a browser bundler (NEURO's frontend), React left to the host.
const screens = await build({
  ...common,
  entryPoints: ['src/app/screens.ts'],
  outfile: join(screensDir, 'dist', 'screens.mjs'),
  platform: 'browser',
  format: 'esm',
  target: 'es2022',
  jsx: 'automatic',
  external: SCREEN_IMPORTS,
});
const screenImports = importsOf(screens).filter((path) => !SCREEN_IMPORTS.includes(path));
if (screenImports.length > 0) throw new Error(`the screens import more than react: ${screenImports.join(', ')}`);

// Type declarations, one tree per package, from the same sources.
declarations('src/engine/index.ts', join(engineDir, 'types'));
declarations('src/app/screens.ts', join(screensDir, 'types'));

// What the engine runs beside its code, at the places src/engine/assets.ts looks.
cpSync(join(root, 'method'), join(engineDir, 'method'), { recursive: true });
cpSync(join(root, 'hook', 'permission-request.mjs'), join(engineDir, 'hook', 'permission-request.mjs'));
for (const file of ['safe-remove.cjs', 'link-safe.cjs']) {
  cpSync(join(root, 'scripts', 'safe-remove', file), join(engineDir, 'scripts', 'safe-remove', file));
}
cpSync(join(root, 'src', 'app', 'renderer', 'styles.css'), join(screensDir, 'styles.css'));

writeJson(join(engineDir, 'package.json'), {
  name: 'ariadne-engine',
  version,
  description: "ARIADNE's engine as a library: jobs, the state machine, the scheduler, worktrees, claude -p steps, handovers and projects. Ports: docs/engine.md.",
  private: true,
  type: 'module',
  main: './dist/engine.cjs',
  module: './dist/engine.mjs',
  types: './types/engine/index.d.ts',
  exports: {
    '.': { types: './types/engine/index.d.ts', import: './dist/engine.mjs', require: './dist/engine.cjs' },
    './package.json': './package.json',
  },
  engines: { node: NODE_RANGE },
});
writeJson(join(screensDir, 'package.json'), {
  name: 'ariadne-screens',
  version,
  description: "ARIADNE's board screens (job card, Waiting on you, job screen) for a host's React page. Ports: docs/engine.md.",
  private: true,
  type: 'module',
  module: './dist/screens.mjs',
  types: './types/app/screens.d.ts',
  exports: {
    '.': { types: './types/app/screens.d.ts', import: './dist/screens.mjs', default: './dist/screens.mjs' },
    './styles.css': './styles.css',
    './package.json': './package.json',
  },
  sideEffects: ['*.css'],
  peerDependencies: { react: '>=18', 'react-dom': '>=18' },
});
console.log(`built ariadne-engine and ariadne-screens ${version} in ${out}`);

/** Every import a bundle kept outside itself. */
function importsOf(result) {
  return [...new Set(Object.values(result.metafile.outputs).flatMap((o) => o.imports.filter((i) => i.external).map((i) => i.path)))];
}

function writeJson(file, value) {
  writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
}

/** `.d.ts` files for one entry and everything it reaches, under `outDir` by their place in src/. */
function declarations(entry, outDir) {
  const tsc = join(dirname(createRequire(import.meta.url).resolve('typescript/package.json')), 'bin', 'tsc');
  // The repo's own compiler settings, flags given here because tsconfig.json can't be read with an entry named.
  const flags = [
    '--ignoreConfig',
    '--declaration',
    '--emitDeclarationOnly',
    '--outDir',
    outDir,
    '--rootDir',
    'src',
    '--module',
    'nodenext',
    '--moduleResolution',
    'nodenext',
    '--target',
    'es2022',
    '--strict',
    '--skipLibCheck',
    '--exactOptionalPropertyTypes',
    '--noUncheckedIndexedAccess',
    '--types',
    'node',
    '--jsx',
    'react-jsx',
    '--lib',
    'es2023,dom,dom.iterable',
  ];
  execFileSync(process.execPath, [tsc, entry, ...flags], { cwd: root, stdio: 'inherit' });
}
