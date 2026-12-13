// ARIADNE runs from any pilot's clone, not only its author's laptop: nothing the app, its scripts or its hook run
// assumes his machine (his user folder or his vault), and the pilot's page uses placeholders only.

import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

function filesUnder(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const path = join(dir, e.name);
    return e.isDirectory() ? filesUnder(path) : [path];
  });
}

describe("nothing assumes the author's machine", () => {
  const files = ['src', 'scripts', 'hook'].flatMap((d) => filesUnder(join(ROOT, d)));

  it('reads every file under src, scripts and hook', () => {
    const names = files.map((f) => relative(ROOT, f).split(sep).join('/'));
    expect(names).toContain('src/app/main.ts');
    expect(names).toContain('scripts/setup.mjs');
    expect(names).toContain('scripts/safe-remove/safe-remove.cjs');
    expect(names).toContain('hook/permission-request.mjs');
  });

  it('names neither his user folder nor his vault', () => {
    const found = files.filter((f) => {
      const text = readFileSync(f, 'utf8');
      return /nickw/i.test(text) || /Nicks knowledge base/i.test(text);
    });
    expect(found.map((f) => relative(ROOT, f))).toEqual([]);
  });
});

describe('docs/pilot.md', () => {
  const page = join(ROOT, 'docs', 'pilot.md');
  const text = existsSync(page) ? readFileSync(page, 'utf8') : '';

  it('takes a pilot from the clone to the first job', () => {
    expect(text).not.toBe('');
    for (const step of ['git clone', 'npm run setup', 'Start menu', 'Setup screen', 'Add a repo', 'Up next', 'npm run update']) {
      expect(text, step).toContain(step);
    }
  });

  it('uses placeholders only: no real names, orgs or tickets', () => {
    expect(text).not.toMatch(/Nick/);
    expect(text).not.toMatch(/Wardy-uk|PropertyTechnology/i);
    expect(text).not.toMatch(/\b[A-Z]{2,}-\d+\b/);
    expect(text).toContain('<KEY>-123');
  });
});
