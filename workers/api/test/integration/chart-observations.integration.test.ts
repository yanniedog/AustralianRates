import { env } from 'cloudflare:test'
import { beforeAll, describe, expect, it } from 'vitest'
import { collectTdAnalyticsRowsResolved } from '../../src/routes/analytics-data'
import { withLatestObservations } from '../../src/db/analytics/chart-observations'
import captured from '../fixtures/term-deposit-observations-20261216.json?raw'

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

  it('applies dates, payment and source selection to both tables', async () => {
    const read = (extra: object) => collectTdAnalyticsRowsResolved(dbs, 'day', { ...scope, ...extra })
    expect((await read({ endDate: history.collection_date })).rows.map(r => r.collection_date)).toEqual([history.collection_date])
    expect((await read({ startDate: latest.collection_date })).rows.map(r => r.collection_date)).toEqual([latest.collection_date])
    expect((await read({ interestPayment: 'monthly' })).rows).toEqual([])
    expect((await read({ mode: 'historical' })).rows).toEqual([])
    expect((await read({ minRate: latest.interest_rate + 1 })).rows).toEqual([])
  })

  it('keeps the effective historical row authoritative, including a quarantine', async () => {
    const { product_key: _product, is_removed: _removed, ...observation } = latest
    await writeCapture('historical_term_deposit_rates', observation)
    const filters = { ...scope, startDate: latest.collection_date }
    expect(await withLatestObservations(env.DB, 'term_deposits', filters, [])).toEqual([])
    await env.DB.prepare('UPDATE historical_term_deposit_rates SET quarantine_reason = ? WHERE series_key = ? AND collection_date = ?')
      .bind('review', latest.series_key, latest.collection_date).run()
    expect((await collectTdAnalyticsRowsResolved(dbs, 'day', filters)).rows).toEqual([])
  })

  it('binds date and identity filters through the other two chart schemas', async () => {
    for (const section of ['home_loans', 'savings'] as const) {
      expect(await withLatestObservations(env.DB, section, scope, [])).toEqual([])
    }
  })
})
