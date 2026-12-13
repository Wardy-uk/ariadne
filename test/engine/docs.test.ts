// docs/engine.md names every port the engine takes, and NEURO's install path, which needs no registry and no token.

import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const doc = readFileSync('docs/engine.md', 'utf8');

/** The field names of an exported interface in a source file. */
function fieldsOf(file: string, name: string): string[] {
  const text = readFileSync(file, 'utf8');
  const body = new RegExp(`export interface ${name}[^{]*\\{([\\s\\S]*?)\\n\\}`).exec(text)?.[1] ?? '';
  return [...body.matchAll(/^ {2}(\w+)\??:/gm)].map((m) => m[1] as string);
}

describe('docs/engine.md', () => {
  it('names every port: each RunnerOptions field, and what createEngine adds', () => {
    const ports = [...fieldsOf('src/runner/runner.ts', 'RunnerOptions'), ...fieldsOf('src/engine/index.ts', 'EnginePorts')];
    expect(ports).toEqual(expect.arrayContaining(['dataDir', 'claude', 'repos', 'approver', 'notify', 'onChange', 'onWait']));
    for (const port of ports) expect(doc, port).toContain(`\`${port}\``);
  });

  it("gives NEURO's install from the build to npm ci, through tarballs in NEURO's repo", () => {
    for (const step of ['npm run engine:build', 'npm pack ./release/ariadne-engine', 'npm pack ./release/ariadne-screens', 'file:../vendor/ariadne-engine-<version>.tgz', 'npm ci']) {
      expect(doc, step).toContain(step);
    }
    expect(doc).toMatch(/no package registry,\s+no token, no git credentials/);
  });
});
