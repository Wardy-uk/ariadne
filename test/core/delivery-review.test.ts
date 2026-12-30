import { describe, expect, it } from 'vitest';
import { isPartial, parseDelivery } from '../../src/core/delivery.js';

describe('a report line the parser does not understand is never read as met', () => {
  it('"partially met" is not dropped', () => {
    const r = parseDelivery('1. a | met | src/a.ts\n2. b | partially met | only half\n', ['src/a.ts']);
    expect('ok' in r && isPartial(r.ok)).toBe(true);
  });
  it('a dash after the status is not dropped', () => {
    const r = parseDelivery('1. a | met | src/a.ts\n2. b | not met - ran out of time\n', ['src/a.ts']);
    expect('ok' in r && isPartial(r.ok)).toBe(true);
  });
  it('"Stopped at" with no colon is captured', () => {
    const r = parseDelivery('1. a | met | src/a.ts\nStopped at part 1 of 5\n', ['src/a.ts']);
    expect('ok' in r && isPartial(r.ok)).toBe(true);
  });
  it('a line with a pipe and no status holds the report at review', () => {
    const r = parseDelivery('1. a | met | src/a.ts\n2. b | mostly done | half\n', ['src/a.ts']);
    expect('error' in r).toBe(true);
    if ('error' in r) expect(r.error).toContain('2. b | mostly done | half');
  });
  it('"Stopped at: none" and table separator rows are still fine', () => {
    const r = parseDelivery('|---|---|\n1. a | met | src/a.ts\nStopped at: none\n', ['src/a.ts']);
    expect('ok' in r && !isPartial(r.ok)).toBe(true);
  });
});
