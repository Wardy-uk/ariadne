// The job screen's PR line: the link and It is merged in one wrapping row with a gap, the link breaking a long URL
// inside its own box, so the two never overlap. The conflict section and Leave it as it was are unchanged.

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { prViewOf } from '../../src/app/board.js';
import { PrLine } from '../../src/app/renderer/PrLine.js';
import { type Job, createJob } from '../../src/core/job.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = (...parts: string[]): string => readFileSync(join(ROOT, ...parts), 'utf8');
const AT = '2026-12-12T10:00:00.000Z';
// No break points in it: the kind of URL that ran under It is merged.
const URL = 'https://github.com/Wardy-uk/work-loop/pull/1234567890123456789012345678901234567890';

const job = (over: Partial<Job> = {}): Job => ({
  ...createJob({ id: 'job-pr', request: 'Fix the PR line', kind: 'build', repoPath: 'C:/r/work-loop', baseBranch: 'main' }, AT),
  ...over,
});
const atPr = (over: Partial<Job> = {}): Job => job({ stage: 'pr', prUrl: URL, ...over });
const render = (j: Job): string => renderToStaticMarkup(createElement(PrLine, { job: j }));

/** The declarations of the one rule whose selector is exactly `selector`. */
function rule(css: string, selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const found = [...css.matchAll(new RegExp(`(?:^|\\})\\s*${escaped}\\s*\\{([^}]*)\\}`, 'gm'))];
  expect(found, `one ${selector} rule in styles.css`).toHaveLength(1);
  return found[0]?.[1] ?? '';
}
const styles = (): string => read('src', 'app', 'renderer', 'styles.css');

describe("the job screen's PR line", () => {
  it('at an open PR, renders one .pr-line holding the link with the URL and It is merged (check 1)', () => {
    const j = atPr();
    expect(prViewOf(j).merged).toBe(true);
    const html = render(j);
    expect(html.match(/class="pr-line"/g)).toHaveLength(1);
    const row = html.slice(html.indexOf('<p class="pr-line">'), html.indexOf('</p>', html.indexOf('<p class="pr-line">')));
    expect(row).toMatch(new RegExp(`<button type="button" class="link pr-link">${URL.replace(/[.?/]/g, '\\$&')}</button>`));
    expect(row).toContain('>It is merged</button>');
    expect(row.indexOf('pr-link')).toBeLessThan(row.indexOf('It is merged'));
  });

  it('lays the row out as a wrapping flex row with a gap (check 2)', () => {
    const decl = rule(styles(), '.pr-line');
    expect(decl).toMatch(/(?:^|;)\s*display:\s*flex\s*(?:;|$)/);
    expect(decl).toMatch(/(?:^|;)\s*flex-wrap:\s*wrap\s*(?:;|$)/);
    const gap = /(?:^|;)\s*gap:\s*([^;]+)/.exec(decl)?.[1]?.trim() ?? '';
    expect(gap, 'a gap is set').not.toBe('');
    expect(gap.split(/\s+/).every((v) => parseFloat(v) > 0), `every gap value is above 0: ${gap}`).toBe(true);
  });

  it('lets the link break a long URL inside its own box (check 3)', () => {
    const decl = rule(styles(), '.pr-link');
    expect(decl).toMatch(/(?:^|;)\s*min-width:\s*0\s*(?:;|$)/);
    expect(decl).toMatch(/(?:^|;)\s*(?:overflow-wrap:\s*anywhere|word-break:\s*break-all)\s*(?:;|$)/);
  });

  it('for a PR that is merged or closed, shows the link and no It is merged (check 4)', () => {
    for (const j of [job({ stage: 'done', prUrl: URL }), job({ stage: 'done', prUrl: URL, closed: { reason: 'Cancelled' } })]) {
      expect(prViewOf(j).merged).toBe(false);
      const html = render(j);
      expect(html).toContain(`>${URL}</button>`);
      expect(html).not.toContain('It is merged');
    }
  });

  it('still opens the PR from the link and sends PrMerged from It is merged (check 5)', () => {
    const src = read('src', 'app', 'renderer', 'PrLine.tsx');
    expect(src).toContain(`className="link pr-link" onClick={() => void window.workLoop.openPr(job.prUrl ?? '')}`);
    expect(src).toMatch(/onClick=\{\(\) => void answer\(\{ type: 'PrMerged' \}\)\}>\s*It is merged/);
    const screen = read('src', 'app', 'renderer', 'JobScreen.tsx');
    expect(screen).toContain("import { PrLine } from './PrLine.js';");
    expect(screen).toContain('{job.prUrl && <PrLine job={job} />}');
    expect(screen).not.toMatch(/function PrLine/);
  });

  it('still shows Conflicts with the trunk and Bring up to date on a conflicting PR, with no It is merged (check 5)', () => {
    const html = render(atPr({ prMerge: { state: 'conflicts', files: ['src/a.ts'], at: AT } }));
    expect(html).toContain('Conflicts with main');
    expect(html).toContain('<li>src/a.ts</li>');
    expect(html).toContain('>Bring up to date</button>');
    expect(html).not.toContain('It is merged');
    expect(html).toContain(`>${URL}</button>`);
  });

  it('still offers Leave it as it was for a Bring up to date that stopped (check 5)', () => {
    const html = render(atPr({ step: 'update', stopped: { reason: 'crashed' } }));
    expect(html).toContain('>Leave it as it was</button>');
    expect(html).toContain('Undoes the merge in the worktree.');
  });
});
