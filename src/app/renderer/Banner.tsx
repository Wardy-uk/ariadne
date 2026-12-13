// The banner under the header, on every screen: is everything running? The health light (click: What's happening),
// one chip per live job with its step, time and live dot (click: the job), and the usage limits at the right.

import type { Job } from '../../core/job.js';
import type { BannerData } from '../api.js';
import { USAGE_NOT_READ, bannerOf } from '../banner.js';

export function Banner({
  jobs,
  data,
  now,
  open,
  openHappening,
}: {
  jobs: Job[];
  data: BannerData;
  now: number;
  open: (id: string) => void;
  openHappening: () => void;
}) {
  const view = bannerOf({ jobs, ...data, now });
  return (
    <nav className="banner" aria-label="Is everything running?">
      <button type="button" className={`health ${view.health.light}`} title="Open What's happening" onClick={openHappening}>
        <span className={`light ${view.health.light}`} aria-hidden="true" />
        {view.health.text}
      </button>
      <span className="banner-chips">
        {view.chips.map((chip) => (
          <button key={chip.id} type="button" className={`chip ${chip.state}`} title={chip.tooltip} aria-label={chip.label} onClick={() => open(chip.id)}>
            <span className={`live-dot ${chip.life}`} aria-hidden="true" />
            <span className="chip-title">{chip.title}</span>
            <span className="chip-step">{chip.text}</span>
          </button>
        ))}
      </span>
      {view.links.map((link) => (
        <span key={link.name} className="link-note" title={link.tooltip} role="status">
          {link.text}
        </span>
      ))}
      <span className="usage">
        {view.usage === null ? (
          <span className="usage-note">{USAGE_NOT_READ}</span>
        ) : (
          <>
            {view.usage.bars.map((bar) => (
              <span key={bar.key} className={`usage-bar ${bar.light}`} title={bar.text}>
                {bar.label}
                <span className="bar" aria-hidden="true">
                  <span style={{ width: `${Math.min(100, Math.max(0, bar.percent))}%` }} />
                </span>
                {bar.percent}% · resets {bar.resets}
              </span>
            ))}
            <span className="usage-note">as of {view.usage.asOf}</span>
          </>
        )}
      </span>
    </nav>
  );
}
