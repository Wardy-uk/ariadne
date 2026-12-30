import { describe, expect, it } from 'vitest';
import { escapeHatchRefusal } from '../../src/core/jobshape.js';

describe('escape hatch wordings', () => {
  it.each([
    ['curly apostrophe', 'Build X. If it can’t fit, stop and say so.'],
    ["won't fit", "Build X. If it won't fit, stop and say so."],
    ['will not fit', 'Build X. If it will not fit, stop and say so.'],
    ['no article', 'Build X. Stop at clean part boundaries if short of room.'],
    ['at a part boundary', 'Build X. Stop at a part boundary if you run out.'],
  ])('refuses the escape hatch: %s', (_n, req) => {
    expect(escapeHatchRefusal(req)).not.toBeNull();
  });
});

describe('naming a follow-up', () => {
  it.each([
    'Build X. Stop at a clean part boundary if it cannot fit. There is no follow-up job.',
    'Build X. If it cannot fit, stop at a clean part boundary, and do not make a follow-up.',
    "Build X. Stop at a clean part boundary; don't open a follow-up.",
    'Build X. Stop at a clean part boundary if it cannot fit, without a follow-up job.',
  ])('does not take a negated follow-up as naming one: %s', (req) => {
    expect(escapeHatchRefusal(req)).not.toBeNull();
  });

  it.each([
    'Build X. If it can’t fit, stop at a clean part boundary and make a follow-up job for the rest.',
    'Build X. Stop at a clean part boundary. There is no need to ask: the remainder goes to a follow-up job.',
    'Build X. If it will not fit, stop. The rest becomes job D9.',
  ])('still accepts a named follow-up: %s', (req) => {
    expect(escapeHatchRefusal(req)).toBeNull();
  });
});
