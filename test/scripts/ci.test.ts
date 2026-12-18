// CI (.github/workflows/ci.yml): typecheck and the whole suite on every pull request and every push to main, on
// windows-latest, the release's own kind of machine, so a failure shows on the PR and not when a release is cut (v0.1.0's
// run failed at its Test step, the first time the suite ever ran off Nick's laptop). It reads the repo and holds no secret.

import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

/** A workflow without its comments. */
const stripped = (file: string): string => readFileSync(file, 'utf8').replace(/^\s*#.*$/gm, '');
const ci = stripped('.github/workflows/ci.yml');
const release = stripped('.github/workflows/release.yml');

/** The `run:` lines of a workflow, in order. */
const runs = (text: string): string[] => [...text.matchAll(/^\s+run: (.+)$/gm)].map((m) => (m[1] ?? '').trim());

describe('the CI workflow', () => {
  it('runs on every pull request and every push to main, and on nothing else', () => {
    expect(ci).toMatch(/on:\s+pull_request:\s+push:\s+branches: \[main\]/);
    expect(ci).not.toMatch(/tags:|workflow_dispatch|schedule:|pull_request_target/);
  });

  it('runs on windows-latest, as the release does', () => {
    expect(ci).toContain('runs-on: windows-latest');
    expect(ci).not.toMatch(/ubuntu|macos/);
  });

  it("installs, fetches Electron's files, typechecks and tests, in that order", () => {
    expect(runs(ci)).toEqual(['npm ci', 'node node_modules/electron/install.js', 'npm run typecheck', 'npm test']);
  });

  it("is the release's first half: the release runs the same four commands before it builds", () => {
    const before = runs(release).slice(0, runs(release).indexOf('npm run dist'));
    expect(before.filter((r) => runs(ci).includes(r))).toEqual(runs(ci));
  });

  it('uses no secret and can only read the repo: no token, no write permission', () => {
    expect(ci).not.toMatch(/secrets\./);
    expect(ci).not.toMatch(/github\.token|GH_TOKEN|GITHUB_TOKEN|NPM_TOKEN|_PASSWORD|_KEY\b/);
    expect(ci.match(/permissions:/g)).toHaveLength(1);
    expect(ci).toMatch(/permissions:\s+contents: read\s/);
    expect(ci).not.toMatch(/: write/);
  });
});
