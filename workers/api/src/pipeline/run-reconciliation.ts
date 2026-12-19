import { MELBOURNE_TIMEZONE } from '../constants'
import { deriveTerminalRunStatus, loadRunInvariantSummary, type SummaryTotals } from '../db/run-terminal-state'
import { finalizePresenceForRun } from '../db/presence-finalize'
import { tryMarkLenderDatasetFinalized } from '../db/lender-dataset-runs'
import { isLenderDatasetReadyForFinalization } from '../utils/lender-dataset-invariants'
import { getMelbourneNowParts, nowIso } from '../utils/time'
import { log } from '../utils/logger'
import { finalizeWithoutPresence } from './finalize-without-presence'

export { deriveTerminalRunStatus } from '../db/run-terminal-state'

/** Keep this aligned with diagnostics stale query window (-2 hour) so stale rows are closed before they breach health metrics. */
const STALE_UNFINALIZED_MINUTES = 2 * 60

type ReconciliationOptions = {
  dryRun?: boolean
  idleMinutes?: number
  staleRunMinutes?: number
  staleUnfinalizedMinutes?: number
  maxRows?: number
  timeZone?: string
  /** When true, skip finalizePresenceForRun (e.g. D1 emergency mode where run_seen_products were not written). */
  skipPresenceFinalization?: boolean
}

type LenderDatasetFinalizeCandidate = {
  run_id: string
  lender_code: string
  dataset_kind: 'home_loans' | 'savings' | 'term_deposits'
  bank_name: string
  collection_date: string
  expected_detail_count: number
  index_fetch_succeeded: number
  accepted_row_count: number
  written_row_count: number
  detail_fetch_event_count: number
  lineage_error_count: number
  completed_detail_count: number
  failed_detail_count: number
  finalized_at: string | null
  updated_at: string
}

type StaleRunningRun = {
  run_id: string
  started_at: string
  finished_at: string | null
  per_lender_json: string
  errors_json: string
}

export type ReadyFinalizationReconciliation = {
  cutoff_iso: string
  idle_minutes: number
  scanned_rows: number
  /** Rows that passed {@link isLenderDatasetReadyForFinalization} (eligible for finalize this pass). */
  ready_candidate_rows: number
  finalized_rows: number
  skipped_rows: number
  errors: string[]
  dry_run: boolean
  pass_count?: number
  passes?: Array<ReadyFinalizationReconciliation & { pass: number }>
  stopped_reason?: 'dry_run' | 'exhausted' | 'no_ready_rows' | 'max_passes'
  stalled?: boolean
}

export type StaleRunClosureReconciliation = {
  cutoff_iso: string
  stale_minutes: number
  scanned_runs: number
  closed_runs: number
  /** Runs closed because they did not complete by 23:59 on their start day. */
  abandoned_eod: number
  status_breakdown: {
    ok: number
    partial: number
  }
  errors: string[]
  dry_run: boolean
}

export type StaleUnfinalizedClosureReconciliation = {
  cutoff_iso: string
  stale_minutes: number
  scanned_rows: number
  force_closed_rows: number
  errors: string[]
  dry_run: boolean
}

export type RunLifecycleReconciliationResult = {
  checked_at: string
  duration_ms: number
  dry_run: boolean
  stale_unfinalized: StaleUnfinalizedClosureReconciliation
  ready_finalizations: ReadyFinalizationReconciliation
  stale_runs: StaleRunClosureReconciliation
}

function parseJson<T>(raw: string | null | undefined, fallback: T): T {
  try {
    if (!raw) return fallback
    return JSON.parse(raw) as T
  } catch {
    return fallback
  }
}

function asSummaryTotals(rawSummary: string | null | undefined): SummaryTotals {
  const parsed = parseJson<Record<string, unknown>>(rawSummary, {})
  const meta = parsed._meta as Record<string, unknown> | undefined
  return {
    enqueuedTotal: Number(meta?.enqueued_total) || 0,
    processedTotal: Number(meta?.processed_total) || 0,
    failedTotal: Number(meta?.failed_total) || 0,
  }
}

function cutoffIso(minutes: number): string {
  return new Date(Date.now() - Math.max(1, minutes) * 60 * 1000).toISOString()
}

/** True if the configured local date has advanced past the start day. Used for same-day abandonment. */
export function isPastEndOfStartDay(
  startedAtIso: string,
  now = new Date(),
  timeZone = MELBOURNE_TIMEZONE,
): boolean {
  const s = String(startedAtIso || '').trim()
  if (!s) return false
  const startedAt = new Date(s)
  if (Number.isNaN(startedAt.getTime())) return false
  return getMelbourneNowParts(now, timeZone).date > getMelbourneNowParts(startedAt, timeZone).date
}

type LenderDatasetReadinessRow = {
  run_id: string
  updated_at: string
  lender_code: string
  dataset_kind: 'home_loans' | 'savings' | 'term_deposits'
  bank_name: string
  collection_date: string
  expected_detail_count: number
  index_fetch_succeeded: number
  accepted_row_count: number
  written_row_count: number
  detail_fetch_event_count: number
  lineage_error_count: number
  completed_detail_count: number
  failed_detail_count: number
}

function snapshotForReadiness(row: LenderDatasetReadinessRow): Parameters<typeof isLenderDatasetReadyForFinalization>[0] {
  return {
    expected_detail_count: Number(row.expected_detail_count ?? 0),
    index_fetch_succeeded: Number(row.index_fetch_succeeded ?? 0),
    accepted_row_count: Number(row.accepted_row_count ?? 0),
    written_row_count: Number(row.written_row_count ?? 0),
    detail_fetch_event_count: Number(row.detail_fetch_event_count ?? 0),
    lineage_error_count: Number(row.lineage_error_count ?? 0),
    completed_detail_count: Number(row.completed_detail_count ?? 0),
    failed_detail_count: Number(row.failed_detail_count ?? 0),
  }
}

/**
 * Force-finalize all unfinalized lender_dataset_runs for a run (retain as much info as possible when abandoning).
 * Skips rows that are not yet ready per {@link isLenderDatasetReadyForFinalization} so we do not set `finalized_at`
 * while detail work is still incomplete (e.g. EOD run close shortly after midnight UTC).
 * Presence finalization runs only when expected_detail_count > 0 (shell rows at job start must not blanket-wipe).
 */
async function forceFinalizeAllUnfinalizedForRun(
  db: D1Database,
  runId: string,
  options?: { skipPresenceFinalization?: boolean },
): Promise<{ finalized: number; errors: string[] }> {
  const errors: string[] = []
  let finalized = 0
  const rows = await db
    .prepare(
      `SELECT run_id, lender_code, dataset_kind, bank_name, collection_date, updated_at,
              expected_detail_count, index_fetch_succeeded, accepted_row_count, written_row_count,
              detail_fetch_event_count, lineage_error_count, completed_detail_count, failed_detail_count
       FROM lender_dataset_runs
       WHERE run_id = ?1 AND finalized_at IS NULL`,
    )
    .bind(runId)
    .all<LenderDatasetReadinessRow>()
  if (options?.skipPresenceFinalization) {
    return finalizeWithoutPresence(
      db,
      (rows.results ?? []).filter((row) => isLenderDatasetReadyForFinalization(snapshotForReadiness(row)).ready),
    )
  }

  for (const row of rows.results ?? []) {
    const readiness = isLenderDatasetReadyForFinalization(snapshotForReadiness(row))
    if (!readiness.ready) {
      log.info('run_reconciliation', 'force_finalize_skipped_not_ready', {
        runId: row.run_id,
        lenderCode: row.lender_code,
        context: { dataset: row.dataset_kind, reason: readiness.reason ?? 'unknown' },
      })
      continue
    }
    const expected = Number(row.expected_detail_count ?? 0)
    if (expected > 0) {
      try {
        await finalizePresenceForRun(db, {
          runId: row.run_id,
          lenderCode: row.lender_code,
          dataset: row.dataset_kind,
          bankName: row.bank_name,
          collectionDate: row.collection_date,
        })
      } catch (e) {
        pushError(errors, `${row.lender_code}:${row.dataset_kind}:presence:${(e as Error)?.message || String(e)}`)
      }
    }
    try {
      const updated = await tryMarkLenderDatasetFinalized(db, {
        runId: row.run_id,
        lenderCode: row.lender_code,
        dataset: row.dataset_kind,
      })
      if (updated) finalized += 1
    } catch (e) {
      pushError(errors, `${row.lender_code}:${row.dataset_kind}:mark:${(e as Error)?.message || String(e)}`)
    }
  }
  return { finalized, errors }
}

function pushError(target: string[], value: string): void {
  target.push(value)
  if (target.length > 20) {
    target.shift()
  }
}

function isTransientDbError(error: unknown): boolean {
  const message = ((error as Error)?.message || String(error)).toLowerCase()
  return (
    message.includes('d1_error') ||
    message.includes('sqlite_busy') ||
    message.includes('database is locked') ||
    message.includes('temporarily unavailable') ||
    message.includes('timed out') ||
    message.includes('timeout')
  )
}

async function sleep(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms))
}

async function runWithTransientRetry<T>(task: () => Promise<T>): Promise<T> {
  const maxAttempts = 3
  let lastError: unknown = null
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      return await task()
    } catch (error) {
      lastError = error
      if (!isTransientDbError(error) || attempt >= maxAttempts) break
      await sleep(50 * attempt)
    }
  }
  throw lastError
}

export async function reconcileReadyFinalizations(
  db: D1Database,
  options?: { dryRun?: boolean; idleMinutes?: number; maxRows?: number; skipPresenceFinalization?: boolean },
): Promise<ReadyFinalizationReconciliation> {
  const dryRun = Boolean(options?.dryRun)
  const idleMinutes = Math.max(1, Math.floor(Number(options?.idleMinutes) || 5))
  const maxRows = Math.max(1, Math.min(5000, Math.floor(Number(options?.maxRows) || 2000)))
  const cutoff = cutoffIso(idleMinutes)
  const errors: string[] = []
  let finalizedRows = 0
  let skippedRows = 0
  let readyCandidateRows = 0
  const withoutPresence: LenderDatasetFinalizeCandidate[] = []

  const rows = await db
    .prepare(
      `SELECT
         run_id,
         lender_code,
         dataset_kind,
         bank_name,
         collection_date,
         expected_detail_count,
         index_fetch_succeeded,
         accepted_row_count,
         written_row_count,
         detail_fetch_event_count,
         lineage_error_count,
         completed_detail_count,
         failed_detail_count,
         finalized_at,
         updated_at
       FROM lender_dataset_runs
       WHERE finalized_at IS NULL
         AND updated_at <= ?1
       ORDER BY updated_at ASC
       LIMIT ?2`,
    )
    .bind(cutoff, maxRows)
    .all<LenderDatasetFinalizeCandidate>()

  for (const row of rows.results ?? []) {
    const readiness = isLenderDatasetReadyForFinalization(row)
    if (!readiness.ready) {
      skippedRows += 1
      log.debug('run_reconciliation', 'Skipped unfinalized row (not ready)', {
        runId: row.run_id,
        lenderCode: row.lender_code,
        context: { dataset: row.dataset_kind, reason: readiness.reason ?? 'unknown' },
      })
      continue
    }

    readyCandidateRows += 1

    if (dryRun) {
      finalizedRows += 1
      continue
    }
    if (options?.skipPresenceFinalization) {
      withoutPresence.push(row)
      continue
    }

    try {
      const expected = Number(row.expected_detail_count || 0)
      if (expected > 0) {
        await runWithTransientRetry(async () =>
          finalizePresenceForRun(db, {
            runId: row.run_id,
            lenderCode: row.lender_code,
            dataset: row.dataset_kind,
            bankName: row.bank_name,
            collectionDate: row.collection_date,
          }),
        )
      }

      const marked = await runWithTransientRetry(async () =>
        tryMarkLenderDatasetFinalized(db, {
          runId: row.run_id,
          lenderCode: row.lender_code,
          dataset: row.dataset_kind,
        }),
      )
      if (!marked) {
        skippedRows += 1
        continue
      }
      finalizedRows += 1
    } catch (error) {
      skippedRows += 1
      pushError(
        errors,
        `${row.run_id}:${row.lender_code}:${row.dataset_kind}:${(error as Error)?.message || String(error)}`,
      )
    }
  }

  if (withoutPresence.length) {
    const marked = await finalizeWithoutPresence(db, withoutPresence)
    finalizedRows += marked.finalized
    skippedRows += withoutPresence.length - marked.finalized
    errors.push(...marked.errors)
  }
  return {
    cutoff_iso: cutoff,
    idle_minutes: idleMinutes,
    scanned_rows: (rows.results ?? []).length,
    ready_candidate_rows: readyCandidateRows,
    finalized_rows: finalizedRows,
    skipped_rows: skippedRows,
    errors,
    dry_run: dryRun,
  }
}

export async function closeStaleRunningRuns(
  db: D1Database,
  options?: { dryRun?: boolean; staleRunMinutes?: number; maxRows?: number; timeZone?: string; skipPresenceFinalization?: boolean },
): Promise<StaleRunClosureReconciliation> {
  const dryRun = Boolean(options?.dryRun)
  const staleMinutes = Math.max(1, Math.floor(Number(options?.staleRunMinutes) || 120))
  const maxRows = Math.max(1, Math.min(5000, Math.floor(Number(options?.maxRows) || 2000)))
  const cutoff = cutoffIso(staleMinutes)
  const timeZone = String(options?.timeZone || MELBOURNE_TIMEZONE)
  const errors: string[] = []
  const statusBreakdown = { ok: 0, partial: 0 }
  let closedRuns = 0
  let abandonedEod = 0
  let scannedRuns = 0

  // Select runs that are (a) stale by time, or (b) past 23:59 on their start day (same-day abandonment).
  const rows = await db
    .prepare(
      `SELECT run_id, started_at, finished_at, per_lender_json, errors_json
       FROM run_reports
        WHERE status = 'running'
        ORDER BY started_at ASC
        LIMIT ?1`,
    )
    .bind(maxRows)
    .all<StaleRunningRun>()

  for (const row of rows.results ?? []) {
    const staleByCutoff = String(row.started_at || '') < cutoff
    const eodAbandon = isPastEndOfStartDay(row.started_at, new Date(), timeZone)
    if (!staleByCutoff && !eodAbandon) {
      continue
    }
    scannedRuns += 1
    const totals = asSummaryTotals(row.per_lender_json)
    const invariantSummary = await loadRunInvariantSummary(db, row.run_id)
    const nextStatus = deriveTerminalRunStatus(totals, invariantSummary)
    const reconciliationTime = nowIso()
    const note = eodAbandon
      ? `[${reconciliationTime}] reconciliation_autoclose: abandoned_run_not_completed_by_2359_same_day` +
        ` started_at=${row.started_at}` +
        ` enqueued=${totals.enqueuedTotal} processed=${totals.processedTotal} failed=${totals.failedTotal}` +
        ` invariant_problem_rows=${invariantSummary.problematic_rows}`
      : `[${reconciliationTime}] reconciliation_autoclose: stale_running_run` +
        ` threshold_minutes=${staleMinutes}` +
        ` enqueued=${totals.enqueuedTotal}` +
        ` processed=${totals.processedTotal}` +
        ` failed=${totals.failedTotal}` +
        ` invariant_problem_rows=${invariantSummary.problematic_rows}` +
        ` started_at=${row.started_at}`

    if (dryRun) {
      closedRuns += 1
      if (eodAbandon) abandonedEod += 1
      statusBreakdown[nextStatus] += 1
      continue
    }

    if (eodAbandon) {
      const { finalized: nFinalized, errors: eodErrors } = await forceFinalizeAllUnfinalizedForRun(db, row.run_id, {
        skipPresenceFinalization: options?.skipPresenceFinalization,
      })
      abandonedEod += 1
      if (eodErrors.length > 0) {
        eodErrors.forEach((e) => pushError(errors, `${row.run_id}:${e}`))
      }
      log.info('run_reconciliation', 'Run abandoned past 23:59 same day; force-finalized lender_dataset_runs', {
        runId: row.run_id,
        context: { started_at: row.started_at, finalized_lender_datasets: nFinalized },
      })
    }

    try {
      const errorsJson = parseJson<string[]>(row.errors_json, [])
      errorsJson.push(note)
      const update = await db
        .prepare(
          `UPDATE run_reports
           SET status = ?1,
               finished_at = ?2,
               errors_json = ?3
           WHERE run_id = ?4
             AND status = 'running'`,
        )
        .bind(nextStatus, row.finished_at || reconciliationTime, JSON.stringify(errorsJson.slice(-400)), row.run_id)
        .run()

      if (Number(update.meta?.changes ?? 0) > 0) {
        closedRuns += 1
        statusBreakdown[nextStatus] += 1
      }
    } catch (error) {
      pushError(errors, `${row.run_id}:${(error as Error)?.message || String(error)}`)
    }
  }

  return {
    cutoff_iso: cutoff,
    stale_minutes: staleMinutes,
    scanned_runs: scannedRuns,
    closed_runs: closedRuns,
    abandoned_eod: abandonedEod,
    status_breakdown: statusBreakdown,
    errors,
    dry_run: dryRun,
  }
}

export type CancelAllRunningRunsResult = {
  cancelled: number
  run_ids: string[]
  errors: string[]
  dry_run: boolean
}

/**
 * Cancel all run_reports that are still status = 'running'. Force-finalizes their unfinalized
 * lender_dataset_runs first to retain as much info as possible, then marks each run terminal.
 */
export async function cancelAllRunningRuns(
  db: D1Database,
  options?: { dryRun?: boolean; skipPresenceFinalization?: boolean },
): Promise<CancelAllRunningRunsResult> {
  const dryRun = Boolean(options?.dryRun)
  const errors: string[] = []
  const runIds: string[] = []
  let cancelled = 0

  const rows = await db
    .prepare(
      `SELECT run_id, started_at, finished_at, per_lender_json, errors_json
       FROM run_reports
       WHERE status = 'running'
       ORDER BY started_at ASC`,
    )
    .all<StaleRunningRun>()

  for (const row of rows.results ?? []) {
    runIds.push(row.run_id)
    const totals = asSummaryTotals(row.per_lender_json)
    const invariantSummary = await loadRunInvariantSummary(db, row.run_id)
    const nextStatus = deriveTerminalRunStatus(totals, invariantSummary)
    const reconciliationTime = nowIso()
    const note =
      `[${reconciliationTime}] cancelled: admin_cancel_all_running` +
      ` enqueued=${totals.enqueuedTotal} processed=${totals.processedTotal} failed=${totals.failedTotal}` +
      ` invariant_problem_rows=${invariantSummary.problematic_rows} started_at=${row.started_at}`

    if (dryRun) {
      cancelled += 1
      continue
    }

    const { errors: eodErrors } = await forceFinalizeAllUnfinalizedForRun(db, row.run_id, {
      skipPresenceFinalization: options?.skipPresenceFinalization,
    })
    if (eodErrors.length > 0) {
      eodErrors.forEach((e) => pushError(errors, `${row.run_id}:${e}`))
    }
    log.info('run_reconciliation', 'Run cancelled (cancel-all-running); force-finalized lender_dataset_runs', {
      runId: row.run_id,
      context: { started_at: row.started_at },
    })

    try {
      const errorsJson = parseJson<string[]>(row.errors_json, [])
      errorsJson.push(note)
      const update = await db
        .prepare(
          `UPDATE run_reports
           SET status = ?1,
               finished_at = ?2,
               errors_json = ?3
           WHERE run_id = ?4
             AND status = 'running'`,
        )
        .bind(nextStatus, row.finished_at || reconciliationTime, JSON.stringify(errorsJson.slice(-400)), row.run_id)
        .run()

      if (Number(update.meta?.changes ?? 0) > 0) {
        cancelled += 1
      }
    } catch (error) {
      pushError(errors, `${row.run_id}:${(error as Error)?.message || String(error)}`)
    }
  }

  return {
    cancelled,
    run_ids: runIds,
    errors,
    dry_run: dryRun,
  }
}

/**
 * Force-close lender_dataset_runs that have been unfinalized longer than staleUnfinalizedMinutes.
 * Prevents reconciliation stall when rows never become "ready" (e.g. index_fetch_not_succeeded, failed_detail_fetches).
 * For stale rows, finalization is terminal: we still mark finalized_at even when readiness is false.
 * Presence finalization is only attempted when readiness is true and expected_detail_count > 0.
 */
export async function forceCloseStaleUnfinalizedLenderDatasets(
  db: D1Database,
  options?: { dryRun?: boolean; staleUnfinalizedMinutes?: number; maxRows?: number; skipPresenceFinalization?: boolean },
): Promise<StaleUnfinalizedClosureReconciliation> {
  const dryRun = Boolean(options?.dryRun)
  const staleMinutes = Math.max(
    60,
    Math.floor(Number(options?.staleUnfinalizedMinutes) || STALE_UNFINALIZED_MINUTES),
  )
  const maxRows = Math.max(1, Math.min(5000, Math.floor(Number(options?.maxRows) || 500)))
  const cutoff = cutoffIso(staleMinutes)
  const errors: string[] = []
  let forceClosedRows = 0

  const rows = await db
    .prepare(
      `SELECT run_id, lender_code, dataset_kind, bank_name, collection_date, updated_at,
              expected_detail_count, index_fetch_succeeded, accepted_row_count, written_row_count,
              detail_fetch_event_count, lineage_error_count, completed_detail_count, failed_detail_count
       FROM lender_dataset_runs
       WHERE finalized_at IS NULL
         AND updated_at < ?1
       ORDER BY updated_at, run_id, lender_code, dataset_kind
       LIMIT ?2`,
    )
    .bind(cutoff, maxRows)
    .all<LenderDatasetReadinessRow>()
  const selected = rows.results ?? []
  const summary = { cutoff_iso: cutoff, stale_minutes: staleMinutes, scanned_rows: selected.length, dry_run: dryRun }
  if (options?.skipPresenceFinalization) {
    const marked = dryRun ? { finalized: selected.length, errors: [] } : await finalizeWithoutPresence(db, selected)
    return { ...summary, force_closed_rows: marked.finalized, errors: marked.errors }
  }

  for (const row of selected) {
    const readiness = isLenderDatasetReadyForFinalization(snapshotForReadiness(row))
    const expected = Number(row.expected_detail_count ?? 0)
    if (dryRun) {
      forceClosedRows += 1
      continue
    }
    if (readiness.ready && expected > 0) {
      try {
        await finalizePresenceForRun(db, {
          runId: row.run_id,
          lenderCode: row.lender_code,
          dataset: row.dataset_kind,
          bankName: row.bank_name,
          collectionDate: row.collection_date,
        })
      } catch (presenceError) {
        pushError(
          errors,
          `${row.run_id}:${row.lender_code}:${row.dataset_kind}:presence:${(presenceError as Error)?.message || String(presenceError)}`,
        )
      }
    }
    try {
      const marked = await tryMarkLenderDatasetFinalized(db, {
        runId: row.run_id,
        lenderCode: row.lender_code,
        dataset: row.dataset_kind,
      })
      if (marked) {
        forceClosedRows += 1
        log.info('run_reconciliation', 'Stale unfinalized lender_dataset force-closed', {
          runId: row.run_id,
          lenderCode: row.lender_code,
          context: {
            dataset: row.dataset_kind,
            updated_at_cutoff: cutoff,
            stale_reason: readiness.reason ?? 'stale_unfinalized',
            expected_detail_count: expected,
            presence_finalized: readiness.ready && expected > 0 ? 1 : 0,
          },
        })
      } else {
        pushError(
          errors,
          `${row.run_id}:${row.lender_code}:${row.dataset_kind}:mark_no_change:after_try_mark`,
        )
      }
    } catch (markError) {
      pushError(
        errors,
        `${row.run_id}:${row.lender_code}:${row.dataset_kind}:mark:${(markError as Error)?.message || String(markError)}`,
      )
    }
  }

  // Safety net: if rows were scanned but none were marked in per-row flow, run one
  // cutoff-based bulk close so stale rows cannot stay unfinalized indefinitely.
  if (!dryRun && selected.length > 0 && forceClosedRows === 0) {
    try {
      const now = nowIso()
      const bulk = await db
        .prepare(
          `UPDATE lender_dataset_runs
           SET finalized_at = ?1,
               updated_at = ?1
           WHERE finalized_at IS NULL
             AND updated_at < ?2`,
        )
        .bind(now, cutoff)
        .run()
      const bulkClosed = Number(bulk.meta?.changes ?? 0)
      if (bulkClosed > 0) {
        forceClosedRows += bulkClosed
        log.warn('run_reconciliation', 'Applied stale-unfinalized bulk close safety net', {
          context: {
            cutoff_iso: cutoff,
            bulk_closed_rows: bulkClosed,
          },
        })
      }
    } catch (bulkError) {
      pushError(errors, `bulk_close:${(bulkError as Error)?.message || String(bulkError)}`)
    }
  }

  return { ...summary, force_closed_rows: forceClosedRows, errors }
}

export async function runLifecycleReconciliation(
  db: D1Database,
  options?: ReconciliationOptions,
): Promise<RunLifecycleReconciliationResult> {
  const startedAt = Date.now()
  const dryRun = Boolean(options?.dryRun)
  const checkedAt = nowIso()

  // 1. Close run_reports stuck in 'running' so they do not linger indefinitely.
  const staleRuns = await closeStaleRunningRuns(db, {
    dryRun,
    staleRunMinutes: options?.staleRunMinutes,
    maxRows: options?.maxRows,
    timeZone: options?.timeZone,
    skipPresenceFinalization: options?.skipPresenceFinalization,
  })

  // 2. Force-close lender_dataset_runs that have been unfinalized too long (prevents reconciliation stall).
  const staleUnfinalized = await forceCloseStaleUnfinalizedLenderDatasets(db, {
    dryRun,
    staleUnfinalizedMinutes: options?.staleUnfinalizedMinutes,
    maxRows: options?.maxRows,
    skipPresenceFinalization: options?.skipPresenceFinalization,
  })

  // 3. Normal finalization for rows that are ready (idle past cutoff).
  const maxPasses = dryRun ? 1 : 10
  const readyPasses: Array<ReadyFinalizationReconciliation & { pass: number }> = []
  for (let pass = 1; pass <= maxPasses; pass += 1) {
    const result = await reconcileReadyFinalizations(db, {
      dryRun,
      idleMinutes: options?.idleMinutes,
      maxRows: options?.maxRows,
      skipPresenceFinalization: options?.skipPresenceFinalization,
    })
    readyPasses.push({
      ...result,
      pass,
    })
    if (dryRun || result.ready_candidate_rows === 0) {
      break
    }
  }

  const totalReadyCandidates = readyPasses.reduce((sum, pass) => sum + pass.ready_candidate_rows, 0)
  const totalFinalized = readyPasses.reduce((sum, pass) => sum + pass.finalized_rows, 0)

  const readyFinalizations: ReadyFinalizationReconciliation = {
    cutoff_iso: readyPasses[readyPasses.length - 1]?.cutoff_iso || checkedAt,
    idle_minutes: readyPasses[0]?.idle_minutes || Math.max(1, Math.floor(Number(options?.idleMinutes) || 5)),
    scanned_rows: readyPasses.reduce((sum, pass) => sum + pass.scanned_rows, 0),
    ready_candidate_rows: totalReadyCandidates,
    finalized_rows: totalFinalized,
    skipped_rows: readyPasses.reduce((sum, pass) => sum + pass.skipped_rows, 0),
    errors: readyPasses.flatMap((pass) => pass.errors).slice(-20),
    dry_run: dryRun,
    pass_count: readyPasses.length,
    passes: readyPasses,
    stopped_reason: dryRun
      ? 'dry_run'
      : readyPasses[readyPasses.length - 1]?.scanned_rows === 0
        ? 'exhausted'
        : readyPasses[readyPasses.length - 1]?.ready_candidate_rows === 0
          ? 'no_ready_rows'
          : 'max_passes',
    stalled: !dryRun && totalReadyCandidates > 0 && totalFinalized === 0,
  }

  return {
    checked_at: checkedAt,
    duration_ms: Date.now() - startedAt,
    dry_run: dryRun,
    stale_unfinalized: staleUnfinalized,
    ready_finalizations: readyFinalizations,
    stale_runs: staleRuns,
  }
}
