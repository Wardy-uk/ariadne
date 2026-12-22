// The job screen's header row: the title block keeps a width of its own, and the lean and risk lines are rows of their
// own, so a long line never squeezes the title into a column one word wide.

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const css = readFileSync(join(ROOT, 'src', 'app', 'renderer', 'styles.css'), 'utf8').replace(/\r\n/g, '\n');

/** The declarations of the rule whose selector is exactly `selector`. */
function declarationsOf(selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\>]/g, '\\$&');
  const found = [...css.matchAll(new RegExp(`(?:^|\\})\\s*${escaped}\\s*\\{([^}]*)\\}`, 'gm'))];
  expect(found, `one ${selector} rule in styles.css`).toHaveLength(1);
  return found[0]?.[1] ?? '';
}

describe("the job screen's header row", () => {
  it('JobHead_TitleBlock_HasAWidthOfItsOwnSoItWrapsInsteadOfCollapsing', () => {
    const decl = declarationsOf('.job-head > .grow');
    expect(decl).toMatch(/flex:\s*1\s+1\s+[1-9][0-9.]*(rem|px)/);
  });

  it('JobHead_LeanAndRiskLines_AreRowsOfTheirOwn', () => {
    const decl = declarationsOf('.job-head > .lean-line, .job-head > .risk-line');
    expect(decl).toMatch(/flex:\s*1\s+1\s+100%/);
  });
});
