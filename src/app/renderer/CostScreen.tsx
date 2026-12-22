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
  README_REFERENCE,
  REVIEW_NOTE,
  REWORK_DEFINITION,
  RISK_NOTE,
  TOO_FEW_TEXT,
  type Rate,
  type Stat,
  WINDOW_NOTE,
  costJobOf,
  dur,
  jobCostView,
  pct,
  riskJobLines,
  tokens,
  usd,
} from '../../core/cost.js';
import { AVOIDABLE_AT, type FrictionView, NOT_RECORDED } from '../../core/friction.js';
import type { Job } from '../../core/job.js';
import type { StepRun } from '../../store/store.js';
import type { CostScreenView } from '../api.js';
import type { UsageView } from '../banner.js';
import { useApi } from './apiContext.js';

const TOO_FEW_TEXT_JOBS = 'too few jobs to tell';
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
      {riskJobLines(c).map((line) => (
        <p key={line} className={line.startsWith('  ') ? 'muted' : undefined}>
          {line.trim()}
        </p>
      ))}
      <p>
        Rework: {v.rework.percent === null ? `no figure (${v.rework.why ?? 'none'})` : `${pct(v.rework.percent)} of the first build`}. <span className="muted">{REWORK_DEFINITION}</span>
      </p>
    </section>
  );
}

/** The Cost screen: four answers over a period, then cost to delivered and rework. */
export function CostScreen({ usage, version = 0, initial }: { usage: UsageView | null; version?: number; initial?: CostScreenView }) {
  const api = useApi();
  const [period, setPeriod] = useState<Period>(initial?.period ?? '7d');
  const [view, setView] = useState<CostScreenView | null>(initial ?? null);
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
          {d.byLane.map((l) => (
            <li key={`lane-${l.lane}`}>
              {l.lane === 'lean' ? 'Lean' : 'Full'} jobs: {statText(l.stat)}; {l.fixRunsPerJob.toFixed(1)} fix runs and {l.sendBacksPerJob.toFixed(1)} send-backs a job
              {l.tooFew && ` (${TOO_FEW_TEXT_JOBS})`}
            </li>
          ))}
        </ul>
      </section>

      <section className="panel" aria-labelledby="cost-risk-h">
        <h3 id="cost-risk-h">Low risk against normal</h3>
        <p className="muted">{RISK_NOTE}</p>
        <table className="cost-table">
          <thead>
            <tr>
              <th>Tier</th>
              <th>Merged jobs</th>
              <th>Review cost</th>
              <th>Review time</th>
              <th>Findings</th>
              <th>Fix rounds</th>
              <th>Send-backs</th>
              <th>Reopened</th>
            </tr>
          </thead>
          <tbody>
            {d.byRisk.tiers.map((t) => (
              <tr key={`risk-${t.tier}`}>
                <td>{t.tier === 'low' ? 'Low risk' : 'Normal risk'}</td>
                <td>
                  {t.jobs}
                  {t.tooFew && ` (${TOO_FEW_TEXT_JOBS})`}
                </td>
                <td>{t.reviewCost.n === 0 ? '-' : `avg ${usd(t.reviewCost.average)}, median ${usd(t.reviewCost.median)} (${t.reviewCost.n})`}</td>
                <td>{dur(t.avgReviewMs)}</td>
                <td>{t.jobs === 0 ? '-' : `${t.findingsPerJob?.toFixed(1)} a job`}</td>
                <td>{t.jobs === 0 ? '-' : `${t.fixRoundsPerJob?.toFixed(1)} a job`}</td>
                <td>{t.jobs === 0 ? '-' : `${t.sendBacksPerJob?.toFixed(1)} a job`}</td>
                <td>{t.jobs === 0 ? '-' : `${t.reopenedPerJob?.toFixed(1)} a job`}</td>
              </tr>
            ))}
          </tbody>
        </table>
        {d.byRisk.untiered > 0 && (
          <p className="muted">
            {d.byRisk.untiered} merged job{d.byRisk.untiered === 1 ? '' : 's'} with no tier (built before the tier, or never built) left out.
          </p>
        )}
        <p className="muted">{README_REFERENCE}</p>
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

      {view.friction && <FrictionSection f={view.friction} />}
    </main>
  );
}

const secs = (ms: number | null): string => (ms === null ? '-' : ms < 60_000 ? `${Math.round(ms / 1000)} s` : `${(ms / 60_000).toFixed(1)} min`);

/**
 * Guardrail friction (src/core/friction.ts, from the same stored rows as the rest of this screen): cards raised by kind,
 * how many were approved with no change and how long they waited, the cards worth a rule (suggested, never applied), what
 * the safety check costs, and whether it costs more than the cards it saved. A kind nothing stores says "not recorded".
 */
export function FrictionSection({ f }: { f: FrictionView }) {
  const t = f.totals;
  const c = f.checks;
  return (
    <section className="panel friction" aria-labelledby="cost-friction-h">
      <h3 id="cost-friction-h">Guardrail friction</h3>
      <p className="meta">{f.label}. {PERIOD_LABEL[f.period]}. Read from what ARIADNE already stores; it only reports and suggests.</p>
      <table className="cost-table">
        <thead>
          <tr>
            <th>Card kind</th>
            <th>Raised</th>
            <th>Median wait, raised to answered</th>
          </tr>
        </thead>
        <tbody>
          {f.kinds.map((k) => (
            <tr key={k.kind}>
              <td>{k.label}</td>
              <td>{k.count === null ? NOT_RECORDED : k.count}</td>
              <td>{k.waitRecorded ? `${secs(k.medianWaitMs)} (${k.waitN} answered)` : NOT_RECORDED}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <p>
        Approved with no change:{' '}
        <strong>{f.shares.unchangedShare === null ? 'no answered cards' : pct(f.shares.unchangedShare)}</strong>
        {f.shares.unchangedShare !== null && ` (${f.shares.unchangedYes} of ${f.shares.answered} answered cards)`}.
      </p>
      <p>
        Pauses {t.pauses} · budget hits {t.budgetHits} · send-backs {t.sendBacks} · review rounds that raised findings {t.reviewRoundsWithFindings} · rework{' '}
        {pctStat(t.reworkPercent)} · reopened after merge {NOT_RECORDED}.
      </p>
      {f.jobs.length > 0 && (
        <table className="cost-table">
          <thead>
            <tr>
              <th>Job</th>
              <th>Tool cards</th>
              <th>Size exceptions</th>
              <th>Unchanged yes</th>
              <th>Pauses</th>
              <th>Budget hits</th>
              <th>Send-backs</th>
              <th>Rework</th>
            </tr>
          </thead>
          <tbody>
            {f.jobs.map((j) => (
              <tr key={j.jobId}>
                <td title={j.title ?? ''}>{j.jobId}</td>
                <td>{j.cards['tool-approval'] ?? NOT_RECORDED}</td>
                <td>{j.cards['size-exception'] ?? NOT_RECORDED}</td>
                <td>{pct(j.unchangedShare)}</td>
                <td>{j.pauses}</td>
                <td>{j.budgetHits}</td>
                <td>{j.sendBacks}</td>
                <td>{pct(j.reworkPercent)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}

      <h4>Cards that could be a rule</h4>
      <p className="muted">
        The same command approved unchanged {AVOIDABLE_AT} or more times in one repo. These are suggestions: ARIADNE never adds a rule by itself.
      </p>
      {f.avoidable.length === 0 ? (
        <p className="muted">None.</p>
      ) : (
        <ul className="avoidable">
          {f.avoidable.map((a) => (
            <li key={`${a.repo}|${a.tool}|${a.command}`}>
              <strong>{a.count} ×</strong> <code>{a.command}</code> <span className="muted">in {a.repo}</span>
              <br />
              <span className="muted">{a.suggestion}</span>
            </li>
          ))}
        </ul>
      )}

      <h4>The safety check's cost</h4>
      <p>
        {c.count} check{c.count === 1 ? '' : 's'} · total {c.incomplete ? 'at least ' : ''}
        <strong>{usd(c.totalUsd)}</strong> API-equivalent{c.incomplete && ` (${c.costlessChecks} reported no cost)`} · {pct(c.shareOfSpend)} of all spend · {c.savedCards}{' '}
        saved a card ({pct(c.savedShare)}).
      </p>
      {f.checksVerdict ? <p className="error">{f.checksVerdict}</p> : <p className="muted">The cards saved are worth about {usd(c.savedValueUsd)} ({f.cardValueNote}).</p>}
    </section>
  );
}
