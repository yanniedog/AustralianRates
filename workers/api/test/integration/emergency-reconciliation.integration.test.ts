import { env } from 'cloudflare:test'
import { beforeEach, describe, expect, it } from 'vitest'
import { ensureLenderDatasetRun, type LenderDatasetRunRow as Capture } from '../../src/db/lender-dataset-runs'
import { finalizeWithoutPresence } from '../../src/pipeline/finalize-without-presence'
import {
  forceCloseStaleUnfinalizedLenderDatasets,
  runLifecycleReconciliation,
} from '../../src/pipeline/run-reconciliation'
import snapshot from '../fixtures/d1-unfinished-20261218.json?raw'

// Four unfinished rows from the 18 December production D1 restore, including
// the delayed ubank fallback and Great Southern's failed detail requests.
const captured = JSON.parse(snapshot) as Capture[]
const mode = { skipPresenceFinalization: true, maxRows: 2 }

async function read() {
  const rows = await env.DB.prepare('SELECT * FROM lender_dataset_runs ORDER BY lender_code').all<Capture>()
  return rows.results
}

beforeEach(async () => {
  await env.DB.exec('DELETE FROM lender_dataset_runs')
  for (const row of captured) {
    await ensureLenderDatasetRun(env.DB, {
      runId: row.run_id,
      lenderCode: row.lender_code,
      dataset: row.dataset_kind,
      bankName: row.bank_name,
      collectionDate: row.collection_date,
    })
    await env.DB.prepare(
      `UPDATE lender_dataset_runs SET expected_detail_count = ?, index_fetch_succeeded = ?,
         failed_detail_count = ?, detail_fetch_event_count = ?, last_error = ?, updated_at = ?
       WHERE run_id = ? AND lender_code = ? AND dataset_kind = ?`,
    )
      .bind(
        row.expected_detail_count, row.index_fetch_succeeded, row.failed_detail_count,
        row.detail_fetch_event_count, row.last_error, row.updated_at, row.run_id, row.lender_code, row.dataset_kind,
      )
      .run()
  }
})

describe('emergency dataset reconciliation', () => {
  it('closes only the bounded stale selection and preserves failed detail evidence', async () => {
    const original = await read()
    expect(original).toEqual([...captured].sort((a, b) => a.lender_code.localeCompare(b.lender_code)))
    const project = await forceCloseStaleUnfinalizedLenderDatasets(env.DB, { ...mode, dryRun: true })
    expect(project).toMatchObject({ scanned_rows: 2, force_closed_rows: 2, errors: [] })
    expect(await read()).toEqual(original)
    const first = await forceCloseStaleUnfinalizedLenderDatasets(env.DB, mode)
    expect(first).toMatchObject({ scanned_rows: 2, force_closed_rows: 2, errors: [] })
    const closed = (await read()).filter((row) => row.finalized_at)
    expect(closed.map((row) => row.lender_code)).toEqual(['ubank', 'westpac'])
    const next = await forceCloseStaleUnfinalizedLenderDatasets(env.DB, mode)
    expect(next).toMatchObject({ scanned_rows: 2, force_closed_rows: 2, errors: [] })
    const after = await read()
    expect(after.map(({ finalized_at, updated_at, ...rest }) => rest))
      .toEqual(original.map(({ finalized_at, updated_at, ...rest }) => rest))
    expect(await finalizeWithoutPresence(env.DB, captured)).toEqual({ finalized: 0, errors: [] })
    expect(await read()).toEqual(after)
  })

  it('leaves a newer detail observation pending after selection', async () => {
    await env.DB.prepare('UPDATE lender_dataset_runs SET updated_at = ? WHERE lender_code = ?')
      .bind(new Date().toISOString(), 'ubank')
      .run()
    const current = await read()
    expect(await finalizeWithoutPresence(env.DB, captured)).toEqual({ finalized: 3, errors: [] })
    const pending = (await read()).filter((row) => !row.finalized_at)
    expect(pending).toEqual(current.filter((row) => row.lender_code === 'ubank'))
  })

  it('stops scanning incomplete rows once there are no ready candidates', async () => {
    const result = await runLifecycleReconciliation(env.DB, mode)
    expect(result.stale_unfinalized.force_closed_rows).toBe(2)
    expect(result.ready_finalizations).toMatchObject({
      pass_count: 1, scanned_rows: 2, ready_candidate_rows: 0, stopped_reason: 'no_ready_rows', errors: [],
    })
  })
})
