import type { DatasetKind } from '../../../../../packages/shared/src/index.js'
import { getAnalyticsDatasetConfig } from './config'
import { classifyAnalyticsReadFailure } from './read-failure'

/** False means absent/incomplete projection, not a failed database read. */
export async function analyticsProjectionReady(
  db: D1Database,
  dataset: DatasetKind,
): Promise<boolean> {
  const config = getAnalyticsDatasetConfig(dataset)
  let expectedTable = 'analytics_projection_state'
  try {
    const state = await db
      .prepare(
        `SELECT status
         FROM analytics_projection_state
         WHERE state_key = ?1
         LIMIT 1`,
      )
      .bind(`projection_rebuild:${dataset}`)
      .first<{ status: string }>()
    if (String(state?.status || '') !== 'completed') {
      return false
    }
    expectedTable = config.eventsTable
    // Read one row, rather than counting the whole projection on every request.
    const row = await db
      .prepare(`SELECT 1 AS present FROM ${config.eventsTable} LIMIT 1`)
      .first<{ present: number }>()
    return row?.present === 1
  } catch (error) {
    // A pre-migration projection schema genuinely cannot serve this route.
    // Resource exhaustion, transport/authentication failures and unknown
    // errors must propagate rather than launch an expensive canonical read.
    if (classifyAnalyticsReadFailure(error, expectedTable) === 'projection_schema_missing') {
      return false
    }
    throw error
  }
}
