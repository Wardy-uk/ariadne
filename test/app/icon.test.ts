// ARIADNE's own icon and Windows identity: one SVG source, every size made from it by npm run icons, and the window,
// taskbar, tray, notifications and About using them; the app id is electron-builder's appId, set before anything shows.

import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { HASH_FILE, ICONS_DIR, ICON_SOURCE, ICO_FILE, SIZES, icoEntries, icoOf, pngName, pngSize, sourceHash, waitingDot } from '../../scripts/icons-lib.mjs';
import { APP_ID, ICONS, trayIconFiles } from '../../src/app/about.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = (...parts: string[]): string => readFileSync(join(ROOT, ...parts), 'utf8');
const bytes = (path: string): Buffer => readFileSync(join(ROOT, path));
const main = read('src', 'app', 'main.ts');

/** A minimal PNG header (signature and IHDR) of the given size: enough for pngSize and icoOf. */
function fakePng(width: number, height: number): Buffer {
  const b = Buffer.alloc(33);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(b, 0);
  b.writeUInt32BE(13, 8);
  b.write('IHDR', 12, 'latin1');
  b.writeUInt32BE(width, 16);
  b.writeUInt32BE(height, 20);
  return b;
}

describe('the icon source', () => {
  it('is assets/ariadne.svg, an <svg> root with a viewBox', () => {
    expect(ICON_SOURCE).toBe('assets/ariadne.svg');
    const svg = read(ICON_SOURCE);
    expect(svg.trimStart().startsWith('<svg')).toBe(true);
    expect(svg).toMatch(/^<svg\b[^>]*\bviewBox="0 0 \d+ \d+"/);
    expect(svg.trimEnd().endsWith('</svg>')).toBe(true);
  });

  it('is turned into the icon files by npm run icons, a script reading only that SVG', () => {
    const pkg = JSON.parse(read('package.json')) as { scripts: Record<string, string> };
    expect(pkg.scripts['icons']).toBe('electron scripts/make-icons.mjs');
    const script = read('scripts', 'make-icons.mjs');
    expect(script).toContain('readFileSync(join(repo, ICON_SOURCE)');
    expect(script).not.toMatch(/\.png'|\.ico'/);
  });

  it('made the files there now: the hash beside them is the SVG as it stands (run npm run icons after changing it)', () => {
    expect(read(HASH_FILE).trim()).toBe(sourceHash(read(ICON_SOURCE)));
  });

  it('is the only source image: assets and build hold nothing else but what npm run icons writes', () => {
    expect(readdirSync(join(ROOT, 'assets')).sort()).toEqual(['ariadne.svg', 'icons']);
    const made = [...SIZES.flatMap((n) => [pngName(n, false), pngName(n, true)]), 'source.sha256'].sort();
    expect(readdirSync(join(ROOT, ICONS_DIR)).sort()).toEqual(made);
    expect(readdirSync(join(ROOT, 'build')).sort()).toEqual(['icon.ico', 'installer.nsh']);
  });
});

describe('the generated sizes', () => {
  it('are 16, 24, 32, 48, 64 and 256', () => {
    expect(SIZES).toEqual([16, 24, 32, 48, 64, 256]);
  });

  it('are a PNG per size whose own header says that width and height', () => {
    for (const n of SIZES) expect(pngSize(bytes(`${ICONS_DIR}/${pngName(n, false)}`)), pngName(n, false)).toEqual({ width: n, height: n });
  });

  it('are one .ico whose directory lists exactly those six, each a PNG of its stated size', () => {
    expect(ICO_FILE).toBe('build/icon.ico');
    const entries = icoEntries(bytes(ICO_FILE));
    expect(entries.map((e) => [e.width, e.height])).toEqual(SIZES.map((n) => [n, n]));
    for (const e of entries) expect(pngSize(e.image)).toEqual({ width: e.width, height: e.height });
    // The very images the PNG files hold.
    entries.forEach((e, i) => expect(e.image.equals(bytes(`${ICONS_DIR}/${pngName(SIZES[i] ?? 0, false)}`))).toBe(true));
  });

  it("have a waiting variant at every size, the tray's 16 and 32 among them: the same size, with the dot drawn on", () => {
    for (const n of SIZES) {
      const waiting = bytes(`${ICONS_DIR}/${pngName(n, true)}`);
      expect(pngSize(waiting), pngName(n, true)).toEqual({ width: n, height: n });
      expect(waiting.equals(bytes(`${ICONS_DIR}/${pngName(n, false)}`))).toBe(false);
    }
  });

  it('keep the waiting dot and its ring inside the square', () => {
    for (const n of SIZES) {
      const d = waitingDot(n);
      expect(d.cx + d.r + d.ring).toBeLessThanOrEqual(n);
      expect(d.cy + d.r + d.ring).toBeLessThanOrEqual(n);
    }
  });
});

describe('icons-lib', () => {
  it('reads a PNG size from its IHDR, and nothing from what is not a PNG', () => {
    expect(pngSize(fakePng(24, 24))).toEqual({ width: 24, height: 24 });
    expect(pngSize(Buffer.from('not a png at all, really not'))).toBeNull();
  });

  it('writes an .ico that reads back the same, with 256 stored as 0', () => {
    const pngs = [fakePng(16, 16), fakePng(256, 256)];
    const ico = icoOf(pngs);
    expect(ico.readUInt16LE(4)).toBe(2);
    expect(ico.readUInt8(6 + 16)).toBe(0);
    const back = icoEntries(ico);
    expect(back.map((e) => e.width)).toEqual([16, 256]);
    back.forEach((e, i) => expect(e.image.equals(pngs[i] ?? Buffer.alloc(0))).toBe(true));
  });

  it('refuses an image that is not a PNG, or is over 256', () => {
    expect(() => icoOf([Buffer.from('nope')])).toThrow(/not a PNG/);
    expect(() => icoOf([fakePng(512, 512)])).toThrow(/over 256/);
  });

  it('hashes the SVG the same whatever its line endings', () => {
    expect(sourceHash('<svg>\r\n</svg>\r\n')).toBe(sourceHash('<svg>\n</svg>\n'));
    expect(sourceHash('<svg/>')).not.toBe(sourceHash('<svg />'));
  });
});

describe("ARIADNE's Windows app id", () => {
  const require = createRequire(import.meta.url);
  const config = require('../../electron-builder.cjs') as { appId: string };

  it("is electron-builder's appId, from the one constant", () => {
    expect(APP_ID).toBe('tech.nurtur.ariadne');
    expect(APP_ID).toBe(config.appId);
  });

  it('is set in main.ts before the window, the tray or any notification is made', () => {
    const set = main.indexOf('app.setAppUserModelId(APP_ID)');
    expect(set).toBeGreaterThanOrEqual(0);
    for (const made of ['new BrowserWindow(', 'new Tray(', 'new Notification(', 'app.requestSingleInstanceLock()']) {
      expect(main.indexOf(made), made).toBeGreaterThan(set);
    }
  });
});

describe('the icon, used everywhere', () => {
  it("is the window's and the taskbar's: the BrowserWindow's icon is the generated .ico", () => {
    expect(ICONS.ico).toBe('ariadne.ico');
    const made = main.slice(main.indexOf('new BrowserWindow('), main.indexOf('});', main.indexOf('new BrowserWindow(')));
    expect(made).toContain('icon: join(iconsDir, ICONS.ico)');
    expect(main).toContain("const iconsDir = join(root, 'dist', 'app', 'icons');");
    // build-app puts build/icon.ico there, and every PNG beside it.
    const build = read('scripts', 'build-app.mjs');
    expect(build).toContain('copyFileSync(ICO_FILE, `${out}/icons/ariadne.ico`)');
    expect(build).toContain('for (const size of SIZES) for (const waiting of [false, true]) copyFileSync(`${ICONS_DIR}/${pngName(size, waiting)}`, `${out}/icons/${pngName(size, waiting)}`)');
  });

  it("is the tray's: the plain icon, or the amber-dot one while something waits on you, and no drawn dot", () => {
    expect(trayIconFiles(false)).toEqual({ x1: 'ariadne-16.png', x2: 'ariadne-32.png' });
    expect(trayIconFiles(true)).toEqual({ x1: 'ariadne-waiting-16.png', x2: 'ariadne-waiting-32.png' });
    for (const w of [false, true]) for (const f of Object.values(trayIconFiles(w))) expect(existsSync(join(ROOT, ICONS_DIR, f)), f).toBe(true);
    expect(main).not.toContain('createFromBitmap');
    expect(main).toContain('const files = trayIconFiles(waiting);');
    expect(main).toMatch(/tray\.setImage\(trayIcon\(waiting > 0\)\)/);
    expect(main).toMatch(/const waiting = jobs\.filter\(waitsOnYou\)\.length;/);
  });

  it("is every notification's", () => {
    const made = main.split('new Notification({').slice(1);
    expect(made.length).toBeGreaterThanOrEqual(5);
    for (const n of made) expect(n.slice(0, n.indexOf('})')), n.slice(0, 60)).toContain('icon: notifyIcon');
    expect(main).toContain('const notifyIcon = join(iconsDir, ICONS.notify);');
    expect(existsSync(join(ROOT, ICONS_DIR, ICONS.notify))).toBe(true);
  });

  it("is About's: an image from the app's own files, with the CSP as it was", () => {
    const about = read('src', 'app', 'renderer', 'About.tsx');
    expect(about).toMatch(/<img className="about-icon" src=\{`\.\/icons\/\$\{ICONS\.about\}`\}/);
    expect(existsSync(join(ROOT, ICONS_DIR, ICONS.about))).toBe(true);
    expect(read('src', 'app', 'renderer', 'index.html')).toContain(
      `<meta http-equiv="Content-Security-Policy" content="default-src 'self'; script-src 'self'; style-src 'self'" />`,
    );
  });
});
