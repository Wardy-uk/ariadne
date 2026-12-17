// ARIADNE's Windows app id is one constant (scripts/app-id.cjs). The id it replaced may be written out in that file
// alone, so a place that still names it (and so would keep the taskbar's wrong icon) fails here.

import { readFileSync, readdirSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const { APP_ID, PREVIOUS_APP_ID } = createRequire(import.meta.url)('../../scripts/app-id.cjs') as { APP_ID: string; PREVIOUS_APP_ID: string };

/** Every file under a folder, skipping node_modules. */
function filesUnder(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    if (name === 'node_modules') return [];
    const path = join(dir, name);
    return statSync(path).isDirectory() ? filesUnder(path) : [path];
  });
}

describe("ARIADNE's app id constant", () => {
  it('holds the new id and the previous one, which differ', () => {
    expect(PREVIOUS_APP_ID).toBe('tech.nurtur.ariadne');
    expect(APP_ID).not.toBe(PREVIOUS_APP_ID);
    // The new id starts with the old one, which is why the scan below matches the old id only where the new isn't.
    expect(APP_ID.startsWith(PREVIOUS_APP_ID)).toBe(true);
  });

  it('is the only file that names the previous id (in src, scripts, the installer config and its script)', () => {
    const files = [...filesUnder(join(ROOT, 'src')), ...filesUnder(join(ROOT, 'scripts')), join(ROOT, 'electron-builder.cjs'), join(ROOT, 'build', 'installer.nsh')];
    const defining = join(ROOT, 'scripts', 'app-id.cjs');
    // The old id, as a whole id: not the front of the new one (the old id followed by `.app`).
    const wholeOld = new RegExp(`${PREVIOUS_APP_ID.replace(/\./g, '\\.')}(?!\\.app)`);
    const found = files.filter((f) => f !== defining && wholeOld.test(readFileSync(f, 'utf8'))).map((f) => relative(ROOT, f).split(sep).join('/'));
    expect(found).toEqual([]);
    expect(wholeOld.test(readFileSync(defining, 'utf8'))).toBe(true);
  });

  it('is not written out as the new id anywhere but the constant file either', () => {
    const files = [...filesUnder(join(ROOT, 'src')), ...filesUnder(join(ROOT, 'scripts')), join(ROOT, 'electron-builder.cjs'), join(ROOT, 'build', 'installer.nsh')];
    const defining = join(ROOT, 'scripts', 'app-id.cjs');
    const found = files.filter((f) => f !== defining && readFileSync(f, 'utf8').includes(APP_ID)).map((f) => relative(ROOT, f).split(sep).join('/'));
    expect(found).toEqual([]);
  });
});
