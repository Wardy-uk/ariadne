// The About screen: what ARIADNE stands for, the story behind the name, and the app's version and the claude it runs.

import { useEffect, useState } from 'react';
import { ABOUT, claudeLine } from '../about.js';
import type { AboutInfo } from '../api.js';
import { useApi } from './apiContext.js';

export function About({ back }: { back: () => void }) {
  const api = useApi();
  const [info, setInfo] = useState<AboutInfo | null>(null);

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
      <h1>{ABOUT.title}</h1>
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
    </main>
  );
}
