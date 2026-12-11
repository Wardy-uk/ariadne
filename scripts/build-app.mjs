// Builds the desktop app into dist/app: the main process (ESM), the preload (CommonJS, as sandboxed preloads must
// be) and the window (one script). `npm run app` builds, then starts it.

import { copyFileSync, mkdirSync } from 'node:fs';
import { build } from 'esbuild';

const out = 'dist/app';
mkdirSync(out, { recursive: true });
const common = { bundle: true, sourcemap: true, logLevel: 'warning' };

await Promise.all([
  build({ ...common, entryPoints: ['src/app/main.ts'], outfile: `${out}/main.mjs`, platform: 'node', format: 'esm', target: 'node24', external: ['electron'] }),
  build({ ...common, entryPoints: ['src/app/preload.ts'], outfile: `${out}/preload.cjs`, platform: 'node', format: 'cjs', target: 'node24', external: ['electron'] }),
  build({ ...common, entryPoints: ['src/app/renderer/main.tsx'], outfile: `${out}/renderer.js`, platform: 'browser', format: 'iife', target: 'chrome140', jsx: 'automatic', define: { 'process.env.NODE_ENV': '"production"' } }),
]);
copyFileSync('src/app/renderer/index.html', `${out}/index.html`);
copyFileSync('src/app/renderer/styles.css', `${out}/styles.css`);
console.log(`built ${out}`);
