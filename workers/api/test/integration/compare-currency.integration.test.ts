import { env } from 'cloudflare:test'
import { describe, expect, it } from 'vitest'
import {
  applySavingsCompareEdgeExclusions,
  applyTdCompareEdgeExclusions,
} from '../../src/db/compare-edge-exclusions'

async function comparable(kind: 'savings' | 'td', title: string, exclude?: boolean) {
  const where: string[] = []
  if (kind === 'savings') applySavingsCompareEdgeExclusions(where, 'p.product_name', exclude)
  else applyTdCompareEdgeExclusions(where, 'p.product_name', 'p.min_deposit', exclude)
  const sql = `SELECT 1 AS included FROM (SELECT ? AS product_name, NULL AS min_deposit) p
    WHERE ${where.join(' AND ') || '1'}`
  return (await env.DB.prepare(sql).bind(title).first()) !== null
}

describe('currency labels on historical deposit comparisons', () => {
  it('separates the currency suffixes used by HSBC from the AUD option, including uneven spacing', async () => {
    for (const name of ['HSBC Bonus Savings Account - CNY', 'HSBC Bonus Savings Account- CAD',
      'HSBC Bonus Savings Account - HKD', 'Foreign Currency Statement Account (CHF)']) {
      expect(await comparable('savings', name), name).toBe(false)
      expect(await comparable('savings', name, false), name).toBe(true)
    }
    expect(await comparable('savings', 'HSBC Bonus Savings Account - AUD')).toBe(true)
  })

  it('excludes foreign denominations without treating a bank abbreviation as a currency', async () => {
    for (const name of ['USD Term Deposit', 'eUr Term Deposit', 'NZD Term Deposit', 'JPY Term Deposit',
      'Swiss Francs/CHF Term Deposit (Monthly)', 'Special Term Deposit CNY 12M', 'EURO Term Deposit (Monthly)']) {
      expect(await comparable('td', name), name).toBe(false)
      expect(await comparable('td', name, false), name).toBe(true)
    }
    for (const name of ['AUD Term Deposit', 'ANZ Term Deposit', 'NAB Term Deposit', 'BOQ Term Deposit']) {
      expect(await comparable('td', name, true), name).toBe(true)
    }
  })
})
