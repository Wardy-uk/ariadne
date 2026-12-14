// A key from Windows Credential Manager, read when needed and held in memory only: never written to a file, a log or
// the store. Nick puts it there once with `cmdkey /generic:<target> /user:ariadne /pass` (it asks for the key, so it
// stays out of the shell's history).
//
// No native module: PowerShell's Add-Type declares advapi32's CredRead, run with -EncodedCommand. The script holds no
// value at all; the target name reaches it in an environment variable, and the key comes back on stdout.

import type { Exec } from './exec.js';

/** Reads a generic credential by its target name: the key, or null when there is none. Throws when it can't read. */
export type ReadCredential = (target: string) => Promise<string | null>;

/** The environment variable the script reads the target name from. */
export const TARGET_VAR = 'ARIADNE_CREDENTIAL_TARGET';
/** The script's exit code when no credential has that target name. */
const NOT_FOUND = 3;

/** The PowerShell that reads one generic credential (type 1). The blob cmdkey writes is UTF-16. */
export const CRED_READ_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  'Add-Type -TypeDefinition @"',
  'using System;',
  'using System.Runtime.InteropServices;',
  'public static class AriadneCredRead {',
  '  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]',
  '  public struct CREDENTIAL {',
  '    public int Flags; public int Type; public string TargetName; public string Comment;',
  '    public System.Runtime.InteropServices.ComTypes.FILETIME LastWritten;',
  '    public int CredentialBlobSize; public IntPtr CredentialBlob; public int Persist;',
  '    public int AttributeCount; public IntPtr Attributes; public string TargetAlias; public string UserName;',
  '  }',
  '  [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]',
  '  public static extern bool CredRead(string target, int type, int flags, out IntPtr credential);',
  '  [DllImport("advapi32.dll")]',
  '  public static extern void CredFree(IntPtr credential);',
  '  public static string Read(string target) {',
  '    IntPtr p;',
  '    if (!CredRead(target, 1, 0, out p)) return null;',
  '    try {',
  '      CREDENTIAL c = (CREDENTIAL)Marshal.PtrToStructure(p, typeof(CREDENTIAL));',
  '      if (c.CredentialBlobSize == 0 || c.CredentialBlob == IntPtr.Zero) return "";',
  '      return Marshal.PtrToStringUni(c.CredentialBlob, c.CredentialBlobSize / 2);',
  '    } finally { CredFree(p); }',
  '  }',
  '}',
  '"@',
  `$s = [AriadneCredRead]::Read($env:${TARGET_VAR})`,
  `if ($null -eq $s) { exit ${NOT_FOUND} }`,
  '[Console]::Out.Write($s)',
].join('\n');

/** The command that reads `target`: the program, its arguments and the environment it adds. No key is in any of them. */
export function credentialCommand(target: string): { file: string; args: string[]; env: Record<string, string> } {
  return {
    file: 'powershell.exe',
    args: ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', Buffer.from(CRED_READ_SCRIPT, 'utf16le').toString('base64')],
    env: { [TARGET_VAR]: target },
  };
}

/** A target name Credential Manager takes, as Nick would type it to cmdkey. */
export function isCredentialTarget(target: string): boolean {
  return /^[\w.:/@ -]{1,200}$/.test(target);
}

/** The Credential Manager reader, on the given exec (the real one in the app, a fake in tests). */
export function credentialReader(exec: Exec, env: NodeJS.ProcessEnv = process.env): ReadCredential {
  return async (target) => {
    if (!isCredentialTarget(target)) throw new Error(`"${target}" isn't a Credential Manager name ARIADNE reads`);
    const cmd = credentialCommand(target);
    // stdin closed: PowerShell can otherwise sit on the open pipe, and the read never answers.
    const r = await exec(cmd.file, cmd.args, { env: { ...env, ...cmd.env }, closeStdin: true });
    if (r.code === NOT_FOUND) return null;
    // Never the output in the error: on a half-failed run it could hold the key.
    if (r.code !== 0) throw new Error(`PowerShell couldn't read Credential Manager (exit ${r.code})`);
    const key = r.stdout.replace(/\r?\n$/, '');
    return key === '' ? null : key;
  };
}
