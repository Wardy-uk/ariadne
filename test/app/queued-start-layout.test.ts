// A queued start's row in a narrow column: the row wraps and the text keeps a width of its own, so the button drops
// below it instead of leaving the text a character wide.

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

describe("a queued start's row", () => {
  it('QueuedStart_Row_WrapsSoTheButtonCanDropBelowTheText', () => {
    expect(declarationsOf('.queued-start')).toMatch(/(?:^|;)\s*flex-wrap:\s*wrap\s*(?:;|$)/);
  });

  it('QueuedStart_Text_HasAWidthOfItsOwn', () => {
    expect(declarationsOf('.queued-text')).toMatch(/flex:\s*1\s+1\s+[1-9][0-9.]*(rem|px)/);
  });
});
