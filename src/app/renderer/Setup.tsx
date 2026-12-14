// The Setup screen: one row per tool ARIADNE runs as you (claude, git, gh, twg), each with a tick or what's missing in
// words, and one button for the next thing. Install and Sign in open the tool's own command in a Windows Terminal tab;
// the row ticks once the tool reports it is done. ARIADNE never sees a password or a token: each tool keeps its own.

import { useState } from 'react';
import type { SignInHold, ToolName } from '../../core/signin.js';
import type { DestinationStatus } from '../../runner/destinations.js';
import type { SetupRow } from '../../runner/setup.js';
import { type SetupButton, BUTTON_LABELS, IS_THIS_YOU, holdButton, reportingLines, rowViewOf } from '../setup.js';
import type { WorkLoopApi } from '../api.js';
import { useApi } from './apiContext.js';

/** Runs one row's button: Install, Sign in, or Check again. Returns why not, or null. */
function press(api: WorkLoopApi, tool: ToolName, button: SetupButton): Promise<string | null> {
  if (button === 'install') return api.setupInstall(tool);
  if (button === 'sign-in') return api.setupSignIn(tool);
  return api.setupCheck(tool).then(() => null);
}

export function Setup({
  rows,
  back,
  loginItem = null,
  destinations = [],
}: {
  rows: SetupRow[];
  back: () => void;
  loginItem?: boolean | null;
  /** Where ARIADNE reports (`AppState.banner.destinations`): a destination with no key in Credential Manager says so here. */
  destinations?: DestinationStatus[];
}) {
  const api = useApi();
  const [said, setSaid] = useState<Partial<Record<ToolName, string>>>({});
  const [busy, setBusy] = useState<ToolName | 'all' | null>(null);

  const run = async (tool: ToolName, button: SetupButton): Promise<void> => {
    setBusy(tool);
    const why = await press(api, tool, button).catch((err: unknown) => (err instanceof Error ? err.message : String(err)));
    setBusy(null);
    setSaid((s) => ({ ...s, [tool]: why ?? undefined }));
  };
  const checkAll = async (): Promise<void> => {
    setBusy('all');
    setSaid({});
    await api.setupCheck(null).catch(() => {});
    setBusy(null);
  };

  return (
    <main className="page setup">
      <p>
        <button type="button" className="link" onClick={back}>
          ← Back
        </button>
      </p>
      <h1>Setup</h1>
      <p className="muted">
        ARIADNE runs every step and Jira call as you, through these tools and their own sign-ins. It only asks each tool whether it is signed in, and as
        whom: it never asks for, sees or keeps a password or a token. It keeps only the account you say Yes to (its name and id).
      </p>
      <p>
        <button type="button" disabled={busy !== null} onClick={() => void checkAll()}>
          {busy === 'all' ? 'Checking…' : 'Check all'}
        </button>
      </p>
      <ul className="setup-rows">
        {rows.map((row) => {
          const v = rowViewOf(row);
          return (
            <li key={row.tool} className={`setup-row ${v.ticked ? 'ticked' : 'needs'}`}>
              <span className="setup-mark" aria-label={v.ticked ? 'done' : 'needs you'}>
                {v.ticked ? '✓' : '!'}
              </span>
              <span className="setup-text">
                <strong>{v.label}</strong>
                <span>{v.checking ? 'Checking…' : v.words}</span>
                {v.note && <span className="muted small">{v.note}</span>}
                {v.ask && v.askId && (
                  <span className="setup-ask">
                    <strong>{IS_THIS_YOU}</strong> <AccountButtons tool={row.tool} id={v.askId} disabled={busy !== null || v.checking} />
                  </span>
                )}
                {said[row.tool] && <span className="error">{said[row.tool]}</span>}
              </span>
              {v.button && (
                <button
                  type="button"
                  className={v.button === 'recheck' ? '' : 'primary'}
                  disabled={busy !== null || v.checking}
                  onClick={() => void run(row.tool, v.button as SetupButton)}
                >
                  {v.buttonLabel}
                </button>
              )}
            </li>
          );
        })}
      </ul>
      {reportingLines(destinations).length > 0 && (
        <section className="setup-reporting" aria-label="Reporting">
          <h2>Reporting</h2>
          {reportingLines(destinations).map((line) => (
            <p key={line} className="error">
              {line}
            </p>
          ))}
          <p className="muted small">ARIADNE reads it again on each report round: once the key is in Credential Manager, reporting starts by itself.</p>
        </section>
      )}
      {loginItem !== null && <LoginSwitch on={loginItem} />}
    </main>
  );
}

/**
 * "Start ARIADNE when I sign in to Windows": an installed copy's switch, on after a fresh install. It is Windows' own
 * setting (the Run value), so an update leaves it as it is.
 */
function LoginSwitch({ on }: { on: boolean }) {
  const api = useApi();
  const [said, setSaid] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const flip = async (next: boolean): Promise<void> => {
    if (!api.setLoginItem) return;
    setBusy(true);
    const why = await api.setLoginItem(next).catch((err: unknown) => (err instanceof Error ? err.message : String(err)));
    setBusy(false);
    setSaid(why);
  };
  return (
    <p className="setup-login">
      <label>
        <input type="checkbox" checked={on} disabled={busy} onChange={(e) => void flip(e.target.checked)} /> Start ARIADNE when I sign in to Windows
      </label>
      {said && <span className="error"> {said}</span>}
    </p>
  );
}

/**
 * "Is this you?"'s answers, on a Setup row and on Waiting on you's changed sign-in: Yes records the account shown
 * (`id`), Switch account opens the tool's own sign-out and sign-in in a tab.
 */
export function AccountButtons({ tool, id, disabled = false }: { tool: ToolName; id: string; disabled?: boolean }) {
  const api = useApi();
  const [said, setSaid] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const run = async (call: () => Promise<string | null>, done: string | null): Promise<void> => {
    setBusy(true);
    const why = await call().catch((err: unknown) => (err instanceof Error ? err.message : String(err)));
    setBusy(false);
    setSaid(why ?? done);
  };
  return (
    <>
      <button type="button" className="primary" disabled={disabled || busy} onClick={() => void run(() => api.setupConfirm(tool, id), null)}>
        Yes
      </button>
      <button
        type="button"
        disabled={disabled || busy}
        onClick={() => void run(() => api.setupSwitch(tool), `A Switch ${tool} account tab has opened: sign out and in there, and this row asks again.`)}
      >
        Switch account
      </button>
      {said && <span className="muted small">{said}</span>}
    </>
  );
}

/** A sign-in card's button (Waiting on you, the job screen, Up next): Sign in, or Install for a tool that isn't there. */
export function SignInButton({ hold }: { hold: SignInHold }) {
  const api = useApi();
  const [said, setSaid] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const button = holdButton(hold);
  const click = async (): Promise<void> => {
    setBusy(true);
    const why = await press(api, hold.tool, button).catch((err: unknown) => (err instanceof Error ? err.message : String(err)));
    setBusy(false);
    setSaid(why ?? `A ${button === 'install' ? 'Install' : 'Sign in to'} ${hold.tool} tab has opened: finish there, and this carries on by itself.`);
  };
  return (
    <>
      <button type="button" className="primary" disabled={busy} onClick={() => void click()}>
        {BUTTON_LABELS[button]}
      </button>
      {said && <p className="muted small">{said}</p>}
    </>
  );
}
