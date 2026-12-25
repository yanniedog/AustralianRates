import { env } from 'cloudflare:test'
import { beforeAll, describe, expect, it } from 'vitest'
import manifest from '../fixtures/historical-quality/production-slice-20260318-20260401.manifest.json'
import { gzipBase64 } from '../fixtures/historical-quality/production-slice-20260318-20260401.fixture'
import { loadHistoricalQualityFixture, resetHistoricalQualityFixtureTables } from './historical-quality-fixture'
import { getRateChangeDatasetConfig } from '../../src/db/rate-changes/config'
import { buildRateChangeCountSql, buildRateChangeDataSql } from '../../src/db/rate-changes/sql'
import { queryHomeLoanRateChanges, querySavingsRateChanges, queryTdRateChanges } from '../../src/db/rate-change-log'

beforeAll(async () => {
  await resetHistoricalQualityFixtureTables()
  await loadHistoricalQualityFixture(gzipBase64)
}, 60_000)

describe('canonical change page on retained production data', () => {
  const datasetQueries = {
    home_loans: queryHomeLoanRateChanges,
    savings: querySavingsRateChanges,
    term_deposits: queryTdRateChanges,
  }
  for (const dataset of ['home_loans', 'savings', 'term_deposits'] as const) {
    it(`preserves exact ${dataset} totals, pagination and prior-change identity`, async () => {
      const config = getRateChangeDatasetConfig(dataset)
      const rowCount = await env.DB.prepare(`SELECT COUNT(*) AS total FROM ${config.table}`).first<{ total: number }>()
      expect(rowCount?.total).toBe(manifest.row_counts[config.table as keyof typeof manifest.row_counts])
      // Real fixture dates exercise a window boundary, whole history and empty
      // windows/pages without fabricating a rate or rewriting a captured row.
      for (const windowStartDate of [undefined, '2026-03-29', '2026-04-01', '2026-04-02']) {
        const count = buildRateChangeCountSql(config, windowStartDate)
        const legacyTotal = (await env.DB.prepare(count.sql).bind(...count.bindings).first<{ total: number }>())?.total
        for (const [limit, offset] of [[1000, 0], [1, 0], [50, 1], [50, 100000]]) {
          const input = { limit, offset, windowStartDate }
          const legacy = buildRateChangeDataSql(config, input)
          const old = await env.DB.prepare(legacy.sql).bind(...legacy.bindings).all()
          const page = await datasetQueries[dataset](env.DB, input)
          expect(page.total).toBe(legacyTotal)
          expect(page.rows).toEqual(old.results)
        }
      }
    }, 120_000)
  }
})
