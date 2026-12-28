import { env, SELF } from 'cloudflare:test'
import { resolveChartCacheScope } from '../../src/db/chart-cache'
import { beforeAll, describe, expect, it } from 'vitest'
import { collectSavingsAnalyticsRowsResolved, collectTdAnalyticsRowsResolved } from '../../src/routes/analytics-data'
import { clampAnalyticsFiltersToToday } from '../../src/routes/analytics-route-registration'
import { withLatestObservations } from '../../src/db/analytics/chart-observations'
import { queryAnalyticsRateChanges, queryTdAnalyticsRows } from '../../src/db/analytics/change-reads'
import { writeTdProjection } from '../../src/db/analytics/projection-write'
import { queryHomeLoanRateChanges, querySavingsRateChanges, queryTdRateChanges } from '../../src/db/rate-change-log'
import captured from '../fixtures/term-deposit-observations-20261216.json?raw'
import manifest from '../fixtures/historical-quality/production-slice-20260318-20260401.manifest.json'
import { gzipBase64 } from '../fixtures/historical-quality/production-slice-20260318-20260401.fixture'
import { loadHistoricalQualityFixture } from './historical-quality-fixture'

const { latest, history } = JSON.parse(captured)
const dbs = { canonicalDb: env.DB, analyticsDb: env.DB }
const scope = { seriesKey: latest.series_key, startDate: history.collection_date, endDate: latest.collection_date }

function writeCapture(table: 'latest_td_series' | 'historical_term_deposit_rates', row: Record<string, unknown>) {
  const columns = Object.keys(row)
  const sql = `INSERT INTO ${table} (${columns.join(',')}) VALUES (${columns.map(() => '?').join(',')})`
  return env.DB.prepare(sql).bind(...Object.values(row)).run()
}

describe('day charts with change-only storage', () => {
  beforeAll(async () => {
    await writeCapture('historical_term_deposit_rates', history)
    await writeCapture('latest_td_series', latest)
  })

  it('returns both dated observations without backfilling intervening calendar days', async () => {
    const { rows } = await collectTdAnalyticsRowsResolved(dbs, 'day', scope)
    expect(rows.map(r => [r.collection_date, r.interest_rate])).toEqual([
      [history.collection_date, history.interest_rate], [latest.collection_date, latest.interest_rate],
    ])
    expect(rows.every(r => r.series_key === latest.series_key && r.interest_payment === latest.interest_payment)).toBe(true)
    expect(rows.every(r => !('cursor_id' in r) && !('cdr_product_detail_json' in r))).toBe(true)
  })

  it('keeps the Australian collection day before UTC midnight and honours historical bounds', () => {
    const collected = new Date(latest.parsed_at)
    expect(collected.toISOString().slice(0, 10) < latest.collection_date).toBe(true)
    expect(clampAnalyticsFiltersToToday(scope, collected, env.MELBOURNE_TIMEZONE)).toEqual(scope)
    const past = { ...scope, endDate: history.collection_date }
    expect(clampAnalyticsFiltersToToday(past, collected, env.MELBOURNE_TIMEZONE)).toEqual(past)
    expect(clampAnalyticsFiltersToToday(scope, new Date(history.parsed_at), env.MELBOURNE_TIMEZONE)).toEqual(past)
  })

  it('applies dates, payment and source selection to both tables', async () => {
    const read = (extra: object) => collectTdAnalyticsRowsResolved(dbs, 'day', { ...scope, ...extra })
    expect((await read({ endDate: history.collection_date })).rows.map(r => r.collection_date)).toEqual([history.collection_date])
    expect((await read({ startDate: latest.collection_date })).rows.map(r => r.collection_date)).toEqual([latest.collection_date])
    expect((await read({ interestPayment: 'monthly' })).rows).toEqual([])
    expect((await read({ mode: 'historical' })).rows).toEqual([])
    expect((await read({ minRate: latest.interest_rate + 1 })).rows).toEqual([])
  })

  it('deduplicates only in scope while respecting quarantine across sources', async () => {
    const { product_key: _product, is_removed: _removed, ...observation } = latest
    // Manually replay the exact same observation alongside its scheduled latest record.
    await writeCapture('historical_term_deposit_rates', { ...observation, run_source: 'manual' })
    const filters = { ...scope, startDate: latest.collection_date }
    const existing = [observation]
    expect(await withLatestObservations(env.DB, 'term_deposits', filters, existing)).toEqual(existing)
    const scheduled = { ...filters, sourceMode: 'scheduled' as const }
    expect((await collectTdAnalyticsRowsResolved(dbs, 'day', scheduled)).rows).toMatchObject([
      { collection_date: latest.collection_date, series_key: latest.series_key, interest_rate: latest.interest_rate },
    ])
    await env.DB.prepare('UPDATE historical_term_deposit_rates SET quarantine_reason = ? WHERE series_key = ? AND collection_date = ?')
      .bind('review', latest.series_key, latest.collection_date).run()
    expect((await collectTdAnalyticsRowsResolved(dbs, 'day', scheduled)).rows).toEqual([])
    expect((await collectTdAnalyticsRowsResolved(dbs, 'day', filters)).rows).toEqual([])
  })

  it('binds date and identity filters through the other two chart schemas', async () => {
    for (const section of ['home_loans', 'savings'] as const) {
      expect(await withLatestObservations(env.DB, section, scope, [])).toEqual([])
    }
  })

})

describe('retained production observations', () => {
  beforeAll(() => loadHistoricalQualityFixture(gzipBase64), 60_000)

  it('retains every product-day across page boundaries in the production slice', async () => {
    const { rows } = await collectTdAnalyticsRowsResolved(dbs, 'day', {
      startDate: manifest.start_date, endDate: manifest.end_date, includeRemoved: true, excludeCompareEdgeCases: false,
    })
    expect(rows).toHaveLength(manifest.row_counts.historical_term_deposit_rates)
    expect([...new Set(rows.map(row => row.collection_date))]).toEqual(manifest.selected_dates)
    expect(rows.some(row => row.interest_rate === 0)).toBe(true)
  })

  it('preserves the real Savings bands across pages and applies the selected identity to history', async () => {
    const scope = {
      startDate: manifest.start_date, endDate: manifest.end_date, includeRemoved: true, excludeCompareEdgeCases: false,
    }
    const { rows } = await collectSavingsAnalyticsRowsResolved(dbs, 'day', scope)
    expect(rows).toHaveLength(manifest.row_counts.historical_savings_rates)
    expect([...new Set(rows.map(row => row.collection_date))]).toEqual(manifest.selected_dates)
    // Derive an observed tier from the second page and independently check all its dated prices.
    const band = rows[2000]
    const facts = await env.DB.prepare(`
      SELECT collection_date, interest_rate, min_balance, max_balance FROM historical_savings_rates
      WHERE bank_name = ? AND product_id = ? AND account_type = ? AND rate_type = ? AND deposit_tier = ?
      ORDER BY collection_date`)
      .bind(band.bank_name, band.product_id, band.account_type, band.rate_type, band.deposit_tier).all()
    expect(facts.results.length).toBeGreaterThan(0)
    for (const filter of [{ seriesKey: String(band.series_key) }, { productKey: String(band.product_key) }]) {
      const result = await collectSavingsAnalyticsRowsResolved(dbs, 'day', { ...scope, ...filter })
      expect(result.rows).toHaveLength(facts.results.length)
      expect(result.rows).toMatchObject(facts.results)
    }
    const series = String(band.series_key)
    for (const params of [
      { series_key: series }, { product_key: String(band.product_key) },
      { source_mode: 'manual' }, { source_mode: 'scheduled' }, { include_manual: 'false' },
    ]) {
      expect(resolveChartCacheScope('savings', params)).toBeNull()
    }
    const query = new URLSearchParams({
      representation: 'day', start_date: scope.startDate, end_date: scope.endDate,
      include_removed: 'true', exclude_compare_edge_cases: 'false', series_key: series,
    })
    const response = await SELF.fetch('https://www.australianrates.com/api/savings-rates/analytics/series?' + query)
    expect(response.status).toBe(200)
    const payload = await response.json<{ rows: Array<Record<string, unknown>> }>()
    expect(payload.rows).toHaveLength(facts.results.length)
    expect(payload.rows).toMatchObject(facts.results)
    for (const row of payload.rows) {
      expect(row.series_key).toBe(series)
    }
  })

  it('counts only adjacent daily observations across all three historical datasets', async () => {
    // The slice deliberately omits 21–28 March. Each expected count is from
    // a direct self-join of the source rows on series and previous calendar day.
    for (const [read, count] of [
      [queryHomeLoanRateChanges, 406], [querySavingsRateChanges, 45], [queryTdRateChanges, 300],
    ] as const) {
      const result = await read(env.DB, { limit: 1000 })
      expect(result.total).toBe(count)
      expect(result.rows).toHaveLength(count)
      expect(result.rows.some(row => row.collection_date === '2026-03-29')).toBe(false)
    }
  })

  it('requires a confirmed day before each projected change, including unchanged confirmations', async () => {
    const series = 'ANZ|4740c27d-eb72-375d-2d25-ad256ed37b1e|24|all|annually'
    const captures = await env.DB.prepare(`
      SELECT series_key AS seriesKey, series_key AS productKey, bank_name AS bankName, product_id AS productId,
        product_name AS productName, collection_date AS collectionDate, parsed_at AS parsedAt,
        term_months AS termMonths, deposit_tier AS depositTier, interest_payment AS interestPayment,
        interest_rate AS interestRate, min_deposit AS minDeposit, max_deposit AS maxDeposit,
        source_url AS sourceUrl, product_url AS productUrl, data_quality_flag AS dataQualityFlag,
        confidence_score AS confidenceScore, retrieval_type AS retrievalType, run_source AS runSource
      FROM historical_term_deposit_rates WHERE series_key IN (?, ?) ORDER BY collection_date`)
      .bind(series, 'Bank of Melbourne|BOMTDBusTermDeposit|2|$1k-$2m|at_maturity')
      .all<Parameters<typeof writeTdProjection>[1]>()
    for (const row of captures.results) await writeTdProjection(env.DB, row, { emitChangeFeed: false })
    const movements = await queryAnalyticsRateChanges(env.DB, 'term_deposits', { windowStartDate: '2026-03-19' })
    expect(movements.total).toBe(3)
    expect(movements.rows).toHaveLength(3)
    expect(movements.rows).toContainEqual(expect.objectContaining({
      bank_name: 'Bank of Melbourne', previous_observation_date: '2026-03-19', collection_date: '2026-03-20',
      previous_rate: 1.4, new_rate: 1.45,
    }))
    const chart = await queryTdAnalyticsRows(env.DB, { seriesKey: series, startDate: '2026-03-19' })
    expect(chart.filter(r => r.event_type === 'rate_change').map(r => [r.collection_date, r.delta_bps])).toEqual([
      ['2026-03-19', -3], ['2026-03-20', 3],
    ])
    expect((await queryAnalyticsRateChanges(env.DB, 'term_deposits', { windowStartDate: '2026-03-29' })).total).toBe(0)
  })
})
