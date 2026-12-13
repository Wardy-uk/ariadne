// ARIADNE's own update, where the engineer sees it: on the banner once one is ready ("ARIADNE 0.2.0 is ready ·
// Restart to install"), while Restart to install waits for running steps, and after an install that didn't take (Try
// again, Open log). About shows the same with the source and Check now.

import { useState } from 'react';
import { type UpdateView, canRestartToInstall, updateLine } from '../../core/appupdate.js';
import { useApi } from './apiContext.js';

export function UpdateNote({ update, compact = false }: { update: UpdateView; compact?: boolean }) {
  const api = useApi();
  const [said, setSaid] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const state = update.state;
  const run = async (call: (() => Promise<string | null>) | undefined): Promise<void> => {
    if (!call) return;
    setBusy(true);
    const why = await call().catch((err: unknown) => (err instanceof Error ? err.message : String(err)));
    setBusy(false);
    setSaid(why);
  };
  const restart = canRestartToInstall(state);
  return (
    <span className={`update-note ${state.kind}${compact ? ' compact' : ''}`} role="status">
      {updateLine(state)}
      {restart && (
        <button
          type="button"
          className="primary"
          disabled={busy}
          title="Waits for any running step to finish, then closes ARIADNE, installs the update and starts it again"
          onClick={() => void run(api.updateRestart)}
        >
          {state.kind === 'install-failed' ? 'Try again' : 'Restart to install'}
        </button>
      )}
      {state.kind === 'install-failed' && (
        <button type="button" disabled={busy} onClick={() => void run(api.openUpdateLog)}>
          Open log
        </button>
      )}
      {said && <span className="error">{said}</span>}
    </span>
  );
}
