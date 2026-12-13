// Where Browse… opens for a brief: the user's Documents folder (Electron's app.getPath('documents'), which follows a
// OneDrive redirect), a default in code rather than a setting.

/** The Documents folder it is given, when that exists; else null (the picker opens where it likes). */
export function briefsDir(documents: string, exists: (path: string) => boolean): string | null {
  return documents && exists(documents) ? documents : null;
}
