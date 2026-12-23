// The About screen: what ARIADNE stands for, the story behind the name, and the app's version and the claude it runs.

import { useEffect, useState } from 'react';
import type { UpdateView } from '../../core/appupdate.js';
import { ABOUT, ICONS, claudeLine } from '../about.js';
import type { AboutInfo } from '../api.js';
import { UpdateNote } from './UpdateNote.js';
import { useApi } from './apiContext.js';

export function About({ back, update }: { back: () => void; update?: UpdateView | undefined }) {
  const api = useApi();
  const [info, setInfo] = useState<AboutInfo | null>(null);
  const [checking, setChecking] = useState(false);
  const checkNow = async (): Promise<void> => {
    setChecking(true);
    await api.updateCheck?.().catch(() => {});
    setChecking(false);
  };

  useEffect(() => {
    let live = true;
    void api.about().then((i) => live && setInfo(i));
    return () => {
      live = false;
    };
  }, []);

  return (
    <main className="page about">
      <div>
        <button type="button" className="link" onClick={back}>
          ← My agents
        </button>
      </div>
      <div className="about-head">
        {/* ARIADNE's icon, from the app's own files (dist/app/icons, beside index.html), as the CSP allows. */}
        <img className="about-icon" src={`./icons/${ICONS.about}`} alt="" width={64} height={64} />
        <h1>{ABOUT.title}</h1>
      </div>
      <dl>
        {ABOUT.parts.map((p) => (
          <div key={p.name}>
            <dt>{p.name}</dt>
            <dd>{p.line}</dd>
          </div>
        ))}
      </dl>
      <p className="story">{ABOUT.story}</p>
      {info ? (
        <p className="meta">
          Version {info.version}
          <br />
          {claudeLine(info.claude)}
        </p>
      ) : (
        <p className="meta">Loading…</p>
      )}
      {update && (
        <section className="meta updates" aria-label="Updates">
          <h2>Updates</h2>
          {update.state.kind === 'off' ? (
            <p>This copy runs from a checkout: it updates with npm run update, and never checks for releases.</p>
          ) : (
            <>
              <p>
                From the GitHub releases of <code>{update.source || '(none)'}</code>, through your own gh sign-in. ARIADNE keeps no token.
                {update.sourceError && <span className="error"> {update.sourceError}</span>}
              </p>
              <p>
                <UpdateNote update={update} />
              </p>
              <p className="muted small">
                Last checked {update.checkedAt ? new Date(update.checkedAt).toLocaleString() : 'not yet'}; it checks at startup and every hour.{' '}
                <button type="button" disabled={checking || update.state.kind === 'checking' || update.state.kind === 'downloading'} onClick={() => void checkNow()}>
                  {checking ? 'Checking…' : 'Check now'}
                </button>
              </p>
            </>
          )}
        </section>
      )}
    </main>
  );
}
