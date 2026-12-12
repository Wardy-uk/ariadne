// The app is ARIADNE wherever a person sees it; the internal names keep work-loop until their own job.

import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { ABOUT, APP_NAME, claudeLine, trayMenu, trayTooltip } from '../../src/app/about.js';
import { CHANNELS } from '../../src/app/api.js';
import { METHOD_DIR, METHOD_PLUGIN } from '../../src/runner/prompts.js';
import { HANDOVER_DIR } from '../../src/runner/worktree.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = (...path: string[]): string => readFileSync(join(ROOT, ...path), 'utf8');
const json = (...path: string[]): Record<string, unknown> => JSON.parse(read(...path)) as Record<string, unknown>;
const firstLine = (...path: string[]): string => read(...path).split(/\r?\n/)[0] ?? '';

function filesUnder(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? filesUnder(join(dir, e.name)) : [join(dir, e.name)]));
}

describe('the visible name', () => {
  it('is ARIADNE as the product name, while the package keeps its name', () => {
    expect(APP_NAME).toBe('ARIADNE');
    const pkg = json('package.json');
    expect(pkg.productName).toBe('ARIADNE');
    expect(pkg.name).toBe('work-loop');
    expect(pkg.description).toMatch(/^ARIADNE/);
    expect(pkg.description).not.toContain('Work Loop');
  });

  it('titles the window ARIADNE, and leaves no Work Loop in the app', () => {
    expect(read('src', 'app', 'renderer', 'index.html')).toContain('<title>ARIADNE</title>');
    const main = read('src', 'app', 'main.ts');
    expect(main).toContain('title: APP_NAME');
    expect(main).toContain('dialog.showErrorBox(APP_NAME');
    expect(read('src', 'app', 'renderer', 'main.tsx')).toContain('{APP_NAME}');
    for (const file of filesUnder(join(ROOT, 'src', 'app')).filter((f) => /\.(ts|tsx|html|css)$/.test(f))) {
      expect(readFileSync(file, 'utf8'), file).not.toMatch(/Work Loop/i);
    }
  });

  it('gives the tray tooltip the running and waiting counts', () => {
    expect(trayTooltip(2, 1)).toBe('ARIADNE: 2 running, 1 waiting on you');
  });

  it('gives the tray menu Open, About, a separator and Quit, About opening About', () => {
    const actions = { open: vi.fn(), about: vi.fn(), quit: vi.fn() };
    const menu = trayMenu(actions);
    expect(menu.map((m) => ('label' in m ? m.label : m.type))).toEqual(['Open ARIADNE', 'About ARIADNE', 'separator', 'Quit ARIADNE']);
    const about = menu[1];
    if (!about || !('click' in about)) throw new Error('About has no click');
    about.click();
    expect(actions.about).toHaveBeenCalledOnce();
    expect(actions.open).not.toHaveBeenCalled();
    expect(actions.quit).not.toHaveBeenCalled();
    expect(read('src', 'app', 'main.ts')).toContain('about: () => showAbout()');
  });

  it('names ARIADNE in the docs headings, and keeps the vault path', () => {
    const claudeMd = read('CLAUDE.md');
    expect(firstLine('CLAUDE.md')).toContain('ARIADNE');
    expect(claudeMd).toContain('Projects/DevOps Work Loop/');
    expect(claudeMd).toContain('`src/app/about.ts`, `src/app/renderer/About.tsx`');
    expect(firstLine('method', 'README.md')).toBe('# The ARIADNE method');
    expect(read('method', 'README.md')).toContain('/work-loop:<step>');
    expect(firstLine('HANDOFF.md')).toContain('ARIADNE');
    const plugin = json('method', '.claude-plugin', 'plugin.json');
    expect(plugin.description).toMatch(/ARIADNE/);
    expect(plugin.description).not.toContain('Work Loop');
  });
});

describe('the About screen', () => {
  it('says what ARIADNE stands for, word for word', () => {
    expect(ABOUT.title).toBe('ARIADNE: Agentic Review, Implementation And Delivery, Nurtur Edition.');
  });

  it('gives one line for each part', () => {
    expect(ABOUT.parts.map((p) => p.name)).toEqual(['Agentic Implementation', 'Review', 'Delivery']);
    const [work, review, delivery] = ABOUT.parts.map((p) => p.line);
    expect(work).toMatch(/^Agents do the work/);
    expect(review).toMatch(/separate session reviews it/);
    expect(delivery).toMatch(/pull request, with its Jira updates/);
  });

  it('tells the story', () => {
    for (const word of ['Ariadne', 'Theseus', 'thread', 'labyrinth', 'ticket', 'fix']) expect(ABOUT.story).toContain(word);
  });

  it('shows the claude the app runs, as the job screen does', () => {
    expect(claudeLine({ file: 'C:/bin/claude.exe', version: '2.1.332' })).toBe('Steps run with claude 2.1.332 at C:/bin/claude.exe');
    expect(claudeLine({ file: 'C:/bin/claude.exe', version: null })).toBe('Steps run with claude (version unknown) at C:/bin/claude.exe');
  });

  it("reads the app's version from Electron at run time, not a literal", () => {
    expect(read('src', 'app', 'main.ts')).toMatch(/CHANNELS\.about, \(\): AboutInfo => \(\{ version: app\.getVersion\(\)/);
    expect(read('src', 'app', 'preload.ts')).toContain('about: () => ipcRenderer.invoke(CHANNELS.about)');
  });
});

describe('the internal names', () => {
  it('keep work-loop', () => {
    expect(METHOD_PLUGIN).toBe('work-loop');
    expect(json('method', '.claude-plugin', 'plugin.json').name).toBe('work-loop');
    expect(METHOD_DIR).toBeTruthy();
    expect(HANDOVER_DIR).toBe('.work-loop');
    for (const file of [['src', 'app', 'main.ts'], ['src', 'host.ts'], ['src', 'ctl.ts']]) {
      expect(read(...file), file.join('/')).toContain("join(homedir(), '.local', 'share'), 'work-loop')");
    }
    expect(Object.values(CHANNELS).every((c) => c.startsWith('work-loop:'))).toBe(true);
    expect(read('src', 'app', 'preload.ts')).toContain("exposeInMainWorld('workLoop', api)");
    expect(read('src', 'control.ts')).toContain("'x-work-loop-token'");
    expect(read('src', 'runner', 'worktree.ts')).toContain('`work-loop/${jobId}`');
  });
});
