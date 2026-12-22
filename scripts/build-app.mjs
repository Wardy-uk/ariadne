// Builds the desktop app into dist/app: the main process (ESM), the preload (CommonJS, as sandboxed preloads must
// be) and the window (one script). `npm run app` builds, then starts it.

import { copyFileSync, mkdirSync } from 'node:fs';
import { build } from 'esbuild';
import { BADGE_LABELS, ICONS_DIR, ICO_FILE, SIZES, badgeName, pngName } from './icons-lib.mjs';

const out = 'dist/app';
mkdirSync(out, { recursive: true });
// ARIADNE's icon files, as npm run icons made them (committed): the window's .ico, the tray's, notifications' and
// About's PNGs. dist/app ships in the installer, so an installed copy has them where a checkout does.
mkdirSync(`${out}/icons`, { recursive: true });
copyFileSync(ICO_FILE, `${out}/icons/ariadne.ico`);
for (const size of SIZES) for (const waiting of [false, true]) copyFileSync(`${ICONS_DIR}/${pngName(size, waiting)}`, `${out}/icons/${pngName(size, waiting)}`);
for (const label of BADGE_LABELS) copyFileSync(`${ICONS_DIR}/${badgeName(label)}`, `${out}/icons/${badgeName(label)}`);
const common = { bundle: true, sourcemap: true, logLevel: 'warning' };

await Promise.all([
  build({ ...common, entryPoints: ['src/app/main.ts'], outfile: `${out}/main.mjs`, platform: 'node', format: 'esm', target: 'node24', external: ['electron'] }),
  // The update check without a window (CI's update-from-previous job): run with the app's exe as node.
  build({ ...common, entryPoints: ['src/app/update-cli.ts'], outfile: `${out}/update-cli.mjs`, platform: 'node', format: 'esm', target: 'node24' }),
  // The ARIADNE MCP server for Nick's own Claude Code session (npm run setup prints its `claude mcp add`): plain node.
  build({ ...common, entryPoints: ['src/mcp-main.ts'], outfile: `${out}/mcp.mjs`, platform: 'node', format: 'esm', target: 'node24' }),
  build({ ...common, entryPoints: ['src/app/preload.ts'], outfile: `${out}/preload.cjs`, platform: 'node', format: 'cjs', target: 'node24', external: ['electron'] }),
  build({ ...common, entryPoints: ['src/app/renderer/main.tsx'], outfile: `${out}/renderer.js`, platform: 'browser', format: 'iife', target: 'chrome140', jsx: 'automatic', define: { 'process.env.NODE_ENV': '"production"' } }),
]);
copyFileSync('src/app/renderer/index.html', `${out}/index.html`);
copyFileSync('src/app/renderer/styles.css', `${out}/styles.css`);
console.log(`built ${out}`);
