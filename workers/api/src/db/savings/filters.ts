import { SAVINGS_ACCOUNT_TYPES, SAVINGS_RATE_TYPES } from '../../constants'
import { savingsDepositTierDisplay } from '../../utils/row-presentation'
import { rows } from '../query-common'
import { buildLatestWhere } from './latest'

type LatestDistinctCounts = {
  account_type_count: number
  rate_type_count: number
  deposit_tier_count: number
}

type Tier = { bank_name: string; deposit_tier: string; min_balance: number | null; max_balance: number | null }

// A legacy filter key can cover multiple banks. Label only unanimous live bounds.
export function savingsTierLabels(tiers: Tier[]) {
  const labels = new Map<string, string | null>()
  for (const row of tiers) {
    const key = row.deposit_tier
    const display = savingsDepositTierDisplay(row)
    labels.set(key, labels.has(key) && labels.get(key) !== display ? null : display)
  }
  return Object.fromEntries([...labels].filter(([, label]) => !!label))
}

export async function getSavingsFilters(db: D1Database) {
  // Keep the historical catalog searchable, but derive labels from the default visible rows.
  const { clause, binds } = buildLatestWhere({})
  const [banks, depositTiers, counts, tiers] = await Promise.all([
    db
      .prepare(
        `SELECT DISTINCT bank_name AS value
         FROM product_catalog
         WHERE dataset_kind = 'savings'
         ORDER BY bank_name ASC`,
      )
      .all<{ value: string }>(),
    db
      .prepare(
        `SELECT DISTINCT deposit_tier AS value
         FROM series_catalog
         WHERE dataset_kind = 'savings'
           AND deposit_tier IS NOT NULL
           AND TRIM(deposit_tier) != ''
         ORDER BY deposit_tier ASC`,
      )
      .all<{ value: string }>(),
    db
      .prepare(
        `SELECT
           COUNT(DISTINCT account_type) AS account_type_count,
           COUNT(DISTINCT rate_type) AS rate_type_count,
           COUNT(DISTINCT deposit_tier) AS deposit_tier_count
         FROM latest_savings_series`,
      )
      .first<LatestDistinctCounts>(),
    db
      .prepare(
        `SELECT DISTINCT l.bank_name, l.deposit_tier, l.min_balance, l.max_balance
         FROM latest_savings_series l
         ${clause} AND TRIM(l.deposit_tier) != ''`,
      )
      .bind(...binds)
      .all<Tier>(),
  ])

  const singleValueColumns: string[] = []
  if (Number(counts?.account_type_count ?? 0) === 1) singleValueColumns.push('account_type')
  if (Number(counts?.rate_type_count ?? 0) === 1) singleValueColumns.push('rate_type')
  if (Number(counts?.deposit_tier_count ?? 0) === 1) singleValueColumns.push('deposit_tier')

  return {
    banks: rows(banks).map((row) => row.value),
    account_types: SAVINGS_ACCOUNT_TYPES,
    rate_types: SAVINGS_RATE_TYPES,
    deposit_tier_labels: savingsTierLabels(rows(tiers)),
    deposit_tiers: rows(depositTiers).map((row) => row.value),
    single_value_columns: singleValueColumns,
  }
}
