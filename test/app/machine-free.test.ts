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

describe('README.md', () => {
  const page = join(ROOT, 'README.md');
  const text = existsSync(page) ? readFileSync(page, 'utf8') : '';

  it('starts with a heading naming ARIADNE', () => {
    expect(text).toMatch(/^# .*ARIADNE/);
  });

  it('says how to set up, run and update a clone', () => {
    for (const step of ['git clone', 'npm run setup', 'npm run app', 'npm run update', 'Start menu', 'Setup screen', 'Node.js', 'git']) {
      expect(text, step).toContain(step);
    }
    expect(text).toMatch(/Node\.js\]?(\([^)]*\))? 24 or later/);
    expect(text).toMatch(/2\.38 or later/);
  });

  it('has a Repos on TFS section with the steps, and says Setup does not need it for GitHub-only work', () => {
    expect(text).toMatch(/^#{2,3} Repos on TFS$/m);
    const section = text.slice(text.search(/^#{2,3} Repos on TFS$/m)).split(/\n#{1,3} /)[0] ?? '';
    for (const step of ['Code (read & write)', 'credential.<scheme>://<your TFS host>.provider generic', 'git ls-remote --symref origin HEAD', 'Windows Credential Manager', 'GitHub-only work']) {
      expect(section, step).toContain(step);
    }
  });

  it('names only npm scripts that exist', () => {
    const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as { scripts: Record<string, string> };
    const named = [...text.matchAll(/npm run ([a-z][\w:-]*)/g)].map((m) => m[1]);
    expect(named.length).toBeGreaterThan(0);
    for (const script of named) expect(Object.keys(pkg.scripts), script).toContain(script);
  });

  it("names neither the author's machine nor a secret", () => {
    expect(text).not.toMatch(/nickw/i);
    expect(text).not.toMatch(/Nicks knowledge base/i);
    expect(text).not.toMatch(/\b(gh[pous]_|sk-|xox[bp]-)[A-Za-z0-9]/);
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

  it('says what a pilot should see on a first install: unsigned, SmartScreen, the icon, Setup with four rows, Add a repo, uninstall keeps data', () => {
    expect(text).toMatch(/^#{2,3} What you should see$/m);
    const seen = text.slice(text.search(/^#{2,3} What you should see$/m), text.indexOf('## 3. Open ARIADNE'));
    for (const word of ['unsigned', 'SmartScreen', 'More info', 'Run anyway', 'icon', 'Start menu', 'taskbar', 'Setup opens first', 'claude, git, gh and twg', 'Add a repo', 'keeps your data', '**Yes**']) {
      expect(seen, word).toContain(word);
    }
  });

  it('has a Repos on TFS section with the steps, and says Setup does not need it for GitHub-only work', () => {
    expect(text).toMatch(/^#{2,3} Repos on TFS$/m);
    const section = text.slice(text.search(/^#{2,3} Repos on TFS$/m)).split(/\n#{1,3} /)[0] ?? '';
    for (const step of ['Code (read & write)', 'credential.<scheme>://<your TFS host>.provider generic', 'git ls-remote --symref origin HEAD', 'Windows Credential Manager', 'GitHub-only work']) {
      expect(section, step).toContain(step);
    }
  });

  it('uses placeholders only: no real names, orgs or tickets', () => {
    expect(text).not.toMatch(/Nick/);
    expect(text).not.toMatch(/Wardy-uk|PropertyTechnology/i);
    expect(text).not.toMatch(/\b[A-Z]{2,}-\d+\b/);
    expect(text).toContain('<KEY>-123');
  });
});

describe('docs/updates.md', () => {
  const page = join(ROOT, 'docs', 'updates.md');
  const text = existsSync(page) ? readFileSync(page, 'utf8') : '';

  it('has a section for each thing an update owner needs, with the words that matter in it', () => {
    const wanted: [RegExp, string[]][] = [
      [/^## What an update does$/m, ['GitHub release', 'your own gh sign-in', 'checksum']],
      [/^## When it installs/m, ['never while a step runs', 'Restart to install', 'waiting for 2 running steps', 'next start']],
      [/^## Which version is running/m, ['About', 'banner', 'npm run ctl -- upgrade']],
      [/^## When an update can't be found or fetched$/m, ['has no `ARIADNE-Setup-<version>.exe`', 'download', "didn't install"]],
      [/^## Rolling back$/m, ['gh release download <tag> --repo <OWNER/REPO> --pattern "ARIADNE-Setup-*.exe"', 'prerelease', 'update.json']],
      [/^## What a pilot needs$/m, ['gh auth login', 'read access', 'nothing else']],
      [/^## Proving the first update by hand$/m, ['0.1.0', '0.1.1', 'second Windows user', 'push the tag', 'update-from-previous']],
      [/^## If the update repo is public$/m, ['anyone, without signing in']],
      [/^## If the repo moves to GitHub Enterprise$/m, ['<HOST>/<OWNER>/<REPO>', 'update.json', 'ctl -- upgrade source']],
    ];
    expect(text).not.toBe('');
    for (const [heading, words] of wanted) {
      expect(text, String(heading)).toMatch(heading);
      const start = text.search(heading);
      const body = text.slice(start + 1).split(/\n## /)[0] ?? '';
      for (const word of words) expect(body, `${heading}: ${word}`).toContain(word);
    }
  });

  it('is linked from the pilot page and the README, and uses placeholders only', () => {
    expect(readFileSync(join(ROOT, 'docs', 'pilot.md'), 'utf8')).toContain('(updates.md)');
    expect(readFileSync(join(ROOT, 'README.md'), 'utf8')).toContain('(docs/updates.md)');
    expect(text).not.toMatch(/nickw|Nick\b|Nicks knowledge base|Wardy-uk|PropertyTechnology/i);
    expect(text).not.toMatch(/\b[A-Z]{2,}-\d+\b/);
    expect(text).not.toMatch(/\b(gh[pous]_|sk-|xox[bp]-)[A-Za-z0-9]/);
  });
});

describe('docs/pilot.md: data cards', () => {
  const page = join(ROOT, 'docs', 'pilot.md');
  const text = existsSync(page) ? readFileSync(page, 'utf8') : '';
  const section = text.slice(text.search(/^#{2,3} Data cards/m)).split(/\n#{1,3} /)[0] ?? '';

  it('describes the read and fix cards, the guards file, and what is masked and capped', () => {
    expect(text).toMatch(/^#{2,3} Data cards/m);
    for (const word of ['ARIADNE never touches a database', 'data-request.md', 'Copy', 'I ran this', 'SELECT only', 'Fix card', 'only once a read card has been answered', '-- expected: N', 'BEGIN TRAN', '@@ROWCOUNT', 'ROLLBACK', 'data-guards.json', 'neverQuery', '[email]', '[phone]', '200 lines or 50 KB', 'connection string']) {
      expect(section, word).toContain(word);
    }
  });

  it('no longer says data cards are not in ARIADNE yet', () => {
    expect(text).not.toMatch(/are not in\s+ARIADNE yet/);
  });
});
