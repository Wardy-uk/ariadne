// npm run icons: every icon file from the one source, assets/ariadne.svg. Run by Electron (`electron
// scripts/make-icons.mjs`), whose hidden window draws the SVG onto a canvas at each size, so no rasteriser is a
// dependency. Writes, all committed (CI, npm run setup and the installer never run this):
//   assets/icons/ariadne-<n>.png          the icon at 16, 24, 32, 48, 64 and 256
//   assets/icons/ariadne-waiting-<n>.png  the same with the tray's amber dot, for when something waits on you
//   build/icon.ico                        the six plain PNGs in one Windows icon
//   assets/icons/source.sha256            the SVG's hash, so a test sees an SVG changed without this being run
// Change the SVG, run npm run icons, commit what it wrote.

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { BrowserWindow, app } from 'electron';
import { HASH_FILE, ICONS_DIR, ICON_SOURCE, ICO_FILE, SIZES, WAITING_DOT, icoOf, pngName, pngSize, sourceHash, waitingDot } from './icons-lib.mjs';

const repo = join(dirname(fileURLToPath(import.meta.url)), '..');
// Chromium's profile for this one window: inside the checkout (node_modules is git-ignored), not %APPDATA%.
app.setPath('userData', join(repo, 'node_modules', '.cache', 'make-icons'));

/** Runs in the hidden window: one PNG (a data URL) of the SVG at `size`, with the waiting dot when `dot` is given. */
const DRAW = `async (svg, size, dot, colours) => {
  const sized = svg.replace('<svg ', '<svg width="' + size + '" height="' + size + '" ');
  const img = new Image();
  img.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(sized);
  await img.decode();
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const g = canvas.getContext('2d');
  g.drawImage(img, 0, 0, size, size);
  if (dot) {
    g.beginPath();
    g.arc(dot.cx, dot.cy, dot.r + dot.ring, 0, 2 * Math.PI);
    g.fillStyle = colours.ring;
    g.fill();
    g.beginPath();
    g.arc(dot.cx, dot.cy, dot.r, 0, 2 * Math.PI);
    g.fillStyle = colours.fill;
    g.fill();
  }
  return canvas.toDataURL('image/png');
}`;

async function make() {
  const svg = readFileSync(join(repo, ICON_SOURCE), 'utf8');
  const w = new BrowserWindow({ show: false, width: 300, height: 300, webPreferences: { backgroundThrottling: false } });
  await w.loadURL('data:text/html,<!doctype html><title>icons</title>');
  const draw = async (size, waiting) => {
    const call = `(${DRAW})(${JSON.stringify(svg)}, ${size}, ${waiting ? JSON.stringify(waitingDot(size)) : 'null'}, ${JSON.stringify(WAITING_DOT)})`;
    const url = await w.webContents.executeJavaScript(call);
    const png = Buffer.from(String(url).replace(/^data:image\/png;base64,/, ''), 'base64');
    const got = pngSize(png);
    if (!got || got.width !== size || got.height !== size) throw new Error(`the ${size} px drawing came out ${got ? `${got.width}x${got.height}` : 'not a PNG'}`);
    return png;
  };
  mkdirSync(join(repo, ICONS_DIR), { recursive: true });
  mkdirSync(join(repo, dirname(ICO_FILE)), { recursive: true });
  const plain = [];
  for (const size of SIZES) {
    const png = await draw(size, false);
    plain.push(png);
    writeFileSync(join(repo, ICONS_DIR, pngName(size, false)), png);
    writeFileSync(join(repo, ICONS_DIR, pngName(size, true)), await draw(size, true));
  }
  writeFileSync(join(repo, ICO_FILE), icoOf(plain));
  writeFileSync(join(repo, HASH_FILE), `${sourceHash(svg)}\n`);
  w.destroy();
  console.log(`made ${SIZES.length * 2} PNGs in ${ICONS_DIR} and ${ICO_FILE} from ${ICON_SOURCE}`);
}

app.whenReady().then(
  () =>
    make().then(
      () => app.exit(0),
      (err) => {
        console.error(`npm run icons failed: ${err instanceof Error ? err.message : String(err)}`);
        app.exit(1);
      },
    ),
);
