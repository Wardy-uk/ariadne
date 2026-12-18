import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { windowBackground } from '../../src/app/about.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const css = readFileSync(join(ROOT, 'src', 'app', 'renderer', 'styles.css'), 'utf8').replace(/\r\n/g, '\n');
const mainTs = readFileSync(join(ROOT, 'src', 'app', 'main.ts'), 'utf8');

const DARK_BLOCK = /@media \(prefers-color-scheme: dark\)\s*\{\s*:root\s*\{([^}]*)\}\s*\}/g;

function variablesOf(body: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const m of body.matchAll(/(--[a-z-]+):\s*([^;]+);/g)) out[m[1]!] = m[2]!.trim();
  return out;
}

const rootBody = /(?:^|\n):root\s*\{([^}]*)\}/.exec(css)![1]!;
const light = variablesOf(rootBody);
const darkBlocks = [...css.matchAll(DARK_BLOCK)];
const dark = variablesOf(darkBlocks[0]?.[1] ?? '');

const luminance = (hex: string): number => {
  const [r, g, b] = [1, 3, 5].map((i) => {
    const c = parseInt(hex.slice(i, i + 2), 16) / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
};
const contrast = (a: string, b: string): number => {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi! + 0.05) / (lo! + 0.05);
};

const ruleBody = (selector: string): string => {
  const escaped = selector.replace(/[.]/g, '\\.');
  const m = new RegExp(`(?:^|\\n)${escaped} \\{([^}]*)\\}`).exec(css);
  if (!m) throw new Error(`no rule for ${selector}`);
  return m[1]!;
};

describe('dark mode', () => {
  it('has exactly one dark block that changes every colour variable on :root', () => {
    expect(darkBlocks).toHaveLength(1);
    expect((css.match(/prefers-color-scheme/g) ?? []).length).toBe(1);
    const required = ['--bg', '--panel', '--line', '--text', '--muted', '--accent', '--wait-bg', '--wait-line', '--wait-text', '--stop-bg', '--stop-line', '--stop-text'];
    for (const name of required) expect(dark, name).toHaveProperty(name);
    expect(Object.keys(dark).sort()).toEqual(Object.keys(light).sort());
    for (const name of Object.keys(light)) expect(dark[name], name).not.toBe(light[name]);
  });

  it(':root declares color-scheme: light dark', () => {
    expect(rootBody).toMatch(/color-scheme:\s*light dark;/);
  });

  it('keeps text readable in the dark palette (4.5:1)', () => {
    const pairs: Array<[string, string]> = [
      ['--text', '--bg'],
      ['--text', '--panel'],
      ['--muted', '--panel'],
      ['--wait-text', '--wait-bg'],
      ['--stop-text', '--stop-bg'],
    ];
    for (const [fg, bg] of pairs) expect(contrast(dark[fg]!, dark[bg]!), `${fg} on ${bg}`).toBeGreaterThanOrEqual(4.5);
    expect(luminance(dark['--text']!)).toBeGreaterThan(luminance(dark['--bg']!));
    expect(luminance(dark['--text']!)).toBeGreaterThan(luminance(dark['--panel']!));
  });

  it('keeps the MoSCoW tags readable in the dark palette too', () => {
    for (const band of ['must', 'should', 'could']) {
      expect(contrast(dark[`--${band}-text`]!, dark[`--${band}-bg`]!), band).toBeGreaterThanOrEqual(4.5);
    }
    expect(contrast(dark['--muted']!, dark['--wont-bg']!)).toBeGreaterThanOrEqual(4.5);
  });

  it('keeps the primary button text readable on its accent background (4.5:1), in both modes', () => {
    const body = ruleBody('button.primary');
    const resolveIn = (value: string, vars: Record<string, string>): string => {
      const m = /^var\((--[a-z-]+)\)$/.exec(value.trim());
      return m ? vars[m[1]!]! : value.trim();
    };
    const bg = /background:\s*([^;]+);/.exec(body)![1]!;
    const fg = /(?:^|;)\s*color:\s*([^;]+);/.exec(body)![1]!;
    const darkAll = { ...light, ...dark };
    expect(contrast(resolveIn(fg, light), resolveIn(bg, light)), 'light').toBeGreaterThanOrEqual(4.5);
    expect(contrast(resolveIn(fg, darkAll), resolveIn(bg, darkAll)), 'dark').toBeGreaterThanOrEqual(4.5);
  });

  it('draws MoSCoW tags, quotes and verdicts from variables, with no hard-coded light colour', () => {
    for (const selector of ['.moscow-tag.must', '.moscow-tag.should', '.moscow-tag.could', '.moscow-tag.wont', '.quote', '.verdict']) {
      const body = ruleBody(selector);
      expect(body, selector).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
      expect(body, selector).not.toMatch(/rgba?\(\s*255,\s*255,\s*255/);
      expect(body, selector).toContain('var(--');
    }
  });

  it('leaves light mode as it was', () => {
    expect({
      '--bg': light['--bg'], '--panel': light['--panel'], '--line': light['--line'], '--text': light['--text'],
      '--muted': light['--muted'], '--accent': light['--accent'], '--wait-bg': light['--wait-bg'],
      '--wait-line': light['--wait-line'], '--wait-text': light['--wait-text'], '--stop-bg': light['--stop-bg'],
      '--stop-line': light['--stop-line'], '--stop-text': light['--stop-text'],
    }).toEqual({
      '--bg': '#f6f7f9', '--panel': '#ffffff', '--line': '#d9dee5', '--text': '#1d232b', '--muted': '#5b6573',
      '--accent': '#1f5fbf', '--wait-bg': '#fff6e6', '--wait-line': '#e0b060', '--wait-text': '#7a4b00',
      '--stop-bg': '#fdecec', '--stop-line': '#e09a9a', '--stop-text': '#8f1f1f',
    });
    // The values the hard-coded rules held before they became variables.
    expect(light['--quote-bg']).toBe('rgba(255, 255, 255, 0.7)');
    expect(light['--overlay']).toBe('rgba(20, 26, 34, 0.35)');
    expect(light['--quiet-line']).toBe('#f0a030');
    expect([light['--must-text'], light['--must-bg'], light['--must-line']]).toEqual(['#8f1f1f', '#fdecec', '#e09a9a']);
    expect([light['--should-text'], light['--should-bg'], light['--should-line']]).toEqual(['#7a4b00', '#fff6e6', '#e0b060']);
    expect([light['--could-text'], light['--could-bg'], light['--could-line']]).toEqual(['#1f4f8f', '#e8f0fc', '#9ab8e0']);
    expect(light['--wont-bg']).toBe('#eef0f3');
  });

  it("gives the window a background that follows the OS theme", () => {
    expect(windowBackground(true)).toBe('#0e1217');
    expect(windowBackground(false)).toBe('#f6f7f9');
    expect(mainTs).toContain('backgroundColor: windowBackground(nativeTheme.shouldUseDarkColors)');
    expect(mainTs).not.toMatch(/backgroundColor:\s*'#/);
  });
});

describe('the saved theme choice', () => {
  const startUp = mainTs.slice(mainTs.indexOf('async function startUp()'));
  const handler = mainTs.slice(mainTs.indexOf('ipcMain.handle(CHANNELS.saveTheme'));

  it('sets nativeTheme.themeSource from the saved setting before the window is made', () => {
    const set = startUp.indexOf('nativeTheme.themeSource = readThemeSetting(dataDir)');
    expect(set).toBeGreaterThan(-1);
    expect(set).toBeLessThan(startUp.indexOf('showWindow();'));
  });

  it('sets it again only when a save succeeds, and Options carries the saved theme', () => {
    const body = handler.slice(0, handler.indexOf('});'));
    expect(body).toContain('saveThemeSetting(dataDir, theme)');
    expect(body).toMatch(/if \(why === null\) nativeTheme\.themeSource = readThemeSetting\(dataDir\);/);
    expect((body.match(/themeSource/g) ?? []).length).toBe(1);
    const view = mainTs.slice(mainTs.indexOf('function modelsView()'));
    expect(view.slice(0, view.search(/\n\}\n/))).toContain('theme');
  });

  it('repaints the open window\'s background when the theme changes', () => {
    expect(mainTs).toContain("nativeTheme.on('updated'");
    expect(mainTs).toContain('window?.setBackgroundColor(windowBackground(nativeTheme.shouldUseDarkColors))');
  });
});
