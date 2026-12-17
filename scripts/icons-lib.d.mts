// Types for icons-lib.mjs, so the TypeScript tests can import it (tsconfig has no allowJs).

export const ICON_SOURCE: string;
export const ICONS_DIR: string;
export const ICO_FILE: string;
export const HASH_FILE: string;
export const SIZES: number[];
export function pngName(size: number, waiting: boolean): string;
export const WAITING_DOT: { fill: string; ring: string };
export const BADGE_SIZE: number;
export const BADGE_LABELS: string[];
export const BADGE_COLOURS: { fill: string; ring: string; text: string };
export function badgeName(label: string): string;
export function waitingDot(size: number): { cx: number; cy: number; r: number; ring: number };
export function sourceHash(svg: string | Buffer): string;
export function pngSize(buf: Buffer): { width: number; height: number } | null;
export function icoOf(pngs: Buffer[]): Buffer;
export function icoEntries(buf: Buffer): { width: number; height: number; image: Buffer }[];
