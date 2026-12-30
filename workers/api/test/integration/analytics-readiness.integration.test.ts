import { env } from 'cloudflare:test'
import { gunzipSync } from 'node:zlib'
import { gzipBase64 } from '../fixtures/historical-quality/production-slice-20260318-20260401.fixture'
import { rebuildAnalyticsProjections } from '../../src/db/analytics/rebuild'
import { describe, expect, it } from 'vitest'
import { analyticsProjectionReady } from '../../src/db/analytics/readiness'
import { getAnalyticsDatasetConfig } from '../../src/db/analytics/config'

describe('projection readiness against the migrated local D1 schema', () => {
  it('agrees with genuine state and event existence without inventing rates or status rows', async () => {
    for (const dataset of ['home_loans', 'savings', 'term_deposits'] as const) {
      const config = getAnalyticsDatasetConfig(dataset)
      const state = await env.DB.prepare(
        'SELECT status FROM analytics_projection_state WHERE state_key = ?1',
      ).bind(`projection_rebuild:${dataset}`).first<{ status: string }>()
      const row = state?.status === 'completed'
        ? await env.DB.prepare(`SELECT 1 AS present FROM ${config.eventsTable} LIMIT 1`).first<{ present: number }>()
        : null
      expect(await analyticsProjectionReady(env.DB, dataset)).toBe(row?.present === 1)
    }
  })

  it('recognises a completed nonempty projection rebuilt from a genuine retained rate', async () => {
    const sql = gunzipSync(Uint8Array.from(atob(gzipBase64), char => char.charCodeAt(0))).toString('utf8')
    // The existing tracked production export has one INSERT per line. Preserve an exact captured row.
    const statement = sql.split('\n').find(line => line.startsWith('INSERT OR REPLACE INTO "historical_loan_rates" '))
    expect(statement).toBeDefined()
    const config = getAnalyticsDatasetConfig('home_loans')
    for (const table of [config.historicalTable, config.eventsTable, config.intervalsTable]) {
      const existing = await env.DB.prepare(`SELECT COUNT(*) AS total FROM ${table}`).first<{ total: number }>()
      expect(existing?.total).toBe(0)
    }
    const priorState = await env.DB.prepare('SELECT status FROM analytics_projection_state WHERE state_key = ?1').bind('projection_rebuild:home_loans').first()
    expect(priorState).toBeNull()
    try {
      await env.DB.exec(statement!)
      const captured = await env.DB.prepare(`SELECT collection_date FROM ${config.historicalTable} LIMIT 1`).first<{ collection_date: string }>()
      expect(captured?.collection_date).toBe('2026-03-18')
      const result = await rebuildAnalyticsProjections(env.DB, { dataset: 'home_loans', fromDate: captured!.collection_date, toDate: captured!.collection_date, resume: false })
      expect(result.results[0]?.processed_rows).toBe(1)
      const event = await env.DB.prepare(`SELECT 1 AS present FROM ${config.eventsTable} LIMIT 1`).first<{ present: number }>()
      const state = await env.DB.prepare('SELECT status FROM analytics_projection_state WHERE state_key = ?1').bind('projection_rebuild:home_loans').first<{ status: string }>()
      expect(event?.present).toBe(1)
      expect(state?.status).toBe('completed')
      expect(await analyticsProjectionReady(env.DB, 'home_loans')).toBe(true)
    } finally {
      // The integration binding is local only; leave its initially empty tables empty.
      await env.DB.prepare(`DELETE FROM ${config.eventsTable}`).run()
      await env.DB.prepare(`DELETE FROM ${config.intervalsTable}`).run()
      await env.DB.prepare('DELETE FROM analytics_projection_state WHERE state_key = ?1').bind('projection_rebuild:home_loans').run()
      await env.DB.prepare(`DELETE FROM ${config.historicalTable}`).run()
    }
  })

  it('treats actual absent projection schema separately from unexpected D1 errors', async () => {
    // Local integration database only. Restore each migration-created schema
    // object in finally; do not substitute a database or fabricate business rows.
    await env.DB.prepare('ALTER TABLE analytics_projection_state RENAME TO analytics_projection_state_readiness_check').run()
    try {
      expect(await analyticsProjectionReady(env.DB, 'home_loans')).toBe(false)
    } finally {
      await env.DB.prepare('ALTER TABLE analytics_projection_state_readiness_check RENAME TO analytics_projection_state').run()
    }

    await env.DB.prepare('ALTER TABLE analytics_projection_state RENAME COLUMN status TO state_status_readiness_check').run()
    try {
      await expect(analyticsProjectionReady(env.DB, 'home_loans')).rejects.toThrow(/no such column: status/i)
    } finally {
      await env.DB.prepare('ALTER TABLE analytics_projection_state RENAME COLUMN state_status_readiness_check TO status').run()
    }
  })
})
