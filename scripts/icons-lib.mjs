// ARIADNE's icon files, pure: which sizes and names npm run icons makes from assets/ariadne.svg, the Windows .ico
// writer (PNG-in-ICO), and the readers the tests use to check what was made. scripts/make-icons.mjs does the drawing.

import { createHash } from 'node:crypto';

/** The one source every icon file is made from. */
export const ICON_SOURCE = 'assets/ariadne.svg';
/** Where the PNGs go, and the hash of the SVG they were made from. */
export const ICONS_DIR = 'assets/icons';
/** The Windows icon: the window, the taskbar, the installer, the exe and both kinds of shortcut. */
export const ICO_FILE = 'build/icon.ico';
export const HASH_FILE = `${ICONS_DIR}/source.sha256`;

/** Every size made, in pixels: each a PNG, a waiting PNG, and an entry in the .ico. */
export const SIZES = [16, 24, 32, 48, 64, 256];

/** A PNG's file name: `ariadne-32.png`, or the tray's waiting variant (the amber dot) `ariadne-waiting-32.png`. */
export function pngName(size, waiting) {
  return `ariadne-${waiting ? 'waiting-' : ''}${size}.png`;
}

/** The amber of the tray's waiting dot (the old tray dot's colour), and the dark ring round it. */
export const WAITING_DOT = { fill: '#f0a030', ring: '#1a1a1a' };

/**
 * The taskbar overlay's number images (what the app puts over the button's corner while something waits on Nick): one
 * square PNG per label, `1` to `9` and `9+` (shown for ten or more). Windows draws an overlay at 16 px; 32 keeps it sharp
 * on a high-DPI screen. The amber is the waiting dot's, with the same dark ring, and the number is the ring's colour.
 */
export const BADGE_SIZE = 32;
export const BADGE_LABELS = ['1', '2', '3', '4', '5', '6', '7', '8', '9', '9+'];
export const BADGE_COLOURS = { ...WAITING_DOT, text: WAITING_DOT.ring };

/** A badge's file name: `ariadne-badge-3.png`, and `ariadne-badge-9plus.png` for `9+`. */
export function badgeName(label) {
  return `ariadne-badge-${String(label).replace('+', 'plus')}.png`;
}

/**
 * The waiting dot, as a circle in the icon's bottom-right quarter (clear of the ball, which is top right, and the
 * strand, which leaves bottom left), for a square `size` pixels across. `ring` is the dark edge's width outside `r`;
 * dot and ring stay inside the square.
 */
export function waitingDot(size) {
  return { cx: size * 0.72, cy: size * 0.72, r: size * 0.2, ring: Math.max(1, size * 0.06) };
}

/**
 * The SVG's hash, ignoring line endings (git may check the file out with CRLF): kept beside the PNGs so a test can
 * tell an SVG changed without npm run icons being run again.
 */
export function sourceHash(svg) {
  return createHash('sha256').update(String(svg).replace(/\r\n/g, '\n')).digest('hex');
}

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** A PNG's width and height from its IHDR, or null for anything that isn't a PNG. */
export function pngSize(buf) {
  if (buf.length < 24 || !buf.subarray(0, 8).equals(PNG_SIGNATURE) || buf.toString('latin1', 12, 16) !== 'IHDR') return null;
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
}

/**
 * A Windows .ico holding the given PNGs as they are (PNG-in-ICO, read by Windows since Vista), one directory entry
 * each, smallest first as given. A side of 256 is written as 0, as the format says.
 */
export function icoOf(pngs) {
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(pngs.length, 4);
  const entries = Buffer.alloc(16 * pngs.length);
  let offset = header.length + entries.length;
  pngs.forEach((png, i) => {
    const size = pngSize(png);
    if (!size) throw new Error(`image ${i} is not a PNG`);
    if (size.width > 256 || size.height > 256) throw new Error(`image ${i} is over 256 pixels`);
    const e = i * 16;
    entries.writeUInt8(size.width === 256 ? 0 : size.width, e);
    entries.writeUInt8(size.height === 256 ? 0 : size.height, e + 1);
    entries.writeUInt8(0, e + 2); // no palette
    entries.writeUInt8(0, e + 3);
    entries.writeUInt16LE(1, e + 4); // planes
    entries.writeUInt16LE(32, e + 6); // bits per pixel
    entries.writeUInt32LE(png.length, e + 8);
    entries.writeUInt32LE(offset, e + 12);
    offset += png.length;
  });
  return Buffer.concat([header, entries, ...pngs]);
}

/** An .ico's directory: each entry's stated width and height (0 read as 256) and its image's bytes. */
export function icoEntries(buf) {
  if (buf.length < 6 || buf.readUInt16LE(0) !== 0 || buf.readUInt16LE(2) !== 1) throw new Error('not an .ico');
  const count = buf.readUInt16LE(4);
  const out = [];
  for (let i = 0; i < count; i++) {
    const e = 6 + i * 16;
    const length = buf.readUInt32LE(e + 8);
    const offset = buf.readUInt32LE(e + 12);
    out.push({ width: buf.readUInt8(e) || 256, height: buf.readUInt8(e + 1) || 256, image: buf.subarray(offset, offset + length) });
  }
  return out;
}
