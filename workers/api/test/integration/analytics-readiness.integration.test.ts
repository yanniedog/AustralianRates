import { env } from 'cloudflare:test'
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
