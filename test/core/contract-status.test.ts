import { describe, expect, it } from 'vitest';
import { contractCheckOf, parseContractCheck } from '../../src/core/multimethod.js';

const repos = ['web', 'api'];
const finding = [
  '## 1. the plan field type differs (open)',
  'Repo: api',
  'Where: src/types.ts:8',
  '',
].join('\n');

describe('contract check status', () => {
  it('reads a mismatch the prompt allows: the item ending `mismatch, finding N`, with file:line colons before it', () => {
    // The step is told only to end each item with `ok` or `mismatch, finding N`; file:line pairs put colons before the status.
    const md = `${finding}\n## Contract check\n- the plan field: api src/types.ts:8 (changes it), web src/plan.ts:30 (uses it), mismatch, finding 1\n`;
    expect(parseContractCheck(md).contracts[0]).toMatchObject({ mismatch: true, finding: 1 });
    expect(contractCheckOf(md, repos).mismatches).toEqual([expect.objectContaining({ finding: 1, repo: 'api' })]);
  });

  it('still reads the colon forms, ok items and a trailing full stop', () => {
    const md = '## Contract check\n- a: x.ts:1; y.ts:2: mismatch, finding 3.\n- b: x.ts:1 (changes it), y.ts:2 (uses it), ok\n- c: ok\n';
    const c = parseContractCheck(md).contracts;
    expect(c.map((x) => x.mismatch)).toEqual([true, false, false]);
    expect(c[0]?.finding).toBe(3);
  });

  it('does not read a why that mentions a mismatch as one', () => {
    const md = '## Contract check\n- a mismatch in naming is not here: x.ts:1; y.ts:2: ok\n';
    expect(parseContractCheck(md).contracts[0]?.mismatch).toBe(false);
  });
});
