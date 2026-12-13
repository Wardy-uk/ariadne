// Types for installer-smoke-lib.mjs, so the TypeScript tests can import it (tsconfig has no allowJs).

export const INSTALLED_FILES: string[];
export const NEVER_INSTALLED: string[];
export const UNINSTALLER: string;

export interface SmokeTools {
  run(file: string, args: string[], env?: Record<string, string>): Promise<number>;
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
