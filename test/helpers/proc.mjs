// The one way a test (or a stand-in script under test/) starts a process.
//
// ARIADNE runs its steps as `claude -p` with no console. On Windows a console program started from a process with no
// console, without windowsHide, opens a visible window of its own, so every bare spawn in a test flashed one while the
// build ran the suite. These wrappers set `windowsHide: true` on every call, whatever the caller passes.
// test/app/test-spawns.test.ts fails on a file under test/ that imports node:child_process directly.
//
// Each wrapper takes the real function's forms: (file), (file, args), (file, options), (file, args, options), and a
// trailing callback for execFile.

import * as childProcess from 'node:child_process';

function hidden(name) {
  return (file, ...rest) => {
    // Looked up when called, so a test's mock of node:child_process is the function that runs.
    const real = childProcess[name];
    const callback = typeof rest[rest.length - 1] === 'function' ? rest.pop() : undefined;
    const args = Array.isArray(rest[0]) ? rest.shift() : undefined;
    const options = { ...(rest[0] ?? {}), windowsHide: true };
    return real(file, ...(args ? [args] : []), options, ...(callback ? [callback] : []));
  };
}

export const spawn = hidden('spawn');
export const spawnSync = hidden('spawnSync');
export const execFile = hidden('execFile');
export const execFileSync = hidden('execFileSync');
