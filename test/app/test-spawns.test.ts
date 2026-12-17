// Tests start every process through test/helpers/proc.mjs, which always sets windowsHide: true. ARIADNE's steps run
// with no console, and on Windows a console program started from a process with no console and without windowsHide
// opens a visible window of its own: a bare spawn in a test flashed one while the build ran the suite.

import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const TEST_DIR = join(dirname(fileURLToPath(import.meta.url)), '..');
const HELPER = 'test/helpers/proc.mjs';

// The module's name is built from parts so that this file holds no import of it (and so passes its own check).
const MODULE = `(?:node:)?${['child', 'process'].join('_')}`;
const QUOTED = `['"]${MODULE}['"]`;
const DIRECT = [
  // import x from '…', import { a } from '…', export { a } from '…': not `import type` or `export type`.
  new RegExp(`\\b(?:import|export)(?!\\s+type\\b)\\s+[^;'"]*?\\bfrom\\s*${QUOTED}`),
  // import '…'
  new RegExp(`\\bimport\\s+${QUOTED}`),
  // import('…') and require('…')
  new RegExp(`\\b(?:import|require)\\s*\\(\\s*${QUOTED}`),
];

/** True when the source imports, requires or dynamically imports the process module, other than as `import type`. */
export function startsProcessesDirectly(text: string): boolean {
  // Block comments and whole-line comments are not imports; a mention in a string or regex never matches the patterns.
  const code = text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^[ \t]*\/\/.*$/gm, '');
  return DIRECT.some((pattern) => pattern.test(code));
}

/** The message for a file that does. */
export function useHelperMessage(file: string): string {
  return `${file} imports the process module directly: use ${HELPER} (it always sets windowsHide: true) instead`;
}

function filesUnder(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const path = join(dir, e.name);
    return e.isDirectory() ? (e.name === 'node_modules' ? [] : filesUnder(path)) : [path];
  });
}

const name = (file: string): string => `test/${relative(TEST_DIR, file).split(sep).join('/')}`;

describe('tests start processes through the helper (checks 2 and 3)', () => {
  const files = filesUnder(TEST_DIR).filter((f) => /\.(ts|tsx|mjs|cjs)$/.test(f));

  it('reads the tests, the stand-in scripts and the helper', () => {
    const names = files.map(name);
    expect(names).toContain('test/runner/fake-claude.mjs');
    expect(names).toContain('test/runner/fake-safe-remove.mjs');
    expect(names).toContain('test/engine/test-host.cjs');
    expect(names).toContain(HELPER);
    expect(files.length).toBeGreaterThan(80);
  });

  it('no file under test/ but the helper imports node:child_process directly', () => {
    const found = files.filter((f) => name(f) !== HELPER && startsProcessesDirectly(readFileSync(f, 'utf8'))).map((f) => useHelperMessage(name(f)));
    expect(found).toEqual([]);
  });

  it('the helper itself does import it', () => {
    expect(startsProcessesDirectly(readFileSync(join(TEST_DIR, 'helpers', 'proc.mjs'), 'utf8'))).toBe(true);
  });

  describe('the check itself', () => {
    const mod = ['node', ['child', 'process'].join('_')].join(':');

    it('catches every way of importing the real functions', () => {
      const bad = [
        `import { spawn } from '${mod}';`,
        `import { execFileSync, spawnSync } from "${mod}"`,
        `import {\n  execFile,\n  spawn,\n} from '${mod}';`,
        `import cp from '${mod.slice(5)}';`,
        `import * as cp from '${mod}';`,
        `import { type SpawnOptions, spawn } from '${mod}';`,
        `export { spawn } from '${mod}';`,
        `import '${mod}';`,
        `const { spawn } = require('${mod}');`,
        `const { execFileSync } = await import('${mod}');`,
        `const { execFileSync } = await import("${mod.slice(5)}");`,
      ];
      for (const text of bad) expect(startsProcessesDirectly(text), text).toBe(true);
    });

    it('lets through a type-only import, a mention in a string or a regex, and the helper', () => {
      const fine = [
        `import type { ChildProcess, SpawnOptions } from '${mod}';`,
        `import type {\n  ChildProcess,\n} from '${mod}';`,
        `expect(text).not.toMatch(/node:fs|${mod}/);`,
        `expect(text, file).not.toMatch(/\\bgit\\b|${mod.slice(5)}|execFile|spawn/i);`,
        `// tests never import '${mod}' themselves`,
        `import { spawn } from '../helpers/proc.mjs';`,
        `const { execFileSync } = await import('../helpers/proc.mjs');`,
      ];
      for (const text of fine) expect(startsProcessesDirectly(text), text).toBe(false);
    });

    it('names the file and says to use the helper', () => {
      const message = useHelperMessage('test/runner/example.test.ts');
      expect(message).toContain('test/runner/example.test.ts');
      expect(message).toContain(`use ${HELPER}`);
    });
  });
});
