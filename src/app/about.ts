// The app's visible name and its About screen's words, pure so a test can hold them. Only what a person sees is
// ARIADNE: the data folder, `.work-loop/`, the /work-loop:<step> skills, the work-loop/<job> branches, the package
// name and the IPC channels keep the old name for now.

export const APP_NAME = 'ARIADNE';

/**
 * ARIADNE's Windows AppUserModelID, defined once in scripts/app-id.cjs (electron-builder.cjs's appId and setup's
 * shortcut read the same file): the installed copy's shortcuts carry it, and main.ts sets it before any window, tray or
 * notification, so Windows never groups ARIADNE with another Electron app on the taskbar and heads its notifications
 * ARIADNE, not Electron. PREVIOUS_APP_ID is the id it replaced, kept only so a checkout can delete its old registry key.
 */
export { APP_ID, PREVIOUS_APP_ID } from '../../scripts/app-id.cjs';

/**
 * The icon files the app reads at run time, in dist/app/icons (scripts/build-app.mjs copies them there from what
 * npm run icons made from assets/ariadne.svg). The window's and taskbar's icon is the .ico; notifications use the 256.
 */
export const ICONS = { ico: 'ariadne.ico', notify: 'ariadne-256.png', about: 'ariadne-64.png' } as const;

/**
 * The tray's image: the 16 px file and the 32 px one for a 200% screen, plain, or with the amber dot when something
 * waits on Nick.
 */
export function trayIconFiles(waiting: boolean): { x1: string; x2: string } {
  const name = (size: number): string => `ariadne-${waiting ? 'waiting-' : ''}${size}.png`;
  return { x1: name(16), x2: name(32) };
}

/**
 * The taskbar overlay's number images in dist/app/icons (npm run icons draws them, build-app copies them): 1 to 9, and
 * one for ten or more. scripts/icons-lib.mjs's `badgeName` names the same files (a test holds the two together).
 */
export const BADGE_FILES = [
  'ariadne-badge-1.png', 'ariadne-badge-2.png', 'ariadne-badge-3.png', 'ariadne-badge-4.png', 'ariadne-badge-5.png',
  'ariadne-badge-6.png', 'ariadne-badge-7.png', 'ariadne-badge-8.png', 'ariadne-badge-9.png', 'ariadne-badge-9plus.png',
] as const;

/** The window's start-up background, before the page paints: ARIADNE's `--bg` in dark mode and in light. */
export function windowBackground(dark: boolean): string {
  return dark ? '#0e1217' : '#f6f7f9';
}

/**
 * What the taskbar button's overlay shows for `waiting` things waiting on Nick: null (no overlay) at zero or below, else
 * the number's image and the text a screen reader says, with the real count even where the image says 9+.
 */
export function overlayOf(waiting: number): { file: (typeof BADGE_FILES)[number]; text: string } | null {
  const count = Math.floor(waiting);
  if (!(count > 0)) return null;
  const file = count > 9 ? 'ariadne-badge-9plus.png' : (BADGE_FILES[count - 1] ?? 'ariadne-badge-9plus.png');
  return { file, text: `${count} waiting on you` };
}

export interface AboutText {
  title: string;
  parts: { name: string; line: string }[];
  story: string;
}

export const ABOUT: AboutText = {
  title: 'ARIADNE: Agentic Review, Implementation And Delivery, Nurtur Edition.',
  parts: [
    { name: 'Agentic Implementation', line: 'Agents do the work, in short Claude Code sessions that understand, plan, build and fix.' },
    { name: 'Review', line: "A separate session reviews it against the done-when checks, without seeing the builder's notes." },
    { name: 'Delivery', line: "It's delivered as a pull request, with its Jira updates, each one approved by you." },
  ],
  story:
    "In the myth, Ariadne gave Theseus a thread, and it led him out of the labyrinth. Here the app takes Theseus's " +
    "place: it follows a ticket's thread through the code to the fix.",
};

/** The tray's tooltip. */
export function trayTooltip(running: number, waiting: number): string {
  return `${APP_NAME}: ${running} running, ${waiting} waiting on you`;
}

/** A tray menu entry, as Electron's Menu.buildFromTemplate takes it. */
export type TrayMenuItem = { label: string; click: () => void } | { type: 'separator' };

/** The tray's menu: Open, About, a separator, Quit. */
export function trayMenu(actions: { open: () => void; about: () => void; quit: () => void }): TrayMenuItem[] {
  return [
    { label: `Open ${APP_NAME}`, click: actions.open },
    { label: `About ${APP_NAME}`, click: actions.about },
    { type: 'separator' },
    { label: `Quit ${APP_NAME}`, click: actions.quit },
  ];
}

/** The claude every step runs with, as the job screen and About show it; or that there is none yet. */
export function claudeLine(claude: { file: string; version: string | null } | null): string {
  if (claude === null) return "claude isn't installed: install it on the Setup screen, and steps run with it";
  return `Steps run with claude ${claude.version ?? '(version unknown)'} at ${claude.file}`;
}
