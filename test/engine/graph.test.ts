// The engine's import graph, from its entry: no Electron, no React and no app code anywhere in it, type imports
// included, so it builds and runs where neither is installed (NEURO on pi-dev).

import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const SRC = resolve('src');

/** Every module specifier a TypeScript file names: static imports and re-exports (type ones too), and dynamic imports. */
function specifiersIn(text: string): string[] {
  const found = new Set<string>();
  const patterns = [/\b(?:import|export)\s+(?:type\s+)?[^'";]*?\bfrom\s*['"]([^'"]+)['"]/gs, /\bimport\s*['"]([^'"]+)['"]/g, /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g];
  for (const pattern of patterns) for (const m of text.matchAll(pattern)) found.add(m[1] as string);
  return [...found];
}

/** The source file a relative specifier names: `./x.js` is `x.ts` or `x.tsx`. */
function fileOf(from: string, spec: string): string {
  const base = resolve(dirname(from), spec);
  for (const file of [base.replace(/\.js$/, '.ts'), base.replace(/\.js$/, '.tsx'), base]) if (existsSync(file)) return file;
  throw new Error(`${relative(SRC, from)} imports ${spec}, which isn't there`);
}

/** Every file reachable from `entry`, and every package (non-relative) import among them, with who imports it. */
function graphOf(entry: string): { files: string[]; packages: { spec: string; from: string }[] } {
  const files = new Set<string>();
  const packages: { spec: string; from: string }[] = [];
  const todo = [entry];
  while (todo.length > 0) {
    const file = todo.pop() as string;
    if (files.has(file)) continue;
    files.add(file);
    for (const spec of specifiersIn(readFileSync(file, 'utf8'))) {
      if (spec.startsWith('.')) todo.push(fileOf(file, spec));
      else packages.push({ spec, from: relative(SRC, file) });
    }
  }
  return { files: [...files].map((f) => relative(SRC, f).replace(/\\/g, '/')).sort(), packages };
}

describe("the engine's import graph", () => {
  const graph = graphOf(join(SRC, 'engine', 'index.ts'));

  it('reaches the whole engine: the job model, the machine, the scheduler, worktrees, the claude steps, handovers, projects', () => {
    for (const file of [
      'core/job.ts',
      'core/machine.ts',
      'core/scheduler.ts',
      'runner/runner.ts',
      'runner/worktree.ts',
      'runner/claude.ts',
      'runner/handover.ts',
      'runner/projects.ts',
      'runner/ports.ts',
      'store/store.ts',
    ]) {
      expect(graph.files, file).toContain(file);
    }
  });

  it('holds no file under src/app/', () => {
    expect(graph.files.filter((f) => f.startsWith('app/'))).toEqual([]);
  });

  it('imports no electron and no react, and nothing but node: built-ins', () => {
    expect(graph.packages.filter((p) => /^(electron|react|react-dom)(\/|$)/.test(p.spec))).toEqual([]);
    expect(graph.packages.filter((p) => !p.spec.startsWith('node:'))).toEqual([]);
  });

  it("builds and tests with no Electron: the build script and the engine's tests reach neither electron nor app code", () => {
    for (const file of ['scripts/build-engine.mjs', 'test/engine/ports.test.ts', 'test/engine/release.test.ts', 'test/engine/test-host.cjs']) {
      const specs = specifiersIn(readFileSync(file, 'utf8'));
      expect(specs.filter((s) => /^electron(\/|$)/.test(s) || s.includes('/app/')), file).toEqual([]);
      for (const spec of specs.filter((s) => s.startsWith('.') && s.includes('/src/'))) {
        const reached = graphOf(fileOf(resolve(file), spec));
        expect(reached.files.filter((f) => f.startsWith('app/')), `${file} -> ${spec}`).toEqual([]);
        expect(reached.packages.filter((p) => !p.spec.startsWith('node:')), `${file} -> ${spec}`).toEqual([]);
      }
    }
  });

  it('would catch an app import, as projects.ts had before the engine was split out', () => {
    expect(specifiersIn("import { planPhaseJobOf } from '../app/request.js';")).toEqual(['../app/request.js']);
    expect(specifiersIn("import type {\n  Copy,\n  Report,\n} from '../app/report.js';")).toEqual(['../app/report.js']);
    expect(specifiersIn("export { x } from './y.js';\nimport 'electron';\nconst m = await import('react');")).toEqual(['./y.js', 'electron', 'react']);
  });
});
