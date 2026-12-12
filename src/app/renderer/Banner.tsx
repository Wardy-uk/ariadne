// The banner under the header, on every screen: one chip per live job, its pipeline drawn as dots. Click opens the job.

import type { Job } from '../../core/job.js';
import { bannerOf } from '../banner.js';

export function Banner({ jobs, now, open }: { jobs: Job[]; now: number; open: (id: string) => void }) {
  const view = bannerOf(jobs, now);
  return (
    <nav className="banner" aria-label="Jobs at a glance">
      {view.note !== null ? (
        <span className="banner-note">{view.note}</span>
      ) : (
        view.chips.map((chip) => (
          <button key={chip.id} type="button" className={`chip ${chip.state}`} title={chip.tooltip} aria-label={chip.label} onClick={() => open(chip.id)}>
            <span className="chip-title">{chip.title}</span>
            <span className="dots" aria-hidden="true">
              {Array.from({ length: chip.stageCount }, (_, i) => (
                <span key={i} className={`dot ${i < chip.stageIndex ? 'passed' : i === chip.stageIndex ? 'current' : 'later'}`} />
              ))}
            </span>
          </button>
        ))
      )}
    </nav>
  );
}
