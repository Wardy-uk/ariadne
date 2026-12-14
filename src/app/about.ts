// The app's visible name and its About screen's words, pure so a test can hold them. Only what a person sees is
// ARIADNE: the data folder, `.work-loop/`, the /work-loop:<step> skills, the work-loop/<job> branches, the package
// name and the IPC channels keep the old name for now.

export const APP_NAME = 'ARIADNE';

/**
 * ARIADNE's Windows AppUserModelID, the same as electron-builder.cjs's appId (a test holds them equal): the installed
 * copy's shortcuts carry it, and main.ts sets it before any window, tray or notification, so Windows never groups
 * ARIADNE with another Electron app on the taskbar and heads its notifications ARIADNE, not Electron.
 */
export const APP_ID = 'tech.nurtur.ariadne';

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
