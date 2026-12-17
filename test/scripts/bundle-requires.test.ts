// The app is one bundle (dist/app/main.mjs), so a file that reads a sibling at run time (createRequire(...)('./x.cjs'))
// finds nothing next to the bundle and the app dies on start with "Cannot find module". Tests run from source, where the
// sibling exists, so only a look at the bundle catches it. This one bundles the main process as build-app.mjs does.

import { build } from 'esbuild';
import { describe, expect, it } from 'vitest';

describe("the main process's bundle", () => {
  it('asks Node for no file beside itself, so it starts from dist/app on its own', async () => {
    const result = await build({
      entryPoints: ['src/app/main.ts'],
      bundle: true,
      write: false,
      logLevel: 'silent',
      platform: 'node',
      format: 'esm',
      target: 'node24',
      external: ['electron'],
    });
    const code = result.outputFiles[0]?.text ?? '';
    const relativeLoads = code.split('\n').filter((line) => /\brequire\(\s*["'`]\.{1,2}\//.test(line) || /createRequire\([^)]*\)\(\s*["'`]\.{1,2}\//.test(line) || /\bimport\(\s*["'`]\.{1,2}\//.test(line));
    expect(relativeLoads).toEqual([]);
  }, 60_000);
});
