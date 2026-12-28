import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { chartLvrTiers } from '../src/db/chart-data/home-loans'
import { parseAmpMortgageVariables } from '../src/ingest/amp-mortgage-variables'
import type { LenderConfig } from '../src/types'

const __dirname = dirname(fileURLToPath(import.meta.url))
const FIXTURES_DIR = resolve(__dirname, 'fixtures')

const AMP_LENDER: LenderConfig = {
  code: 'amp',
  name: 'AMP',
  canonical_bank_name: 'AMP Bank',
  register_brand_name: 'AMP',
  seed_rate_urls: ['https://www.amp.com.au/home-loans/interest-rates-fees'],
}

function loadFixture(name: string): unknown {
  return JSON.parse(readFileSync(resolve(FIXTURES_DIR, name), 'utf8'))
}

describe('AMP mortgage variable parsing', () => {
  it('parses structured AMP mortgage variables into independent bands', () => {
    const parsed = parseAmpMortgageVariables({
      lender: AMP_LENDER,
      payload: loadFixture('real-amp-mortgage-variables.json'),
      sourceUrl: AMP_LENDER.seed_rate_urls[0],
      collectionDate: '2026-03-09',
      qualityFlag: 'scraped_fallback_strict',
    })

    expect(parsed.rows).toHaveLength(9)
    expect(parsed.inspected).toBe(9)
    expect(parsed.deduped).toBe(0)

    expect(parsed.rows).toContainEqual(
      expect.objectContaining({
        productId: 'amp-variable-essential_gteq_250k_lt_750k_gt50_to_lteg60_lvr_oo_p_i',
        productName: 'AMP Essential Home Loan - $250,000 to <$750,000',
        securityPurpose: 'owner_occupied',
        repaymentType: 'principal_and_interest',
        rateStructure: 'variable',
        lvrTier: 'lvr_50-60%',
        interestRate: 5.84,
        comparisonRate: 5.87,
      }),
    )
    expect(parsed.rows).toContainEqual(
      expect.objectContaining({
        productName: 'Professional Package 10 Year IO - $1,000,000+',
        securityPurpose: 'owner_occupied',
        repaymentType: 'interest_only',
        rateStructure: 'variable',
        lvrTier: 'lvr_50-60%',
        interestRate: 5.99,
        comparisonRate: 6.23,
        featureSet: 'premium',
      }),
    )
    expect(parsed.rows).toContainEqual(
      expect.objectContaining({
        productName: 'Professional Package Construction - $500,000 to <$1,000,000',
        securityPurpose: 'owner_occupied',
        repaymentType: 'interest_only',
        rateStructure: 'variable',
        lvrTier: 'lvr_80-90%',
        interestRate: 6.64,
        comparisonRate: 6.58,
      }),
    )
    expect(parsed.rows).toContainEqual(
      expect.objectContaining({
        productName: 'AMP First Home Loan',
        securityPurpose: 'owner_occupied',
        repaymentType: 'principal_and_interest',
        rateStructure: 'fixed_1yr',
        lvrTier: 'lvr_unspecified',
        interestRate: 5.82,
        comparisonRate: 5.65,
      }),
    )
    expect(parsed.rows).toContainEqual(
      expect.objectContaining({
        productName: 'SMSF Loan',
        securityPurpose: 'investment',
        repaymentType: 'principal_and_interest',
        rateStructure: 'variable',
        lvrTier: 'lvr_70-80%',
        interestRate: 6.74,
        comparisonRate: 7.11,
      }),
    )
  })

  it('distinguishes wider, narrower and adjacent disclosed bands, including equal rates', () => {
    const parsed = parseAmpMortgageVariables({
      lender: AMP_LENDER,
      payload: loadFixture('real-amp-lvr-20261217.json'),
      sourceUrl: AMP_LENDER.seed_rate_urls[0],
      collectionDate: '2026-12-17',
      qualityFlag: 'scraped_fallback_strict',
    })
    const bands = Object.fromEntries(parsed.rows.map(row => [row.productId, row.lvrTier]))
    expect(bands).toEqual({
      'amp-variable-amp_first_1yr_fixed_gt90_to_lteg95_lvr_inv_p_i': 'lvr_90-95%',
      'amp-variable-amp_first_1yr_fixed_gt80_to_lteg90_lvr_inv_io': 'lvr_80-90%',
      'amp-variable-essential_gteq_250k_lt_750k_gt60_to_lteg80_lvr_inv_p_i': 'lvr_60-80%',
      'amp-variable-prof_loc_lt500k_gt60_lteg70_lvr_oo_io': 'lvr_60-70%',
      'amp-variable-essential_gteq_250k_lt_750k_lteg50_lvr_inv_p_i': 'lvr_0-50%',
      'amp-variable-essential_gteq_250k_lt_750k_gt50_to_lteg60_lvr_inv_p_i': 'lvr_50-60%',
    })
    const low = parsed.rows.filter(row => ['lvr_0-50%', 'lvr_50-60%'].includes(row.lvrTier))
    expect(low[0].interestRate).toBe(low[1].interestRate)
    expect(low[0].comparisonRate).toBe(low[1].comparisonRate)
  })

  it.each([
    [0, 'lvr_0-50%'], [50, 'lvr_0-50%'], [50.01, 'lvr_50-60%'], [60, 'lvr_50-60%'],
    [60.01, 'lvr_60-80%'], [70, 'lvr_60-80%'], [80, 'lvr_60-80%'],
    [80.01, 'lvr_80-90%'], [85, 'lvr_80-90%'], [90, 'lvr_80-90%'],
  ] as const)('matches both the existing chart bucket and the exact band at %s', (value, tier) => {
    const tiers = chartLvrTiers(value)
    expect(tiers).toContain(tier)
    expect(tiers).not.toContain('lvr_unspecified')
  })

  it('keeps the 95% ceiling and rejects out of range inputs', () => {
    expect(chartLvrTiers(90)).not.toContain('lvr_90-95%')
    expect(chartLvrTiers(90.01)).not.toContain('lvr_80-90%')
    expect(chartLvrTiers(90.01)).toContain('lvr_90-95%')
    expect(chartLvrTiers(95)).toContain('lvr_90-95%')
    expect(chartLvrTiers(80)).not.toContain('lvr_80-90%')
    expect(chartLvrTiers(80)).toContain('lvr_0-80%')
    expect(chartLvrTiers(50)).not.toContain('lvr_50-60%')
    expect(chartLvrTiers(50.01)).not.toContain('lvr_0-50%')
    for (const value of [-0.01, 95.01, NaN]) expect(() => chartLvrTiers(value)).toThrow()
  })
})
