import { env } from 'cloudflare:test'
import { describe, expect, it } from 'vitest'
import { parseAmpMortgageVariables } from '../../src/ingest/amp-mortgage-variables'
import { persistFetchEvent } from '../../src/db/fetch-events'
import { upsertHistoricalRateRows } from '../../src/db/historical-rates'
import { queryLatestRates } from '../../src/db/home-loans/latest'
import raw from '../fixtures/real-amp-lvr-20261217.json?raw'

describe('AMP mortgage eligibility', () => {
  it('round-trips the disclosed intervals with independent keys for equal prices', async () => {
    const input = JSON.parse(raw)
    const sourceUrl = 'https://www.amp.com.au/home-loans/interest-rates-fees'
    const { rows } = parseAmpMortgageVariables({
      lender: {
        code: 'amp',
        name: 'AMP',
        canonical_bank_name: 'AMP Bank',
        register_brand_name: 'AMP',
        seed_rate_urls: [sourceUrl],
      },
      payload: input,
      sourceUrl,
      qualityFlag: 'scraped_fallback_strict',
      collectionDate: input.retrieved.slice(0, 10),
    })
    expect(rows).toHaveLength(6)
    const runId = `fixture:${input.sourceSha256.slice(0, 16)}`
    const receipt = await persistFetchEvent(env, {
      sourceType: 'fixture', sourceUrl: input.source, payload: raw,
      fetchedAtIso: input.retrieved, runId, lenderCode: 'amp',
      dataset: 'home_loans', collectionDate: rows[0].collectionDate,
    })
    expect(receipt.fetchEventId).toBeGreaterThan(0)
    await upsertHistoricalRateRows(env.DB, rows.map(row => ({
      ...row, runId, fetchEventId: receipt.fetchEventId, runSource: 'scheduled' as const,
    })))
    for (const row of rows) {
      const selected = await queryLatestRates(env.DB, { bank: row.bankName, lvrTier: row.lvrTier })
      expect(selected).toContainEqual(expect.objectContaining({
        product_id: row.productId, lvr_tier: row.lvrTier,
        interest_rate: row.interestRate, comparison_rate: row.comparisonRate,
      }))
    }
    const history = await env.DB.prepare(
      "SELECT product_id, series_key, lvr_tier FROM historical_loan_rates WHERE bank_name = ? AND collection_date = ?",
    ).bind(rows[0].bankName, rows[0].collectionDate).all()
    for (const row of rows) {
      expect(history.results).toContainEqual(expect.objectContaining({
        product_id: row.productId, series_key: expect.stringContaining(`|${row.lvrTier}|`), lvr_tier: row.lvrTier,
      }))
    }
  })
})
