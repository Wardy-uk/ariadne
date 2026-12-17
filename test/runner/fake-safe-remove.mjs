// A stand-in for ~/.claude/hooks/safe-remove.js in the runner's tests: logs how it was called to
// $FAKE_STATE/removes.log, then removes the worktree the way the real one does once no links are left.

import { execFileSync } from '../helpers/proc.mjs';
import { appendFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

const argv = process.argv.slice(2);
appendFileSync(join(process.env.FAKE_STATE, 'removes.log'), `${JSON.stringify(argv)}\n`);
const path = argv[0];
const common = execFileSync('git', ['-C', path, 'rev-parse', '--path-format=absolute', '--git-common-dir'], { encoding: 'utf8' }).trim();
execFileSync('git', ['worktree', 'remove', ...(argv.includes('--force') ? ['--force'] : []), path], { cwd: dirname(common) });
