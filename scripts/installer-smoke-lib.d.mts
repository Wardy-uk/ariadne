// Types for installer-smoke-lib.mjs, so the TypeScript tests can import it (tsconfig has no allowJs).

export const INSTALLED_FILES: string[];
export const NEVER_INSTALLED: string[];
export const UNINSTALLER: string;
export const SMOKE_LAUNCH_MS: number;
export const SMOKE_FLAG: string;
export function logProblems(text: string): string[];

export interface SmokeTools {
  run(file: string, args: string[], env?: Record<string, string>): Promise<number>;
  /** Starts the installed app and waits: its exit code, or -1 on a timeout (the process killed). */
  launch(file: string, args: string[], env: Record<string, string>, timeoutMs: number): Promise<number>;
  /** A log file's text, or '' with no file. */
  readLog(path: string): string;
  exists(path: string): boolean;
  mkdir(path: string): void;
  write(path: string, text: string): void;
  read(path: string): string;
  junction(link: string, target: string): void;
  runKey(): string | null;
  deleteRunKey(): void;
  say(line: string): void;
  join(...parts: string[]): string;
  ci: boolean;
  tmp: string;
  localAppData: string;
  appData: string;
}
export function runSmoke(installer: string, tools: SmokeTools): Promise<number>;
