import { readFileSync } from 'node:fs'
import { resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { parseTermDepositRatesFromDetail } from '../src/ingest/cdr-savings'
import { normalizeInterestPayment } from '../src/ingest/normalize-savings'
import type { LenderConfig } from '../src/types'

const __dirname = dirname(fileURLToPath(import.meta.url))
const FIXTURES_DIR = resolve(__dirname, 'fixtures')

function loadRealCbaFarmManagementDetail(): Record<string, unknown> {
  const path = resolve(FIXTURES_DIR, 'real-cba-farm-management-td-detail.json')
  return JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>
}

const CBA_LENDER: LenderConfig = {
  code: 'cba',
  name: 'CBA',
  canonical_bank_name: 'Commonwealth Bank of Australia',
  register_brand_name: 'CommBank',
  seed_rate_urls: [],
  products_endpoint: 'https://api.commbank.com.au/public/cds-au/v1/banking/products',
}

const WESTPAC_LENDER: LenderConfig = {
  code: 'westpac',
  name: 'Westpac',
  canonical_bank_name: 'Westpac Banking Corporation',
  register_brand_name: 'Westpac',
  seed_rate_urls: [],
  products_endpoint: 'https://digital-api.westpac.com.au/cds-au/v1/banking/products',
}

const BANK_OF_MELBOURNE_LENDER: LenderConfig = {
  code: 'bankofmelbourne',
  name: 'Bank of Melbourne',
  canonical_bank_name: 'Bank of Melbourne',
  register_brand_name: 'Bank of Melbourne',
  seed_rate_urls: [],
  products_endpoint: 'https://api.bankofmelbourne.com.au/public/cds-au/v1/banking/products',
}

const ST_GEORGE_LENDER: LenderConfig = {
  code: 'stgeorge',
  name: 'St.George Bank',
  canonical_bank_name: 'St. George Bank',
  register_brand_name: 'St.George',
  seed_rate_urls: [],
  products_endpoint: 'https://api.stgeorge.com.au/public/cds-au/v1/banking/products',
}

// Real-shape Westpac term-deposit excerpt seen in production on 2026-03-21.
const WESTPAC_TD_DETAIL = {
  productId: 'TDTermDeposit',
  productCategory: 'TERM_DEPOSIT',
  name: 'Westpac Term Deposit',
  depositRates: [
    {
      rate: '0.0395',
      additionalValue: 'P12M',
      applicationType: 'MATURITY',
      additionalInfo: 'Interest paid at maturity.',
    },
    {
      rate: '0.001',
      additionalValue: 'P12M',
      applicationType: 'MATURITY',
      rateApplicabilityType: 'ONLINE_ONLY',
      additionalInfo: 'PLUS, an additional 0.10% p.a. online bonus applies when opened online.',
    },
  ],
}

describe('16 December term deposit payment disclosures', () => {
  const { cases, collectionDate } = JSON.parse(readFileSync(resolve(FIXTURES_DIR, 'real-td-payment-disclosures-20261216.json'), 'utf8'))

  it.each([
    ['BOQ Specialist', 'at_maturity'],
    ['Judo Bank', 'at_maturity'],
    ['CommBank', 'four_weekly'],
    ['Bank of Sydney', 'at_maturity'],
    ['Bank of China', 'at_maturity'],
    ['BNK Bank (Goldfields Money_BCHL)', 'at_maturity'],
    ['Bank First', 'unknown'],
    ['Horizon Bank', 'unknown'],
    ['Traditional Credit Union', 'unknown'],
    ['Beyond Bank Australia', 'conflicting'],
    ['BCU Bank', 'conflicting'],
    ['Defence Bank', 'conflicting'],
    ['P&N Bank', 'conflicting'],
  ])('reconciles %s payment clauses independently of the calculation interval', (provider, expected) => {
    const { disclosure } = cases[provider]
    expect(normalizeInterestPayment({
      ...disclosure, termDuration: disclosure.additionalValue, text: disclosure.additionalInfo,
    })).toBe(expected)
  })

  function parseDisclosure(provider: string) {
    const { sourceUrl, data } = cases[provider]
    return parseTermDepositRatesFromDetail({
      lender: {
        code: new URL(sourceUrl).hostname, name: provider, canonical_bank_name: provider,
        register_brand_name: provider, seed_rate_urls: [], products_endpoint: sourceUrl.slice(0, sourceUrl.lastIndexOf('/')),
      },
      detail: data, sourceUrl, collectionDate,
    })
  }

  it('recognises a single P119D payment at the end of a P119D term before rounding the term to months', () => {
    const rows = parseDisclosure('Australian Mutual Bank LTD')
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ termMonths: 4, interestPayment: 'at_maturity', interestRate: 5.2 })
  })

  it.each(['IMB Bank', 'The Capricornian'])('withholds competing %s rates when the payment is unresolved', provider => {
    expect(cases[provider].data.depositRates).toHaveLength(2)
    expect(parseDisclosure(provider)).toEqual([])
  })
})

describe('parseTermDepositRatesFromDetail', () => {
  it('keeps short fixed terms at maturity when the payment interval is not shorter than the term', () => {
    const fixture = loadRealCbaFarmManagementDetail()
    const rows = parseTermDepositRatesFromDetail({
      lender: CBA_LENDER,
      detail: fixture.data as Record<string, unknown>,
      sourceUrl: 'https://api.commbank.com.au/public/cds-au/v1/banking/products/f889dd909d1d44858a2f2ad839dcda89',
      collectionDate: '2026-03-09',
    })

    expect(rows.find((row) => row.termMonths === 3)?.interestPayment).toBe('at_maturity')
    expect(rows.find((row) => row.termMonths === 6)?.interestPayment).toBe('at_maturity')
    expect(rows.find((row) => row.termMonths === 13)?.interestPayment).toBe('annually')
    expect(rows.find((row) => row.termMonths === 24)?.interestPayment).toBe('semi_annually')
  })

  it('preserves all five payment options in the retained 12-month NAB disclosure', () => {
    const fixture = JSON.parse(readFileSync(resolve(FIXTURES_DIR, 'real-nab-td-payments-20261216.json'), 'utf8'))
    const sourceUrl = 'https://openbank.api.nab.com.au/cds-au/v1/banking/products'
    const rows = parseTermDepositRatesFromDetail({
      lender: { code: 'nab', name: 'NAB', canonical_bank_name: 'National Australia Bank',
        register_brand_name: 'NAB', seed_rate_urls: [], products_endpoint: sourceUrl },
      detail: fixture.data,
      sourceUrl: sourceUrl + '/' + fixture.data.productId,
      collectionDate: fixture.collectionDate,
    })
    expect(rows).toHaveLength(5)
    expect(Object.fromEntries(rows.map(row => [row.interestPayment, row.interestRate]))).toEqual({
      annually: 5.3, at_maturity: 5.3, semi_annually: 5.25, quarterly: 5.2, monthly: 5.2,
    })
  })

  it('drops standalone online bonus rows so only the real td rate is stored', () => {
    const rows = parseTermDepositRatesFromDetail({
      lender: WESTPAC_LENDER,
      detail: WESTPAC_TD_DETAIL,
      sourceUrl: 'https://digital-api.westpac.com.au/cds-au/v1/banking/products/TDTermDeposit',
      collectionDate: '2026-03-21',
    })

    expect(rows).toHaveLength(1)
    expect(rows[0]).toEqual(
      expect.objectContaining({
        productId: 'TDTermDeposit',
        termMonths: 12,
        interestRate: 3.95,
        interestPayment: 'at_maturity',
      }),
    )
  })

  /**
   * BOM/STG (Westpac group) payloads can expose headline P12M maturity plus ONLINE_ONLY rate ~0.1% on the same
   * tenor without "bonus"/"additional" wording. Rows collide on historical_term_deposit_rates upserts; depositRates
   * array order flipped the stored daily rate prior to deterministic dedupe.
   */
  it('keeps headline rate when ONLINE_ONLY scaffold has no ancillary text matching adjunct filter', () => {
    const detail = {
      productId: 'BOMTDTermDeposit',
      productCategory: 'TERM_DEPOSIT',
      name: 'Bank of Melbourne Term Deposit',
      depositRates: [
        {
          rate: '0.051',
          additionalValue: 'P12M',
          applicationType: 'MATURITY',
          additionalInfo: 'Interest paid at maturity.',
        },
        {
          rate: '0.001',
          additionalValue: 'P12M',
          applicationType: 'MATURITY',
          rateApplicabilityType: 'ONLINE_ONLY',
          additionalInfo: '',
        },
      ],
    }

    const rows = parseTermDepositRatesFromDetail({
      lender: BANK_OF_MELBOURNE_LENDER,
      detail,
      sourceUrl: 'https://api.bankofmelbourne.com.au/public/cds-au/v1/banking/products/BOMTDTermDeposit',
      collectionDate: '2026-04-29',
    })

    expect(rows).toHaveLength(1)
    expect(rows[0]).toEqual(
      expect.objectContaining({
        productId: 'BOMTDTermDeposit',
        termMonths: 12,
        interestRate: 5.1,
        interestPayment: 'at_maturity',
      }),
    )
  })

  /** Adjunct copy may reference an extra percentage without using the literal word bonus. */
  it('drops adjunct row when ONLINE_ONLY scaffold uses additional % wording without bonus', () => {
    const detail = {
      productId: 'STGTDTermDeposit',
      productCategory: 'TERM_DEPOSIT',
      name: 'St.George Term Deposit',
      depositRates: [
        {
          rate: '0.051',
          additionalValue: 'P12M',
          applicationType: 'MATURITY',
          additionalInfo: 'Interest paid at maturity.',
        },
        {
          rate: '0.001',
          additionalValue: 'P12M',
          applicationType: 'MATURITY',
          rateApplicabilityType: 'ONLINE_ONLY',
          additionalInfo: 'An extra 0.10% p.a. applies when you open online.',
        },
      ],
    }

    const rows = parseTermDepositRatesFromDetail({
      lender: ST_GEORGE_LENDER,
      detail,
      sourceUrl: 'https://api.stgeorge.com.au/public/cds-au/v1/banking/products/STGTDTermDeposit',
      collectionDate: '2026-04-29',
    })

    expect(rows).toHaveLength(1)
    expect(rows[0]?.interestRate).toBe(5.1)
  })
})
