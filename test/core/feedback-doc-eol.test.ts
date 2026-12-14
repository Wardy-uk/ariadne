import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { DEFAULT_FEEDBACK_SETTINGS, parseFeedbackSettings } from '../../src/core/feedback.js';

// git on Windows (core.autocrlf true, Git for Windows' default and the CI runner's) checks docs out with CRLF.
const example = (doc: string): string => /```json\r?\n([\s\S]*?)\r?\n```/.exec(doc)?.[1] ?? '';

describe("docs/feedback.md's override example, whatever the checkout's line endings", () => {
  it('reads as the full default with LF and with CRLF', () => {
    const doc = readFileSync('docs/feedback.md', 'utf8');
    for (const text of [doc.replace(/\r\n/g, '\n'), doc.replace(/\r?\n/g, '\r\n')]) {
      expect(parseFeedbackSettings(JSON.parse(example(text)))).toEqual(DEFAULT_FEEDBACK_SETTINGS);
    }
  });
});
