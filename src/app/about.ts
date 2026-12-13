// The app's visible name and its About screen's words, pure so a test can hold them. Only what a person sees is
// ARIADNE: the data folder, `.work-loop/`, the /work-loop:<step> skills, the work-loop/<job> branches, the package
// name and the IPC channels keep the old name for now.

export const APP_NAME = 'ARIADNE';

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
