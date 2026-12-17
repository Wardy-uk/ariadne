// Cost: where the runs' tokens and API-equivalent cost go, over a period; and one job's cost table. Every figure comes
// from src/core/cost.ts, worked out from the step runs already stored: this only draws it. API-equivalent means Claude's
// list-price estimate; on a claude.ai seat it is not a bill.

import { useEffect, useState } from 'react';
import {
  API_EQUIVALENT,
  type CostRow,
  type CostView,
  PERIODS,
  PERIOD_LABEL,
  PRICING_NOTE,
  type Period,
  REVIEW_NOTE,
  REWORK_DEFINITION,
  TOO_FEW_TEXT,
  type Rate,
  type Stat,
  WINDOW_NOTE,
  costJobOf,
  dur,
  jobCostView,
  pct,
  tokens,
  usd,
} from '../../core/cost.js';
import type { Job } from '../../core/job.js';
import type { StepRun } from '../../store/store.js';
import type { UsageView } from '../banner.js';
import { useApi } from './apiContext.js';

const dash = (s: string | null): string => s ?? '-';
const rateText = (r: Rate | null, tooFew: boolean): string => (r === null ? '-' : tooFew ? TOO_FEW_TEXT : `${pct(r.pct)} (${r.count} of ${r.of})`);
const statText = (s: Stat): string =>
  s.n === 0 ? `none${s.excluded > 0 ? ` (${s.excluded} incomplete)` : ''}` : `avg ${usd(s.average)}, median ${usd(s.median)} (${s.n} job${s.n === 1 ? '' : 's'}${s.excluded > 0 ? `, ${s.excluded} incomplete left out` : ''})`;
const pctStat = (s: Stat): string => (s.n === 0 ? 'no figure' : `avg ${pct(s.average)}, median ${pct(s.median)} (${s.n} job${s.n === 1 ? '' : 's'})`);

function Row({ r }: { r: CostRow }) {
  const label = r.kind === 'subtotal' ? `${r.stage} subtotal (${r.runs} runs)` : r.stage;
  return (
    <tr className={`cost-${r.kind}`}>
      <td>{label}</td>
      <td>{dash(r.model)}</td>
      <td>{dash(r.effort)}</td>
      <td>
        {tokens(r.tokensIn)} / {tokens(r.tokensOut)} / {tokens(r.tokensCache)}
      </td>
      <td>
        {usd(r.costUsd)}
        {r.incomplete && r.kind !== 'run' && ' (incomplete)'}
        {r.incomplete && r.kind === 'run' && ' (no cost recorded)'}
      </td>
      <td>{dur(r.durationMs)}</td>
    </tr>
  );
}

/** The job screen's Cost section: one row per stage run, a subtotal where a stage ran more than once, and the total. */
export function JobCost({ job, runs }: { job: Job; runs: StepRun[] }) {
  const v = jobCostView(costJobOf(job), runs);
  const c = v.cost;
  const status = c.delivered === 'merged' ? 'delivered' : c.delivered === 'answered' ? 'no code to deliver (answered or planned)' : 'not delivered (cost so far)';
  return (
    <section aria-labelledby="cost-h" className="panel cost">
      <h2 id="cost-h">Cost</h2>
      <p className="meta" title={API_EQUIVALENT}>
        {API_EQUIVALENT}
      </p>
      {v.table.rows.length === 0 ? (
        <p className="muted">No runs yet.</p>
      ) : (
        <table className="cost-table">
          <thead>
            <tr>
              <th>Stage</th>
              <th>Model</th>
              <th>Effort</th>
              <th>Tokens in / out / cache</th>
              <th>API-equivalent cost</th>
              <th>Duration</th>
            </tr>
          </thead>
          <tbody>
            {v.table.rows.map((r) => (
              <Row key={`${r.kind}-${r.stage}-${r.runId ?? 'all'}`} r={r} />
            ))}
            <Row r={{ ...v.table.total, stage: 'Total' }} />
          </tbody>
        </table>
      )}
      <p>
        Cost to delivered (API-equivalent): <strong>{usd(c.costUsd)}</strong>
        {c.incomplete && ' (incomplete: a run has no cost)'}, {status}
        {c.sendBacks > 0 && `, ${c.sendBacks} send-back re-run${c.sendBacks === 1 ? '' : 's'}`}.
      </p>
      <p>
        Rework: {v.rework.percent === null ? `no figure (${v.rework.why ?? 'none'})` : `${pct(v.rework.percent)} of the first build`}. <span className="muted">{REWORK_DEFINITION}</span>
      </p>
    </section>
  );
}

/** The Cost screen: four answers over a period, then cost to delivered and rework. */
export function CostScreen({ usage, version = 0, initial }: { usage: UsageView | null; version?: number; initial?: CostView }) {
  const api = useApi();
  const [period, setPeriod] = useState<Period>(initial?.period ?? '7d');
  const [view, setView] = useState<CostView | null>(initial ?? null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    if (!api.costView) {
      setError('This host does not provide the cost figures.');
      return;
    }
    api.costView(period).then(
      (v) => live && setView(v),
      (e: unknown) => live && setError(e instanceof Error ? e.message : String(e)),
    );
    return () => {
      live = false;
    };
  }, [period, version]);

  if (error) return <p className="page notice">{error}</p>;
  if (!view) return <p className="page">Loading…</p>;
  const s = view.summary;
  const p = view.projection;
  const d = view.delivered;
  const r = view.rework;
  return (
    <main className="page cost-screen">
      <h2>Cost</h2>
      <p className="meta">{API_EQUIVALENT}. Recorded from each step run's result; nothing here asks a session for a figure.</p>
      <div className="cost-period" role="group" aria-label="Period">
        {PERIODS.map((x) => (
          <button key={x} type="button" className="nav" aria-pressed={x === period} aria-current={x === period ? 'true' : undefined} onClick={() => setPeriod(x)}>
            {PERIOD_LABEL[x]}
          </button>
        ))}
      </div>

      <section className="panel" aria-labelledby="cost-stages-h">
        <h3 id="cost-stages-h">Where the spend goes</h3>
        <p>
          {PERIOD_LABEL[view.period]}: <strong>{usd(s.totalCostUsd)}</strong> API-equivalent, {tokens(s.totalTokens)} tokens, {s.runs} runs
          {s.noCostRuns > 0 && ` (${s.noCostRuns} with no cost recorded: incomplete)`}
          {s.noTokenRuns > 0 && ` (${s.noTokenRuns} with no tokens recorded)`}
        </p>
        {s.stages.length === 0 ? (
          <p className="muted">No runs in this period.</p>
        ) : (
          <table className="cost-table">
            <thead>
              <tr>
                <th>Stage</th>
                <th>Runs</th>
                <th>Tokens</th>
                <th>Share of tokens</th>
                <th>API-equivalent cost</th>
                <th>Share of cost</th>
              </tr>
            </thead>
            <tbody>
              {s.stages.map((x) => (
                <tr key={x.stage}>
                  <td>{x.stage}</td>
                  <td>{x.runs}</td>
                  <td>{tokens(x.tokens)}</td>
                  <td>{pct(x.tokenShare)}</td>
                  <td>{usd(x.costUsd)}</td>
                  <td>{pct(x.costShare)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        <p>
          Usage windows: {usage === null ? 'not read yet (a step sends one when it starts)' : usage.bars.map((b) => b.text).join(' · ')}. <span className="muted">Session is the five-hour window and Week the seven-day one. {WINDOW_NOTE}</span>
        </p>
      </section>

      <section className="panel" aria-labelledby="cost-effort-h">
        <h3 id="cost-effort-h">High vs medium effort</h3>
        {view.groups.length === 0 ? (
          <p className="muted">No runs in this period.</p>
        ) : (
          <table className="cost-table">
            <thead>
              <tr>
                <th>Stage</th>
                <th>Model</th>
                <th>Effort</th>
                <th>Runs</th>
                <th>Avg tokens</th>
                <th>Avg API-equivalent cost</th>
                <th>Avg duration</th>
                <th>Fix followed</th>
                <th>Sent back</th>
                <th>Review raised findings</th>
                <th>Failed</th>
              </tr>
            </thead>
            <tbody>
              {view.groups.map((g) => (
                <tr key={`${g.stage}|${g.model}|${g.effort}`}>
                  <td>{g.stage}</td>
                  <td>{g.model}</td>
                  <td>{g.effort}</td>
                  <td>{g.runs}</td>
                  <td>
                    {tokens(g.avgTokens)} <span className="muted">({g.tokenRuns} runs)</span>
                  </td>
                  <td>
                    {usd(g.avgCostUsd)} <span className="muted">({g.costRuns} runs)</span>
                  </td>
                  <td>{dur(g.avgDurationMs)}</td>
                  <td>{rateText(g.fixFollowed, g.tooFew)}</td>
                  <td>{rateText(g.rerun, g.tooFew)}</td>
                  <td>{rateText(g.findings, g.tooFew)}</td>
                  <td>{rateText(g.failed, g.tooFew)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>

      <section className="panel" aria-labelledby="cost-review-h">
        <h3 id="cost-review-h">Do Opus reviews pay?</h3>
        {view.review.nothingToCompare !== null ? (
          <p>{view.review.nothingToCompare}</p>
        ) : (
          <>
            <table className="cost-table">
              <thead>
                <tr>
                  <th>Review model</th>
                  <th>Jobs</th>
                  <th>Avg review cost</th>
                  <th>Avg fix rounds</th>
                  <th>Avg fix cost</th>
                  <th>Avg build tokens (size)</th>
                </tr>
              </thead>
              <tbody>
                {view.review.byModel.map((m) => (
                  <tr key={m.model}>
                    <td>{m.model}</td>
                    <td>{m.jobs}</td>
                    <td>{usd(m.avgReviewUsd)}</td>
                    <td>{m.avgFixRounds.toFixed(1)}</td>
                    <td>{usd(m.avgFixUsd)}</td>
                    <td>{tokens(m.avgBuildTokens)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            <table className="cost-table">
              <thead>
                <tr>
                  <th>Job</th>
                  <th>Review model</th>
                  <th>Review cost</th>
                  <th>Fix rounds</th>
                  <th>Fix cost</th>
                  <th>Sent back</th>
                  <th>Build tokens (size)</th>
                </tr>
              </thead>
              <tbody>
                {view.review.rows.map((x) => (
                  <tr key={x.jobId}>
                    <td>{x.jobId}</td>
                    <td>{x.reviewModel}</td>
                    <td>{usd(x.reviewUsd)}</td>
                    <td>{x.fixRounds}</td>
                    <td>{usd(x.fixUsd)}</td>
                    <td>{x.sentBack ? 'yes' : 'no'}</td>
                    <td>{tokens(x.buildTokens)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            <p className="muted">{REVIEW_NOTE}</p>
          </>
        )}
      </section>

      <section className="panel" aria-labelledby="cost-api-h">
        <h3 id="cost-api-h">On API pricing</h3>
        <p>
          This period: <strong>{usd(s.totalCostUsd)}</strong>. Per day: {s.perDay.map((x) => `${x.day} ${usd(x.costUsd)}`).join(' · ') || '-'}. Per week: {s.perWeek.map((x) => `from ${x.week} ${usd(x.costUsd)}`).join(' · ') || '-'}.
        </p>
        <p>
          Projected 30 days (estimate): <strong>{usd(p.projected30Usd)}</strong>
          {p.projected30Usd !== null && ` = ${usd(p.dailyAverageUsd)} a day over the last ${p.daysUsed} day${p.daysUsed === 1 ? '' : 's'} × 30`}.
        </p>
        <p className="muted">{PRICING_NOTE}</p>
      </section>

      <section className="panel" aria-labelledby="cost-delivered-h">
        <h3 id="cost-delivered-h">Cost to delivered</h3>
        <p>
          All jobs, all time: {usd(d.totalUsd)} spent (API-equivalent); {usd(d.undeliveredUsd)} on jobs never delivered, <strong>{pct(d.undeliveredShare)}</strong> of spend.
          {d.incomplete && ' Some runs have no cost recorded, so these are incomplete.'}
        </p>
        <ul>
          {PERIODS.map((x) => (
            <li key={x}>
              {PERIOD_LABEL[x]}: {statText(d.byPeriod[x])}
            </li>
          ))}
          {d.byProject.map((x) => (
            <li key={x.project}>
              Project {x.project}: {statText(x.stat)}
            </li>
          ))}
        </ul>
      </section>

      <section className="panel" aria-labelledby="cost-rework-h">
        <h3 id="cost-rework-h">Rework</h3>
        <p className="muted">{REWORK_DEFINITION}</p>
        <ul>
          <li>
            All jobs: {pctStat(r.overall)}
            {r.overall.excluded > 0 && ` (${r.overall.excluded} without a figure)`}
          </li>
          {r.byBuild.map((g) => (
            <li key={`b-${g.key}`}>
              Build on {g.key}: {pctStat(g.stat)}
            </li>
          ))}
          {r.byReview.map((g) => (
            <li key={`r-${g.key}`}>
              Review on {g.key}: {pctStat(g.stat)}
            </li>
          ))}
        </ul>
      </section>
    </main>
  );
}
