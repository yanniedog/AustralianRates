/** Merge recorded observations with change-only history. Never synthesize intervening dates. */
import type { DatasetKind } from '../../../../../packages/shared/src/index.js'
import type { HomeLoanAnalyticsInput, SavingsAnalyticsInput, TdAnalyticsInput } from './change-reads'
import { buildLatestWhere as homeLatest } from '../home-loans/latest'
import { buildLatestWhere as savingsLatest } from '../savings/latest'
import { buildLatestWhere as tdLatest } from '../term-deposits/latest'
import { buildWhere as savingsHistory } from '../savings/shared'
import { buildWhere as tdHistory } from '../term-deposits/shared'
import { tdProductKeySql, tdSeriesKeySql } from '../term-deposits/identity'
import { resolveChartSeriesFetchCap } from '../../utils/chart-series-caps'

type Filters = HomeLoanAnalyticsInput | SavingsAnalyticsInput | TdAnalyticsInput
type Row = Record<string, unknown>
type Cursor = { day: string; id: number }
type Query = { clause: string; binds: Array<number | string>; endDate?: string }

const specs = {
  home_loans: {
    table: 'latest_home_loan_series', where: homeLatest,
    columns: 'l.comparison_rate, l.annual_fee, l.security_purpose, l.repayment_type, l.rate_structure, l.lvr_tier, l.feature_set',
  },
  savings: {
    table: 'latest_savings_series', where: savingsLatest,
    columns: 'l.account_type, l.rate_type, l.deposit_tier, l.min_balance, l.max_balance, l.conditions, l.monthly_fee',
  },
  term_deposits: {
    table: 'latest_td_series', where: tdLatest,
    columns: 'l.term_months, l.deposit_tier, l.min_deposit, l.max_deposit, l.interest_payment',
  },
} as const

function addScope(q: Query, filters: Filters, series: string, product: string) {
  if (filters.seriesKey) {
    q.clause += ' AND (' + series + ') = ?'
    q.binds.push(filters.seriesKey)
  } else if (filters.productKey) {
    q.clause += ' AND (' + product + ') = ?'
    q.binds.push(filters.productKey)
  }
}

async function page(
  db: D1Database, sql: string, query: Query, alias: 'l' | 'h', cursor: Cursor | undefined, limit: number,
) {
  // SQLite can keep using the initial end-date index bound instead of seeking to
  // the next page when only a tuple constraint is added. Move that bound with us.
  const upper = cursor?.day ?? query.endDate
  const ceiling = upper ? ' AND ' + alias + '.collection_date <= ?' : ''
  const after = cursor ? ' AND (' + alias + '.collection_date, ' + alias + '.rowid) < (?, ?)' : ''
  const order = ' ORDER BY ' + alias + '.collection_date DESC, ' + alias + '.rowid DESC LIMIT ?'
  const binds = [...query.binds]
  if (upper) binds.push(upper)
  if (cursor) binds.push(cursor.day, cursor.id)
  const rows = await db.prepare(sql + query.clause + ceiling + after + order).bind(...binds, limit).all<Row>()
  if (!rows.success) throw new Error('Chart observation read failed')
  return rows.results
}

async function collect(db: D1Database, sql: string, query: Query, alias: 'l' | 'h', max: number) {
  let cursor: Cursor | undefined
  const result: Row[] = []
  while (result.length < max) {
    const limit = Math.min(2000, max - result.length)
    const batch = await page(db, sql, query, alias, cursor, limit)
    if (!batch.length) break
    const end = batch[batch.length - 1]
    cursor = { day: String(end.collection_date), id: Number(end.cursor_id) }
    if (!Number.isSafeInteger(cursor.id)) throw new Error('Invalid chart cursor')
    for (const { cursor_id: _cursor, ...row } of batch) {
      row.product_url = String(row.product_url ?? '').trim()
      row.is_removed = row.is_removed === 1 || row.is_removed === true
      result.push(row)
    }
    if (batch.length < limit) break
  }
  return result.reverse()
}

/** The full timeseries route hydrates CDR documents and computes window metadata.
 * Charts discard those fields. Seek by date and rowid across equal timestamps. */
export async function tdChartHistory(db: D1Database, filters: TdAnalyticsInput) {
  const where = { ...tdHistory({ ...filters, endDate: undefined }), endDate: filters.endDate }
  addScope(where, filters, tdSeriesKeySql('h'), tdProductKeySql('h'))
  const sql = `
    SELECT h.rowid AS cursor_id, h.collection_date, h.bank_name, h.product_id, h.product_name,
      ${tdSeriesKeySql('h')} AS series_key, ${tdProductKeySql('h')} AS product_key, h.product_url,
      h.term_months, h.interest_rate, h.deposit_tier, h.min_deposit, h.max_deposit, h.interest_payment,
      COALESCE(pps.is_removed, 0) AS is_removed
    FROM historical_term_deposit_rates h
    LEFT JOIN series_presence_status pps
      ON pps.dataset_kind = 'term_deposits' AND pps.series_key = h.series_key
    `
  return collect(db, sql, where, 'h', resolveChartSeriesFetchCap(filters))
}

export async function savingsChartHistory(db: D1Database, filters: SavingsAnalyticsInput) {
  const where = { ...savingsHistory({ ...filters, endDate: undefined }), endDate: filters.endDate }
  // Use the same five legacy dimensions as /rates. Some early captures have no stored series key.
  const product = "h.bank_name || '|' || h.product_id || '|' || h.account_type || '|' || h.rate_type || '|' || h.deposit_tier"
  const series = `COALESCE(NULLIF(TRIM(h.series_key), ''), ${product})`
  addScope(where, filters, series, product)
  const sql = `
    SELECT h.rowid AS cursor_id, h.collection_date, h.bank_name, h.product_id, h.product_name,
      ${series} AS series_key, ${product} AS product_key, h.product_url, h.interest_rate,
      h.account_type, h.rate_type, h.deposit_tier, h.min_balance, h.max_balance, h.conditions, h.monthly_fee,
      COALESCE(pps.is_removed, 0) AS is_removed
    FROM historical_savings_rates h
    LEFT JOIN product_presence_status pps
      ON pps.section = 'savings' AND pps.bank_name = h.bank_name AND pps.product_id = h.product_id
    `
  return collect(db, sql, where, 'h', resolveChartSeriesFetchCap(filters))
}

export async function withLatestObservations(
  db: D1Database, dataset: DatasetKind, filters: Filters, historical: Row[],
): Promise<Row[]> {
  const spec = specs[dataset]
  const where = { ...spec.where(filters), endDate: filters.endDate }
  addScope(where, filters, 'l.series_key', 'l.product_key')
  if (filters.startDate) {
    where.clause += ' AND l.collection_date >= ?'
    where.binds.push(filters.startDate)
  }
  const sql = `SELECT l.rowid AS cursor_id, l.collection_date, l.bank_name, l.product_id, l.product_name,
    l.product_key, l.series_key, l.product_url, l.is_removed, l.interest_rate, ${spec.columns}
    FROM ${spec.table} l `
  const max = resolveChartSeriesFetchCap(filters)
  const latest = await collect(db, sql, where, 'l', max)
  if (!latest.length) return historical
  // The latest tables have one row per series. Index only those rows, then let
  // matching history in the requested scope win. Each latest predicate still
  // checks quarantine independently of the request's source and rate filters.
  const additions = new Map(latest.map(row => [row.series_key, row]))
  for (const row of historical) {
    const candidate = additions.get(row.series_key)
    if (candidate && candidate.collection_date === row.collection_date) additions.delete(row.series_key)
  }
  if (!additions.size) return historical
  const rows = historical.concat([...additions.values()])
  return rows.sort((a, b) => String(a.collection_date).localeCompare(String(b.collection_date))).slice(-max)
}
