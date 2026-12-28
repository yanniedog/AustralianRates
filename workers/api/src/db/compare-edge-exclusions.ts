/**
 * Optional SQL fragments for default "compare" views: omit niche / mis-filed rows
 * that skew min/max or distributions (see exports/OUTLIER_PRODUCTS.md).
 * Disabled when `excludeCompareEdgeCases === false` (e.g. full export).
 */

export function applyHomeLoanCompareEdgeExclusions(
  where: string[],
  productNameColumn: string,
  excludeCompareEdgeCases: boolean | undefined,
): void {
  if (excludeCompareEdgeCases === false) return
  where.push(`LOWER(${productNameColumn}) NOT LIKE '%veterans%'`)
  where.push(`LOWER(${productNameColumn}) NOT LIKE '%sustainable upgrades%'`)
  where.push(`LOWER(${productNameColumn}) NOT LIKE '%bridging%'`)
}

// Historical deposit rows have no separate denomination column. A provider's
// explicit foreign label is enough to omit a row from an AUD comparison.
// Keep the underlying history, product names and all export keys unchanged.
const FOREIGN_LABELS = ['CAD', 'CHF', 'CNY', 'EUR', 'EURO', 'GBP', 'HKD', 'JPY', 'NZD', 'RMB', 'SGD', 'USD']

function excludeForeignDeposits(where: string[], productNameColumn: string): void {
  where.push(`LOWER(${productNameColumn}) NOT LIKE '%foreign currency%'`)
  // Pad the ends so the same token boundaries cover "USD Term Deposit",
  // "HSBC Bonus Savings Account- CAD" and "Swiss Francs/CHF Term Deposit".
  const title = `(' ' || UPPER(${productNameColumn}) || ' ')`
  const labels = FOREIGN_LABELS.map(code => `${title} GLOB '*[^A-Z0-9]${code}[^A-Z0-9]*'`)
  where.push(`NOT (${labels.join(' OR ')})`)
}

export function applySavingsCompareEdgeExclusions(
  where: string[],
  productNameColumn: string,
  excludeCompareEdgeCases: boolean | undefined,
): void {
  if (excludeCompareEdgeCases === false) return
  excludeForeignDeposits(where, productNameColumn)
  where.push(`LOWER(${productNameColumn}) NOT LIKE '%term deposit%'`)
}

export function applyTdCompareEdgeExclusions(
  where: string[],
  productNameColumn: string,
  minDepositColumn: string,
  excludeCompareEdgeCases: boolean | undefined,
): void {
  if (excludeCompareEdgeCases === false) return
  excludeForeignDeposits(where, productNameColumn)
  where.push(`(${minDepositColumn} IS NULL OR ${minDepositColumn} >= 1000)`)
  where.push(`LOWER(${productNameColumn}) NOT LIKE '%farm management%'`)
}
