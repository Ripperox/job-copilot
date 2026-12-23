import { useEffect, useState } from 'react'

// The run controls, and the minute they cost you.
//
// A fetch reads every job source and then scores each new posting;
// 60–90 seconds is normal. The API answers exactly once, at the end, so there is
// no honest way to show a percentage — inventing one would be a lie that gets
// caught every time it stalls at 80%. What we can be truthful about is: how long
// this usually takes (said BEFORE you commit to it), how long it has actually
// been running, which two things the server is doing, and that the silence is
// expected. That is enough to stop it reading as frozen.
//
// The seconds tick inside this component on purpose: the parent never re-renders
// on the timer, so the job list stays interactive while a run is in flight.

export type RunPhase = 'idle' | 'fetching' | 'rescoring'

export function formatElapsed(totalSeconds: number): string {
  const m = Math.floor(totalSeconds / 60)
  const s = totalSeconds % 60
  return `${m}:${String(s).padStart(2, '0')}`
}

const STEPS: Record<'fetching' | 'rescoring', string[]> = {
  fetching: [
    'Reading every job source for new postings',
    'Ranking each new posting by keyword, then handing the best to the model',
  ],
  rescoring: ['The model is reading your best matches and writing a verdict for each'],
}

// Said out loud so a long wait never looks like a hang. Thresholds describe our
// own request — never a guess at which stage the server is on.
function reassurance(phase: 'fetching' | 'rescoring', secs: number): string {
  if (phase === 'rescoring') {
    return 'New scores appear as they land, so you can start reading now. A free key works through roughly 12 to 24 jobs a minute, and this carries on if you close the tab.'
  }
  if (secs > 180) {
    return 'This is unusually slow, but the request is still open. Leave the tab in the background — it will either land or tell you it failed.'
  }
  if (secs > 90) {
    return 'Taking longer than usual. Still connected and still running; a big batch of new postings can take a few minutes to score.'
  }
  return 'The server answers once, at the end, so nothing will move until it lands. Usually about a minute.'
}

export default function DashRunPanel({
  phase,
  layout,
  canRescore,
  rescore,
  onFetch,
  onRescore,
}: {
  phase: RunPhase
  /** 'rail' — boxed, stacked, for the career-pages sidebar. 'bar' — inline, for the job-boards console. */
  layout: 'rail' | 'bar'
  canRescore: boolean
  /** Live server-side rescore progress, when one is running. Turns the
   *  indeterminate bar into a real one — a rescore is the only operation here
   *  that reports how far along it is, because it is the only one long enough
   *  to need to. */
  rescore?: { total: number; done: number } | null
  onFetch: () => void
  onRescore: () => void
}) {
  const [secs, setSecs] = useState(0)

  useEffect(() => {
    if (phase === 'idle') {
      setSecs(0)
      return
    }
    const startedAt = Date.now()
    setSecs(0)
    const id = window.setInterval(() => {
      setSecs(Math.round((Date.now() - startedAt) / 1000))
    }, 1000)
    return () => window.clearInterval(id)
  }, [phase])

  const running = phase !== 'idle'

  // Only a rescore knows its own size. Everything else stays indeterminate
  // rather than inventing a percentage that would stall at 80% and get caught.
  const pct =
    rescore && rescore.total > 0
      ? Math.min(100, Math.round((rescore.done / rescore.total) * 100))
      : null

  return (
    <section
      className={`dsh-run is-${layout}${running ? ' is-running' : ''}`}
      aria-label="Fetch and score"
    >
      <div className="dsh-run-acts">
        <button
          type="button"
          className="dsh-cta"
          onClick={onFetch}
          disabled={running}
        >
          {phase === 'fetching' ? 'Fetching…' : 'Fetch & score jobs'}
        </button>
        <button
          type="button"
          className="dsh-btn"
          onClick={onRescore}
          disabled={running || !canRescore}
          title="Score the jobs you already have against your current profile — worth doing after editing your profile or adding an API key"
        >
          {phase === 'rescoring' ? 'Re-scoring…' : 'Re-score'}
        </button>
      </div>

      {!running && (
        <p className="dsh-run-note">
          Reads every source, then scores what’s new.{' '}
          <strong>About a minute</strong> — you can keep working while it runs.
        </p>
      )}

      {running && (
        <div className="dsh-prog">
          <div className="dsh-prog-head">
            <span className="live-dot" aria-hidden="true" />
            <span className="dsh-prog-t">
              {phase === 'fetching' ? 'Fetching and scoring' : 'Reading your best matches'}
            </span>
            <span className="dsh-prog-time" aria-hidden="true">
              {formatElapsed(secs)} elapsed
            </span>
          </div>

          <div
            className={`dsh-bar${pct === null ? '' : ' is-known'}`}
            role="progressbar"
            aria-valuenow={pct ?? undefined}
            aria-valuemin={pct === null ? undefined : 0}
            aria-valuemax={pct === null ? undefined : 100}
            aria-label={
              phase === 'fetching'
                ? 'Fetching and scoring jobs'
                : 'Re-scoring jobs'
            }
          >
            <i aria-hidden="true" style={pct === null ? undefined : { width: `${pct}%` }} />
          </div>

          {pct !== null && rescore && (
            <p className="dsh-prog-count">
              <span className="u-num">{rescore.done.toLocaleString()}</span> of{' '}
              <span className="u-num">{rescore.total.toLocaleString()}</span> scored
            </p>
          )}

          <ol className="dsh-steps">
            {STEPS[phase].map((step, i) => (
              <li className="dsh-step" key={step}>
                <span className="dsh-step-i" aria-hidden="true">
                  {i + 1}
                </span>
                {step}
              </li>
            ))}
          </ol>

          <p className="dsh-prog-say" role="status">
            {reassurance(phase, secs)}
          </p>
        </div>
      )}
    </section>
  )
}
