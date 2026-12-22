import { describe, expect, it } from 'vitest';
import { refusalOf, ruleOfCommand } from '../../src/core/reach.js';

describe('a verb named like an Object.prototype key', () => {
  it('is an unknown verb (null), never a row', () => {
    for (const verb of ['constructor', 'toString', 'hasOwnProperty', '__proto__']) {
      expect(ruleOfCommand(verb, [])).toBeNull();
      expect(() => refusalOf('mcp', ruleOfCommand(verb, []), verb)).not.toThrow();
    }
  });
});
