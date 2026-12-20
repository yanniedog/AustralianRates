import type { DatasetKind } from '../../../../../packages/shared/src/index.js'
import { runSourceWhereClause, type SourceMode } from '../../utils/source-mode'
import { getMelbourneNowParts } from '../../utils/time'
import { presentHomeLoanRow, presentSavingsRow, presentTdRow } from '../../utils/row-presentation'
import { hydrateCdrDetailJson } from '../cdr-detail-payloads'
import {
  applyHomeLoanCompareEdgeExclusions,
  applySavingsCompareEdgeExclusions,
  applyTdCompareEdgeExclusions,
} from '../compare-edge-exclusions'
import { MIN_CONFIDENCE_ALL, MIN_CONFIDENCE_HISTORICAL, MAX_PUBLIC_RATE as HOME_MAX_RATE, MIN_PUBLIC_RATE as HOME_MIN_RATE } from '../home-loans/shared'
import {
  addBalanceBandOverlapWhere,
  addBankWhere,
  addDatasetModeWhere,
  addRateBoundsWhere,
  addSingleColumnRateBoundsWhere,
  rows,
  safeLimit,
  type DatasetMode,
} from '../query-common'
import { MAX_PUBLIC_RATE as SAVINGS_MAX_RATE, MIN_CONFIDENCE as SAVINGS_MIN_CONFIDENCE, MIN_CONFIDENCE_HISTORICAL as SAVINGS_MIN_CONFIDENCE_HISTORICAL, MIN_PUBLIC_RATE as SAVINGS_MIN_RATE } from '../savings/shared'
import { MAX_PUBLIC_RATE as TD_MAX_RATE, MIN_CONFIDENCE as TD_MIN_CONFIDENCE, MIN_CONFIDENCE_HISTORICAL as TD_MIN_CONFIDENCE_HISTORICAL, MIN_PUBLIC_RATE as TD_MIN_RATE } from '../term-deposits/shared'
import { getAnalyticsDatasetConfig } from './config'

type CommonInput = {
  bank?: string
  banks?: string[]
  productKey?: string
  seriesKey?: string
  minRate?: number
  maxRate?: number
  includeRemoved?: boolean
  mode?: DatasetMode
  sourceMode?: SourceMode
  startDate?: string
  endDate?: string
  limit?: number
  offset?: number
  /** Newest-first SQL order for chunked reads; default asc for normal pagination. */
  rowSort?: 'asc' | 'desc'
  disableRowCap?: boolean
  /** When true (chart cache cron only), allow a higher D1 fetch cap so precomputed payloads stay complete. */
  chartInternalRefresh?: boolean
  excludeCompareEdgeCases?: boolean
}

export function chartEndDate(end: string | undefined, now: Date, timeZone?: string): string {
  const today = getMelbourneNowParts(now, timeZone).date
  return end && end < today ? end : today
}

export type HomeLoanAnalyticsInput = CommonInput & {
  securityPurpose?: string
  repaymentType?: string
  rateStructure?: string
  lvrTier?: string
  featureSet?: string
  minComparisonRate?: number
  maxComparisonRate?: number
}

export type SavingsAnalyticsInput = CommonInput & {
  accountType?: string
  rateType?: string
  depositTier?: string
  balanceMin?: number
  balanceMax?: number
}

export type TdAnalyticsInput = CommonInput & {
  termMonths?: string
  depositTier?: string
  balanceMin?: number
  balanceMax?: number
  interestPayment?: string
}

/** Closing an interval sets its end to the day before the next event even
 * across a gap. Only the independently recorded last confirmation proves
 * the prior rate was observed that day. */
function confirmedInterestMove(dataset: DatasetKind, sourceMode: SourceMode = 'all'): string {
  const config = getAnalyticsDatasetConfig(dataset)
  return `
    json_type(e.change_json, '$.interest_rate.from') IN ('integer', 'real')
    AND json_type(e.change_json, '$.interest_rate.to') IN ('integer', 'real')
    AND json_extract(e.change_json, '$.interest_rate.to') = e.interest_rate
    AND json_extract(e.change_json, '$.interest_rate.from') != e.interest_rate
    AND EXISTS (
      SELECT 1 FROM ${config.intervalsTable} p
      WHERE p.series_key = e.series_key AND p.product_key = e.product_key
        AND p.state_hash = e.previous_state_hash AND p.is_removed = 0
        AND p.effective_to_collection_date = date(e.collection_date, '-1 day')
        AND p.last_confirmed_collection_date = p.effective_to_collection_date
        AND p.interest_rate = json_extract(e.change_json, '$.interest_rate.from')
        AND ${runSourceWhereClause('p.run_source', sourceMode)}
    )
    AND NOT EXISTS (
      SELECT 1 FROM ${config.historicalTable} h
      WHERE h.series_key = e.series_key
        AND h.collection_date IN (e.collection_date, date(e.collection_date, '-1 day'))
        AND (COALESCE(TRIM(h.quarantine_reason), '') != ''
          OR h.interest_rate != CASE WHEN h.collection_date = e.collection_date THEN e.interest_rate
            ELSE json_extract(e.change_json, '$.interest_rate.from') END)
    )`
}

function addCommonEventWhere(
  where: string[],
  binds: Array<string | number>,
  alias: string,
  dataset: DatasetKind,
  input: CommonInput,
): void {
  addBankWhere(where, binds, `${alias}.bank_name`, input.bank, input.banks)
  if (input.seriesKey) {
    where.push(`${alias}.series_key = ?`)
    binds.push(input.seriesKey)
  } else if (input.productKey) {
    where.push(`${alias}.product_key = ?`)
    binds.push(input.productKey)
  }
  if (!input.includeRemoved) {
    where.push(`COALESCE(${alias}.is_removed, 0) = 0`)
  }
  const quarantineTable =
    dataset === 'home_loans'
      ? 'historical_loan_rates'
      : dataset === 'savings'
        ? 'historical_savings_rates'
        : 'historical_term_deposit_rates'
  where.push(`NOT EXISTS (
    SELECT 1
    FROM ${quarantineTable} q
    WHERE q.series_key = ${alias}.series_key
      AND q.collection_date = ${alias}.collection_date
      AND q.quarantine_reason IS NOT NULL
      AND TRIM(q.quarantine_reason) != ''
  )`)
  where.push(runSourceWhereClause(`${alias}.run_source`, input.sourceMode ?? 'all'))
  // Preserve initial, status, and fee-only events in the raw event feed.
  where.push(`(e.event_type != 'rate_change' OR json_type(e.change_json, '$.interest_rate') IS NULL
    OR (${confirmedInterestMove(dataset, input.sourceMode)}))`)
  if (input.startDate) {
    where.push(`${alias}.collection_date >= ?`)
    binds.push(input.startDate)
  }
  where.push(`${alias}.collection_date <= ?`)
  binds.push(chartEndDate(input.endDate, new Date()))
}

async function queryAnalyticsRows<T extends Record<string, unknown>>(
  db: D1Database,
  tableName: string,
  where: string[],
  binds: Array<string | number>,
  presenter: (row: T) => T & Record<string, unknown>,
  limit: number,
  offset: number,
  sortOrder: 'ASC' | 'DESC' = 'ASC',
): Promise<Array<Record<string, unknown>>> {
  const sql = `
    SELECT e.*, e.parsed_at AS changed_at,
      CASE WHEN e.event_type = 'rate_change' AND json_type(e.change_json, '$.interest_rate') IS NOT NULL
        THEN date(e.collection_date, '-1 day') END AS previous_collection_date,
      CASE WHEN e.event_type = 'rate_change' THEN json_extract(e.change_json, '$.interest_rate.from') END AS previous_rate,
      CASE WHEN e.event_type = 'rate_change' THEN json_extract(e.change_json, '$.interest_rate.to') END AS new_rate,
      CASE WHEN e.event_type = 'rate_change' THEN ROUND((json_extract(e.change_json, '$.interest_rate.to') -
             json_extract(e.change_json, '$.interest_rate.from')) * 100, 3) END AS delta_bps
    FROM ${tableName} e
    ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
    ORDER BY e.collection_date ${sortOrder}, e.parsed_at ${sortOrder}
    LIMIT ? OFFSET ?
  `
  const result = await db.prepare(sql).bind(...binds, limit, offset).all<T>()
  const hydrated = await hydrateCdrDetailJson(db, rows(result))
  return hydrated.map((row) => presenter(row as T))
}

export async function queryHomeLoanAnalyticsRows(db: D1Database, input: HomeLoanAnalyticsInput) {
  const where: string[] = ['e.interest_rate BETWEEN ? AND ?']
  const binds: Array<string | number> = [HOME_MIN_RATE, HOME_MAX_RATE]
  addRateBoundsWhere(where, binds, 'e.interest_rate', 'e.comparison_rate', input)
  addDatasetModeWhere(
    where,
    binds,
    'e.retrieval_type',
    'e.confidence_score',
    input.mode,
    MIN_CONFIDENCE_ALL,
    MIN_CONFIDENCE_HISTORICAL,
  )
  addCommonEventWhere(where, binds, 'e', 'home_loans', input)
  if (input.securityPurpose) { where.push('e.security_purpose = ?'); binds.push(input.securityPurpose) }
  if (input.repaymentType) { where.push('e.repayment_type = ?'); binds.push(input.repaymentType) }
  if (input.rateStructure) { where.push('e.rate_structure = ?'); binds.push(input.rateStructure) }
  if (input.lvrTier) { where.push('e.lvr_tier = ?'); binds.push(input.lvrTier) }
  if (input.featureSet) { where.push('e.feature_set = ?'); binds.push(input.featureSet) }
  applyHomeLoanCompareEdgeExclusions(where, 'e.product_name', input.excludeCompareEdgeCases)
  const sortOrder = input.rowSort === 'desc' ? 'DESC' : 'ASC'
  return queryAnalyticsRows(
    db,
    'home_loan_rate_events',
    where,
    binds,
    presentHomeLoanRow,
    safeLimit(input.limit, 5000, 50000),
    Math.max(0, Number(input.offset) || 0),
    sortOrder,
  )
}

export async function querySavingsAnalyticsRows(db: D1Database, input: SavingsAnalyticsInput) {
  const where: string[] = ['e.interest_rate BETWEEN ? AND ?']
  const binds: Array<string | number> = [SAVINGS_MIN_RATE, SAVINGS_MAX_RATE]
  addSingleColumnRateBoundsWhere(where, binds, 'e.interest_rate', input.minRate, input.maxRate)
  addDatasetModeWhere(
    where,
    binds,
    'e.retrieval_type',
    'e.confidence_score',
    input.mode,
    SAVINGS_MIN_CONFIDENCE,
    SAVINGS_MIN_CONFIDENCE_HISTORICAL,
  )
  addCommonEventWhere(where, binds, 'e', 'savings', input)
  if (input.accountType) { where.push('e.account_type = ?'); binds.push(input.accountType) }
  if (input.rateType) { where.push('e.rate_type = ?'); binds.push(input.rateType) }
  if (input.depositTier) { where.push('e.deposit_tier = ?'); binds.push(input.depositTier) }
  addBalanceBandOverlapWhere(where, binds, 'e.min_balance', 'e.max_balance', input.balanceMin, input.balanceMax)
  applySavingsCompareEdgeExclusions(where, 'e.product_name', input.excludeCompareEdgeCases)
  const sortOrder = input.rowSort === 'desc' ? 'DESC' : 'ASC'
  return queryAnalyticsRows(
    db,
    'savings_rate_events',
    where,
    binds,
    presentSavingsRow,
    safeLimit(input.limit, 5000, 50000),
    Math.max(0, Number(input.offset) || 0),
    sortOrder,
  )
}

export async function queryTdAnalyticsRows(db: D1Database, input: TdAnalyticsInput) {
  const where: string[] = ['e.interest_rate BETWEEN ? AND ?']
  const binds: Array<string | number> = [TD_MIN_RATE, TD_MAX_RATE]
  addSingleColumnRateBoundsWhere(where, binds, 'e.interest_rate', input.minRate, input.maxRate)
  addDatasetModeWhere(
    where,
    binds,
    'e.retrieval_type',
    'e.confidence_score',
    input.mode,
    TD_MIN_CONFIDENCE,
    TD_MIN_CONFIDENCE_HISTORICAL,
  )
  addCommonEventWhere(where, binds, 'e', 'term_deposits', input)
  if (input.termMonths) { where.push('CAST(e.term_months AS TEXT) = ?'); binds.push(input.termMonths) }
  if (input.depositTier) { where.push('e.deposit_tier = ?'); binds.push(input.depositTier) }
  addBalanceBandOverlapWhere(where, binds, 'e.min_deposit', 'e.max_deposit', input.balanceMin, input.balanceMax)
  if (input.interestPayment) { where.push('e.interest_payment = ?'); binds.push(input.interestPayment) }
  applyTdCompareEdgeExclusions(where, 'e.product_name', 'e.min_deposit', input.excludeCompareEdgeCases)
  const sortOrder = input.rowSort === 'desc' ? 'DESC' : 'ASC'
  return queryAnalyticsRows(
    db,
    'td_rate_events',
    where,
    binds,
    presentTdRow,
    safeLimit(input.limit, 5000, 50000),
    Math.max(0, Number(input.offset) || 0),
    sortOrder,
  )
}

export async function queryAnalyticsRateChanges(
  db: D1Database,
  dataset: DatasetKind,
  input: { limit?: number; offset?: number; windowStartDate?: string },
): Promise<{ total: number; rows: Array<Record<string, unknown>> }> {
  const config = getAnalyticsDatasetConfig(dataset)
  const detailSelect = config.changeDetailColumns.map((column) => `ordered.${column}`).join(', ')
  const windowStart =
    typeof input.windowStartDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(input.windowStartDate)
      ? input.windowStartDate
      : null
  // Interest-rate moves only (exclude fee/comparison/balance-only rate_change events).
  const interestSql = confirmedInterestMove(dataset)
  const countSql = windowStart
    ? `SELECT COUNT(*) AS total FROM ${config.eventsTable} e
       WHERE e.event_type = 'rate_change' AND e.collection_date >= ? AND ${interestSql}`
    : `SELECT COUNT(*) AS total FROM ${config.eventsTable} e
       WHERE e.event_type = 'rate_change' AND ${interestSql}`
  const countResult = windowStart
    ? await db.prepare(countSql).bind(windowStart).first<{ total: number }>()
    : await db.prepare(countSql).first<{ total: number }>()
  const limit = safeLimit(input.limit, 200, 1000)
  const offset = Math.max(0, Math.floor(Number(input.offset) || 0))
  const dataSql = `
        WITH ordered AS (
          SELECT
            e.*,
            LAG(e.collection_date) OVER (PARTITION BY e.series_key ORDER BY e.collection_date ASC, e.parsed_at ASC) AS previous_collection_date,
            LAG(e.parsed_at) OVER (PARTITION BY e.series_key ORDER BY e.collection_date ASC, e.parsed_at ASC) AS previous_changed_at
          FROM ${config.eventsTable} e
          WHERE e.event_type = 'rate_change'
            AND ${interestSql}
        )
        SELECT
          ordered.parsed_at AS changed_at,
          ordered.previous_changed_at,
          ordered.collection_date,
          date(ordered.collection_date, '-1 day') AS previous_observation_date,
          ordered.previous_collection_date,
          ordered.bank_name,
          ordered.product_name,
          ordered.series_key,
          ordered.product_key,
          ${detailSelect},
          CAST(json_extract(ordered.change_json, '$.interest_rate.from') AS REAL) AS previous_rate,
          CAST(json_extract(ordered.change_json, '$.interest_rate.to') AS REAL) AS new_rate,
          ROUND(
            (
              CAST(json_extract(ordered.change_json, '$.interest_rate.to') AS REAL) -
              CAST(json_extract(ordered.change_json, '$.interest_rate.from') AS REAL)
            ) * 100,
            3
          ) AS delta_bps,
          ordered.run_source
        FROM ordered
        ${windowStart ? 'WHERE ordered.collection_date >= ?1' : ''}
        ORDER BY changed_at DESC
        LIMIT ${windowStart ? '?2' : '?1'} OFFSET ${windowStart ? '?3' : '?2'}
      `
  const result = windowStart
    ? await db.prepare(dataSql).bind(windowStart, limit, offset).all<Record<string, unknown>>()
    : await db.prepare(dataSql).bind(limit, offset).all<Record<string, unknown>>()

  return {
    total: Number(countResult?.total ?? 0),
    rows: result.results ?? [],
  }
}
