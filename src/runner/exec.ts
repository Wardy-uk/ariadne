import { spawn } from 'node:child_process';

export interface ExecResult {
  code: number;
  stdout: string;
  stderr: string;
}

export interface ExecOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  /** Windows: pass the arguments as written, unquoted, for `cmd /s /c "<line>"`. */
  verbatim?: boolean;
  /** Close the program's stdin at once: PowerShell can wait on an open stdin pipe before it exits. */
  closeStdin?: boolean;
  /** Text written to the program's stdin, which is then closed (`git credential fill` reads its question there). */
  input?: string;
}

export type Exec = (file: string, args: string[], opts?: ExecOptions) => Promise<ExecResult>;

/** Runs a program with an argument array and no shell, so no argument is ever parsed by one. */
export const exec: Exec = (file, args, opts = {}) =>
  new Promise((resolve, reject) => {
    const child = spawn(file, args, {
      cwd: opts.cwd,
      env: opts.env ?? process.env,
      windowsHide: true,
      windowsVerbatimArguments: opts.verbatim === true,
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d: Buffer) => (stdout += d.toString()));
    child.stderr.on('data', (d: Buffer) => (stderr += d.toString()));
    child.on('error', reject);
    child.on('close', (code) => resolve({ code: code ?? -1, stdout, stderr }));
    if (opts.input !== undefined) {
      child.stdin.on('error', () => {});
      child.stdin.end(opts.input);
    } else if (opts.closeStdin === true) child.stdin.end();
  });

/** Like exec, but throws with the command's stderr when it fails. */
export async function run(exec: Exec, file: string, args: string[], cwd?: string): Promise<string> {
  const r = await exec(file, args, cwd === undefined ? {} : { cwd });
  if (r.code !== 0) throw new Error(`${file} ${args[0] ?? ''} failed: ${(r.stderr || r.stdout).trim().slice(0, 500)}`);
  return r.stdout.trim();
}
