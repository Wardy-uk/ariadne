// docs/cost-telemetry.md describes each measure and each limit (17 Dec 2026).

import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { LIMIT_KEYS } from '../../src/core/budget.js';
import { CARD_VALUE_USD, KIND_LABEL, NOT_RECORDED } from '../../src/core/friction.js';

const docs = readFileSync(new URL('../../docs/cost-telemetry.md', import.meta.url), 'utf8');

describe('the docs for the scorecard, the safety check and budgets', () => {
  it('has a section for each, and names every measure', () => {
    for (const heading of ['## Guardrail friction', '## Safety-check cost', '## Budgets']) expect(docs).toContain(heading);
    for (const word of ['Cards raised, by kind', 'Approved with no change', 'Median wait', 'Pauses', 'Budget hits', 'Send-backs and rework', 'Review rounds that raised findings', 'Reopened after merge', 'Avoidable cards', 'ctl friction', 'safety_checks', 'action class']) {
      expect(docs, word).toContain(word);
    }
    for (const label of Object.values(KIND_LABEL)) expect(docs.toLowerCase(), label).toContain(label.toLowerCase().replace(' or ', ' or '));
  });

  it('says what is not recorded and why, that the card value is an estimate, and that it never applies a rule', () => {
    expect(docs).toContain(NOT_RECORDED);
    expect(docs).toContain(`$${CARD_VALUE_USD.toFixed(2)}`);
    expect(docs).toMatch(/estimate and an assumption/);
    expect(docs).toMatch(/never adds a rule/);
    expect(docs).toMatch(/not applied/);
  });

  it('names each limit by its key, where it is checked, the ten-job floor, the precedence and the controls', () => {
    for (const key of LIMIT_KEYS) expect(docs, key).toContain(`\`${key}\``);
    expect(docs).toMatch(/never mid-run/);
    expect(docs).toMatch(/at least ten merged jobs/);
    expect(docs).toMatch(/project's file, the repo's entry/);
    expect(docs).toContain('Continue (+X)');
    expect(docs).toContain('Stop');
    expect(docs).toContain('Every limit has a control in the window');
    expect(docs).toContain('"raiseBy"');
  });
});
