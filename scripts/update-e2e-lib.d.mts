// Types for update-e2e-lib.mjs, so the TypeScript tests can import it (tsconfig has no allowJs).

export interface UpdateE2eTools {
  run(file: string, args: string[], env?: Record<string, string>): Promise<{ code: number; stdout: string }>;
  exists(path: string): boolean;
  mkdir(path: string): void;
  write(path: string, text: string): void;
  read(path: string): string;
  copy(from: string, to: string): void;
  sleep(ms: number): Promise<void>;
  say(line: string): void;
  join(...parts: string[]): string;
  ci: boolean;
  tmp: string;
  localAppData: string;
  appData: string;
  /** A built update-cli.mjs for an installed copy that predates it, or null. */
  fallbackCli: string | null;
}
export function runUpdateE2e(tag: string, repo: string, tools: UpdateE2eTools): Promise<number>;
