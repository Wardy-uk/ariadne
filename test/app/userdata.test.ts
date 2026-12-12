// productName renames Electron's app.name, and with it the userData folder that holds the single-instance lock.

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

describe("Electron's userData folder", () => {
  it('stays work-loop, set before the single-instance lock, now that productName is ARIADNE', () => {
    const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as { productName?: string };
    expect(pkg.productName).toBe('ARIADNE');
    const main = readFileSync(join(ROOT, 'src', 'app', 'main.ts'), 'utf8');
    const pinned = main.search(/app\.setPath\(\s*'userData',[^\n]*'work-loop'/);
    expect(pinned, 'main.ts pins userData to work-loop').toBeGreaterThanOrEqual(0);
    expect(pinned).toBeLessThan(main.indexOf('app.requestSingleInstanceLock()'));
  });
});
