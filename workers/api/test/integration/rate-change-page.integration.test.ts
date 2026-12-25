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

type ChangeRow = Record<string, unknown>

function changedAt(row: ChangeRow): string {
  expect(typeof row.changed_at).toBe('string')
  return row.changed_at as string
}

function groupByTimestamp(rows: ChangeRow[]): Map<string, ChangeRow[]> {
  const groups = new Map<string, ChangeRow[]>()
  let previous: string | undefined
  for (const row of rows) {
    const timestamp = changedAt(row)
    if (previous !== undefined) expect(previous >= timestamp).toBe(true)
    previous = timestamp
    const group = groups.get(timestamp)
    if (group) group.push(row)
    else groups.set(timestamp, [row])
  }
  return groups
}

function rowKey(row: ChangeRow): string {
  return JSON.stringify(Object.entries(row).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0))
}

function expectPageWithinExactGroups(page: ChangeRow[], full: ChangeRow[], offset: number, limit: number): void {
  const expected = full.slice(offset, offset + limit)
  expect(page.length).toBe(expected.length)
  const expectedGroups = groupByTimestamp(expected)
  const actualGroups = groupByTimestamp(page)
  const fullGroups = groupByTimestamp(full)
  expect([...actualGroups.keys()]).toEqual([...expectedGroups.keys()])
  for (const [timestamp, expectedGroup] of expectedGroups) {
    const actualGroup = actualGroups.get(timestamp)!
    const eligibleGroup = fullGroups.get(timestamp)!
    expect(actualGroup.length).toBe(expectedGroup.length)
    const remaining = new Map<string, number>()
    for (const row of eligibleGroup) {
      const key = rowKey(row)
      remaining.set(key, (remaining.get(key) ?? 0) + 1)
    }
    for (const row of actualGroup) {
      const key = rowKey(row)
      const count = remaining.get(key) ?? 0
      expect(count).toBeGreaterThan(0)
      remaining.set(key, count - 1)
    }
    // A fully included timestamp group requires the exact multiset. A page
    // boundary can contain any eligible tied row, but never a duplicate or
    // changed rate/identity that is absent from the real full legacy group.
    if (expectedGroup.length === eligibleGroup.length) {
      expect([...remaining.values()].every((value) => value === 0)).toBe(true)
    }
  }
}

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
        const fullQuery = buildRateChangeDataSql(config, { limit: 50000, maxLimit: 50000, windowStartDate })
        const full = (await env.DB.prepare(fullQuery.sql).bind(...fullQuery.bindings).all<ChangeRow>()).results
        expect(full.length).toBe(legacyTotal)
        const cases = [[1000, 0], [1, 0], [50, 1], [50, 100000]]
        // Exercise an actual page-boundary tie whenever the retained source
        // contains one. No artificial tie or historical observation is added.
        const tieOffset = full.findIndex((row, index) => index > 0 && changedAt(row) === changedAt(full[index - 1]))
        if (tieOffset > 0) cases.push([1, tieOffset])
        for (const [limit, offset] of cases) {
          const input = { limit, offset, windowStartDate }
          const legacy = buildRateChangeDataSql(config, input)
          const old = await env.DB.prepare(legacy.sql).bind(...legacy.bindings).all<ChangeRow>()
          const page = await datasetQueries[dataset](env.DB, input)
          expect(page.total).toBe(legacyTotal)
          expectPageWithinExactGroups(old.results, full, offset, limit)
          expectPageWithinExactGroups(page.rows, full, offset, limit)
        }
      }
    }, 120_000)
  }
})
