// "No new model call is added to any job" (17 Dec 2026): the scorecard reads what is stored, the safety check's cost is
// read off a call that was already made, and a budget is a number compared with figures already kept. So the places in
// src/ that start claude are exactly the ones that did before, and neither friction.ts nor budget.ts starts any.

import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const walk = (dir: string): string[] =>
  readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? walk(path) : /\.(ts|tsx)$/.test(name) ? [path] : [];
  });

const CALL = /\b(startClaude|assess|checkModel)\(/;

describe('no new model call', () => {
  it('starts claude only where it always did: a step run, the follow-up on a note, the chat, the safety check and Options\' model check', () => {
    const sites: string[] = [];
    for (const file of walk('src')) {
      const lines = readFileSync(file, 'utf8').split(/\r?\n/);
      lines.forEach((line, i) => {
        if (!CALL.test(line) || /^\s*(export\s+)?(async\s+)?function\s/.test(line) || /^\s*\/\//.test(line) || /^\s*\*/.test(line)) return;
        sites.push(`${file.replaceAll('\\', '/')}: ${(CALL.exec(line) as RegExpExecArray)[1]}`);
        void i;
      });
    }
    expect(sites.sort()).toEqual(
      [
        'src/app/main.ts: checkModel',
        'src/runner/chat.ts: startClaude',
        'src/runner/runner.ts: assess',
        'src/runner/runner.ts: startClaude',
        'src/runner/runner.ts: startClaude',
      ].sort(),
    );
  });

  it('the scorecard and the budget (src/core/friction.ts, src/core/budget.ts) never start claude, read a file or touch the network', () => {
    for (const file of ['src/core/friction.ts', 'src/core/budget.ts']) {
      const text = readFileSync(file, 'utf8');
      expect(text, file).not.toMatch(/\b(startClaude|assess|checkModel|spawn|exec|execFile)\(/);
      expect(text, file).not.toMatch(/from 'node:(fs|child_process|net|http|https)'/);
      expect(text, file).not.toMatch(/\bfetch\(/);
    }
  });

  it('the runner makes the one safety-check call per prompt it always made, and no more: a pause reads figures only', () => {
    const runner = readFileSync('src/runner/runner.ts', 'utf8');
    const pause = runner.slice(runner.indexOf('private pauseForBudget'), runner.indexOf('/** The settings for the next run'));
    expect(pause.length).toBeGreaterThan(100);
    expect(pause).not.toMatch(/startClaude|assess\(|this\.exec\(/);
  });
});
