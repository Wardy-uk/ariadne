// MR3 (docs/multi-repo.md, "What may be edited"): a single-repo job must behave and read exactly as before. This is the corpus
// the pin is made from: every step's permissions for a spread of inputs, and the answers of every approvals function this
// part touches (`whyAsk`, `readOnlyWhy`, `isRepoCommandWithEnv`) over a spread of commands. The fixture
// `fixtures/single-repo-permissions.json` was written from the code as it stood BEFORE MR3; `multi-edit-limits.test.ts`
// compares today's output with it. Change the corpus and the fixture together, and only on purpose.

import { createHash } from 'node:crypto';
import type { ClaudeStep } from '../../src/core/machine.js';
import { whyAsk } from '../../src/runner/asking.js';
import { stepPermissions } from '../../src/runner/permissions.js';
import { readOnlyWhy } from '../../src/runner/readonly.js';
import { isRepoCommandWithEnv } from '../../src/runner/repos.js';

export const FOLDER = 'C:/Users/N/work-loop/work/jobs/job-1';
export const KNOWN = ['C:\\r\\nuero', 'C:\\r\\ariadne'];

export const STEPS: ClaudeStep[] = ['understand', 'plan-phase', 'plan', 'build', 'fix', 'update', 'review', 'recheck'];

export const COMMAND_SETS = [{}, { test: 'npm test' }, { test: 'npm test', typecheck: 'npm run typecheck', build: 'npm run app:build', testFile: 'node run.js' }];

export const COMMANDS = [
  'ls',
  'git status',
  'git log --oneline -3 | head -5',
  `git -C ${FOLDER} log`,
  'git -C C:\\r\\nuero log --oneline',
  'git -C ../job-2 log',
  'git -C C:/other log',
  'git -C . push origin main',
  'git push origin main',
  'git branch -D x',
  'cat README.md',
  'cat ../x',
  'cat ~/.ssh/id_rsa',
  'cat C:/Users/N/.ssh/id_rsa',
  `cat ${FOLDER}/src/a.ts`,
  `cat ${FOLDER.replace('C:', '/c')}/src/a.ts`,
  `cat ${FOLDER.replace('C:', '/c').toUpperCase()}/src/a.ts`,
  'cd src && npm test',
  'cd .. && ls',
  'cd ../job-2 && npm test',
  'cd C:/r/nuero && npm test',
  'cd && ls',
  'cd C:/Users/N/work-loop/work/jobs/job-1/backend && npm test',
  'npm test',
  'npm test -- --config=../x.js',
  'WALL_REPORT=1 node run.js a.test.js',
  'NODE_OPTIONS=--require=x.js node run.js',
  'rm -rf build',
  'rm -rf ../other',
  'rm -rf C:/tmp/vb',
  'echo hi > ../x',
  'echo hi > /tmp/x',
  'echo hi > out.txt',
  'wc -l README.md',
  'wc -l C:/r/nuero/README.md',
  'wc -l C:/r/nuero/../../x',
  'grep -rn foo src',
  'rg --pre x foo',
  'git diff --output=x',
  'winget search x',
  'winget install x',
  'gh pr merge 1',
  'curl https://example.com',
  'bash -c "ls"',
  'ls node_modules/link',
  'ls node_modules/link/../x',
];

const TOOLS: [string, Record<string, unknown>][] = [
  ['Edit', { file_path: 'x' }],
  ['Write', { file_path: 'C:/r/nuero/x' }],
  ['MultiEdit', { file_path: 'x' }],
  ['Read', { file_path: 'C:/Users/N/.ssh/id_rsa' }],
  ['Grep', { pattern: 'x' }],
  ['Glob', { pattern: '*' }],
  ['WebFetch', { url: 'https://example.com' }],
  ['WebSearch', { query: 'x' }],
  ['Task', {}],
];

export function singleRepoPins(): Record<string, unknown> {
  const permissions: Record<string, unknown> = {};
  const samples: Record<string, unknown> = {};
  for (const step of STEPS) {
    for (const [i, commands] of COMMAND_SETS.entries()) {
      for (const trunks of [null, ['main'], ['main', 'develop']]) {
        for (const readRepos of [undefined, [], KNOWN, ['C:/Users/N/work-loop/work/jobs', 'C:/r/nuero']]) {
          const key = `${step}|commands${i}|${JSON.stringify(trunks)}|${JSON.stringify(readRepos)}`;
          const p = stepPermissions(step, { jobWorktree: FOLDER, commands, protectedTrunks: trunks, request: 'Fix ND-1, see https://example.com/a', readRepos });
          // The whole JSON's hash: byte for byte. Two of them are kept in full (`samples`) for a person to read.
          permissions[key] = createHash('sha256').update(JSON.stringify(p)).digest('hex');
          if (i === 1 && JSON.stringify(trunks) === '["main"]' && readRepos === KNOWN && (step === 'build' || step === 'review')) samples[step] = p;
        }
      }
    }
  }
  const ask: Record<string, unknown> = {};
  for (const command of COMMANDS) ask[command] = whyAsk('Bash', { command }, FOLDER);
  for (const [tool, input] of TOOLS) ask[`${tool}:${JSON.stringify(input)}`] = whyAsk(tool, input, FOLDER);
  ask['Bash:no command'] = whyAsk('Bash', {}, FOLDER);
  const readOnly: Record<string, unknown> = {};
  for (const command of COMMANDS) readOnly[command] = readOnlyWhy(command, FOLDER, KNOWN);
  const withEnv: Record<string, unknown> = {};
  for (const command of COMMANDS) {
    for (const [i, commands] of COMMAND_SETS.entries()) withEnv[`${i}|${command}`] = isRepoCommandWithEnv(command, commands);
  }
  return { samples, permissions, ask, readOnly, withEnv };
}
