import { describe, expect, it } from 'vitest';
import { parseVerdict } from '../../src/core/triage.js';

describe('parseVerdict: code fences in the header lines', () => {
  it('does not read a Verdict line inside a code fence before the first section', () => {
    // The only Verdict line is quoted inside a fence: it must not count, so the file has no verdict.
    const md = 'Confidence: high\nNext step: Close it.\n\n```\nVerdict: close\n```\n\n## Evidence\n\n- ND-1 is resolved\n';
    const r = parseVerdict(md);
    expect('error' in r ? r.error : 'ok').toMatch(/no Verdict line/);
  });

  it('a real verdict beside a quoted one in a fence is still one verdict', () => {
    const md = 'Verdict: close\nConfidence: high\nNext step: Close it.\n\n```\nVerdict: reply\n```\n\n## Evidence\n\n- ND-1 is resolved\n';
    const r = parseVerdict(md);
    expect('ok' in r ? r.ok.verdict : r.error).toBe('close');
  });
});
