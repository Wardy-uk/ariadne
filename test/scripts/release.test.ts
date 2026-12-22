// The release: CI builds it from a v* tag (.github/workflows/release.yml), checks the tag against package.json's
// version, smoke-checks the installer, and publishes with only the workflow's own built-in token. Nothing publishes
// from a laptop, and no secret is needed on one. The release carries the manifest installed copies check downloads
// against (scripts/release-manifest.mjs).

import { spawnSync } from '../helpers/proc.mjs';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { MANIFEST_NAME, parseManifest } from '../../src/core/appupdate.js';

const workflow = readFileSync('.github/workflows/release.yml', 'utf8');
const pkg = JSON.parse(readFileSync('package.json', 'utf8')) as { scripts: Record<string, string> };
/** The workflow without its comments. */
const steps = workflow.replace(/^\s*#.*$/gm, '');

describe('the release workflow', () => {
  it('runs on a v* tag only, on Windows', () => {
    expect(steps).toMatch(/on:\s+push:\s+tags: \['v\*'\]/);
    expect(steps).not.toMatch(/pull_request|workflow_dispatch|branches:/);
    expect(steps).toContain('runs-on: windows-latest');
  });

  it("refuses a tag that doesn't match package.json's version, before anything is built", () => {
    expect(steps).toContain(`version="$(node -p "require('./package.json').version")"`);
    expect(steps).toMatch(/if \[ "\$GITHUB_REF_NAME" != "v\$version" \]; then[\s\S]*?exit 1/);
    expect(steps.indexOf('The tag matches')).toBeLessThan(steps.indexOf('npm run dist'));
  });

  it('names no secret: the one credential is the built-in token, given only to the publish step and the update check', () => {
    expect(steps).not.toMatch(/secrets\./);
    expect(steps.match(/\$\{\{\s*github\.token\s*\}\}/g)).toHaveLength(2);
    expect(steps).not.toMatch(/CSC_LINK|CSC_KEY_PASSWORD|WIN_CSC|NPM_TOKEN|_PASSWORD|_KEY\b/);
    const publishAt = steps.indexOf('- name: Publish the release');
    const followOn = steps.indexOf('update-from-previous:');
    const publish = steps.slice(publishAt, followOn);
    expect(publish).toContain('GH_TOKEN: ${{ github.token }}');
    expect(steps.slice(0, publishAt)).not.toContain('GH_TOKEN');
    // The second use: on the one step of the follow-on job that runs the update check, nowhere else in that job.
    const after = steps.slice(followOn);
    expect(after.match(/GH_TOKEN/g)).toHaveLength(1);
    const checkStep = after.slice(after.indexOf('- name: Update from the previous release'));
    expect(checkStep).toContain('GH_TOKEN: ${{ github.token }}');
    expect(after.slice(0, after.indexOf('- name: Update from the previous release'))).not.toContain('GH_TOKEN');
    expect(steps).toMatch(/permissions:\s+contents: write/);
  });

  it('after publishing, a follow-on job installs the previous release and checks it updates to this one, with read access only', () => {
    const job = steps.slice(steps.indexOf('update-from-previous:'));
    expect(job).toMatch(/needs: release\b/);
    expect(job).toContain('runs-on: windows-latest');
    expect(job).toMatch(/permissions:\s+contents: read/);
    expect(job).toMatch(/CI: 'true'/);
    expect(job).toContain('node scripts/update-e2e.mjs "$GITHUB_REF_NAME" "$GITHUB_REPOSITORY"');
    // Only this job and its step follow the publish: the release job's own steps are as they were, ending at the publish.
    expect(steps.slice(0, steps.indexOf('update-from-previous:'))).toContain('gh release create');
    const jobs = steps.slice(steps.indexOf('\njobs:'));
    expect(jobs.match(/^  [a-z][\w-]*:$/gm)).toEqual(['  release:', '  update-from-previous:']);
    expect(job).not.toContain('gh release create');
  });

  it('tests, builds, smoke-checks the installer, then publishes it with its manifest', () => {
    const order = ['npm ci', 'npm run typecheck', 'npm test', 'npm run dist', 'node scripts/installer-smoke.mjs', 'gh release create'].map((s) => steps.indexOf(s));
    expect(order.every((i) => i > 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(steps).toContain('"release/installer/ARIADNE-Setup-$version.exe"');
    expect(steps).toContain(`"release/installer/${MANIFEST_NAME}"`);
    expect(steps).toContain('--verify-tag');
  });
});

describe('nothing publishes from a laptop', () => {
  it('no npm script publishes a release', () => {
    for (const [name, script] of Object.entries(pkg.scripts)) {
      expect(script, name).not.toMatch(/--publish (always|onTag|onTagOrDraft)|-p always|gh release (create|upload|edit)|npm publish/);
    }
    expect(pkg.scripts['dist']).toContain('--publish never');
  });

  it('the smoke check, which starts the installed app, can fail the run: nothing softens it', () => {
    const smoke = steps.slice(steps.indexOf('- name: Installer smoke check'), steps.indexOf('- name: Publish the release'));
    expect(smoke).toContain('node scripts/installer-smoke.mjs');
    expect(steps).not.toMatch(/continue-on-error|\|\| true/);
  });

  it('only the workflow creates a release', () => {
    for (const file of [
      'scripts/release-manifest.mjs',
      'scripts/installer-smoke.mjs',
      'scripts/installer-smoke-lib.mjs',
      'scripts/update-e2e.mjs',
      'scripts/update-e2e-lib.mjs',
      'src/app/update-cli.ts',
      'electron-builder.cjs',
    ]) {
      expect(readFileSync(file, 'utf8'), file).not.toMatch(/release create|GH_TOKEN|GITHUB_TOKEN/);
    }
  });
});

describe("the release's manifest", () => {
  it('records the version, the installer and its SHA-512, in the form installed copies read', () => {
    const dir = mkdtempSync(join(tmpdir(), 'manifest-'));
    try {
      writeFileSync(join(dir, 'ARIADNE-Setup-9.8.7.exe'), 'an installer');
      const r = spawnSync(process.execPath, ['scripts/release-manifest.mjs', dir, '9.8.7'], { encoding: 'utf8' });
      expect(r.status, r.stderr).toBe(0);
      expect(parseManifest(readFileSync(join(dir, MANIFEST_NAME), 'utf8'))).toEqual({
        version: '9.8.7',
        file: 'ARIADNE-Setup-9.8.7.exe',
        sha512: createHash('sha512').update('an installer').digest('hex'),
      });
      // No installer, no manifest.
      expect(spawnSync(process.execPath, ['scripts/release-manifest.mjs', dir, '1.0.0'], { encoding: 'utf8' }).status).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('is written by npm run dist after the installer is built', () => {
    expect(pkg.scripts['dist']).toMatch(/electron-builder [^&]*&& node scripts\/release-manifest\.mjs$/);
  });
});
