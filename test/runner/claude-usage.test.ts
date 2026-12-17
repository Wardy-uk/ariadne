// parseEvent reads the result event's tokens and per-model usage by the names a real event carries (the fixture is a real
// claude 2.1.341 event, 17 Dec 2026, ids blanked), and a missing or non-numeric field is null, never 0.

import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { parseEvent } from '../../src/runner/claude.js';

const fixture = (name: string): string => readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8').trim();
const result = (line: string) => {
  const e = parseEvent(line);
  if (e?.type !== 'result') throw new Error('not a result');
  return e.result;
};

describe('the result event: tokens and per-model usage', () => {
  it('reads the four token counts and the model cost from a real event', () => {
    const r = result(fixture('result-event.jsonl'));
    expect(r.usage).toEqual({ input: 2, output: 5, cacheCreation: 1166, cacheRead: 1174 });
    expect(r.modelUsage).toEqual({ 'claude-sonnet-5-5': { costUsd: 0.0048354, input: 2, output: 5, cacheCreation: 1166, cacheRead: 1174 } });
    expect(r.costUsd).toBe(0.0048354);
  });

  it('on a resume, usage is the run\'s own and modelUsage (like the cost) is the session total', () => {
    const first = result(fixture('result-event.jsonl'));
    const second = result(fixture('result-event-resumed.jsonl'));
    expect(second.usage).toEqual({ input: 2, output: 5, cacheCreation: 1009, cacheRead: 1369 });
    const total = second.modelUsage?.['claude-sonnet-5-5'];
    expect(total).toMatchObject({ input: 4, output: 10, cacheCreation: 2175, cacheRead: 2543 });
    expect(total?.costUsd).toBeCloseTo((first.costUsd ?? 0) + 0.0042269, 8);
    expect(second.costUsd).toBe(total?.costUsd);
  });

  it('reads two models, each with its own cost', () => {
    const line = JSON.stringify({
      type: 'result', subtype: 'success', is_error: false, result: 'ok', num_turns: 2, duration_ms: 10, total_cost_usd: 0.35,
      usage: { input_tokens: 7, output_tokens: 8, cache_creation_input_tokens: 9, cache_read_input_tokens: 10 },
      modelUsage: {
        'claude-opus-5-5': { inputTokens: 5, outputTokens: 6, cacheCreationInputTokens: 7, cacheReadInputTokens: 8, costUSD: 0.3 },
        'claude-haiku-5-5': { inputTokens: 2, outputTokens: 2, cacheCreationInputTokens: 2, cacheReadInputTokens: 2, costUSD: 0.05 },
      },
    });
    const r = result(line);
    expect(Object.keys(r.modelUsage ?? {}).sort()).toEqual(['claude-haiku-5-5', 'claude-opus-5-5']);
    expect(r.modelUsage?.['claude-opus-5-5']?.costUsd).toBe(0.3);
    expect(r.modelUsage?.['claude-haiku-5-5']?.costUsd).toBe(0.05);
  });

  it('gives null, never 0, for a missing or non-numeric field', () => {
    const none = result(JSON.stringify({ type: 'result', subtype: 'success', result: 'ok' }));
    expect(none.usage).toEqual({ input: null, output: null, cacheCreation: null, cacheRead: null });
    expect(none.modelUsage).toBeNull();
    const odd = result(JSON.stringify({ type: 'result', subtype: 'success', result: 'ok', usage: { input_tokens: 'many', output_tokens: null }, modelUsage: { m: { costUSD: 'x' }, bad: 3 } }));
    expect(odd.usage).toEqual({ input: null, output: null, cacheCreation: null, cacheRead: null });
    expect(odd.modelUsage).toEqual({ m: { costUsd: null, input: null, output: null, cacheCreation: null, cacheRead: null } });
  });
});
