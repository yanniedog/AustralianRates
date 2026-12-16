import { savingsTierLabels } from '../src/db/savings/filters'
import { describe, expect, it } from 'vitest'
import {
  cleanConditionsText,
  presentCoreRowFields,
  presentHomeLoanRow,
  presentSavingsRow,
  presentTdRow,
} from '../src/utils/row-presentation'

describe('row presentation', () => {
  it('preserves finite Great Southern stepped boundaries and raw filter identity', () => {
    const row = { bank_name: 'Great Southern Bank', deposit_tier: '$5.0k-$1000.0m', min_balance: 4999.99, max_balance: 999999999.99 }
    expect(presentSavingsRow(row).deposit_tier_display).toBe('$4,999.99 to $999,999,999.99')
    expect(savingsTierLabels([row, { ...row }])).toEqual({ [row.deposit_tier]: '$4,999.99 to $999,999,999.99' })
    expect(savingsTierLabels([row, { ...row, min_balance: 5000 }, row])).toEqual({})
    expect(presentSavingsRow({ ...row, min_balance: 0, max_balance: 4999.99 }).deposit_tier_display).toBe('$0 to $4,999.99')
  })

  it('withholds the global label when an open and a finite range share a key', () => {
    const row = { bank_name: 'ING', deposit_tier: '$2m-$1000000m', min_balance: 2000000.01, max_balance: 999999999999.99 }
    expect(savingsTierLabels([row])[row.deposit_tier]).toBe('Over $2m')
    expect(savingsTierLabels([row, { ...row, bank_name: 'Other' }])).toEqual({})
  })

  it('canonicalizes legacy retrieval_type values to present scrape', () => {
    const row = presentHomeLoanRow({
      retrieval_type: 'cdr_live',
      data_quality_flag: 'cdr_live',
      source_url: 'https://api.bank.example/products',
    })

    expect(row.retrieval_type).toBe('cdr_live')
    expect(row.retrieval_type_canonical).toBe('present_scrape_same_date')
    expect(row.retrieval_type_display).toBe('Present scrape (same date)')
  })

  it('treats wayback rows as historical regardless of retrieval_type value', () => {
    const row = presentSavingsRow({
      retrieval_type: 'cdr_live',
      data_quality_flag: 'ok',
      source_url: 'https://web.archive.org/web/20200101000000/https://example.com',
    })

    expect(row.retrieval_type_canonical).toBe('historical_scrape')
    expect(row.retrieval_type_display).toBe('Historical scrape')
  })

  it('maps mortgage enum values to readable display labels', () => {
    const row = presentHomeLoanRow({
      security_purpose: 'owner_occupied',
      repayment_type: 'principal_and_interest',
      rate_structure: 'fixed_1yr',
      lvr_tier: 'lvr_=60%',
      feature_set: 'premium',
    })

    expect(row.security_purpose_display).toBe('Owner occupied')
    expect(row.repayment_type_display).toBe('Principal & Interest')
    expect(row.rate_structure_display).toBe('Fixed 1 year')
    expect(row.lvr_tier_display).toBe('<=60%')
    expect(row.feature_set_display).toBe('Premium')
  })

  it('shows lvr_unspecified as not specified', () => {
    const row = presentHomeLoanRow({
      lvr_tier: 'lvr_unspecified',
    })

    expect(row.lvr_tier_display).toBe('Not specified')
  })

  it('shows lvr_standard_reference as standard base rate', () => {
    const row = presentHomeLoanRow({
      lvr_tier: 'lvr_standard_reference',
    })

    expect(row.lvr_tier_display).toBe('Standard base rate')
  })

  it('normalizes savings and td deposit tier display formatting', () => {
    const savings = presentSavingsRow({
      deposit_tier: '$50k-$100.0k',
      min_balance: null,
      max_balance: null,
    })
    const td = presentTdRow({
      deposit_tier: '$100k-$250.0k',
      min_deposit: 100000,
      max_deposit: 250000,
    })

    expect(savings.deposit_tier_display).toBe('$50k to $100k')
    expect(td.deposit_tier_display).toBe('$100k to $250k')
  })

  it.each([
    ['Suncorp Bank', '$500k-$1000000.0m', 500_000, 999_999_999_999, '$500k+'],
    ['ING', '$2.0m-$1000000.0m', 2_000_000.01, 999_999_999_999.99, 'Over $2m'],
  ])('shows the disclosed open-ended savings tier for %s', (bank, key, min, max, label) => {
    const row = presentSavingsRow({ bank_name: bank, deposit_tier: key, min_balance: min, max_balance: max })

    expect(row.deposit_tier_display).toBe(label)
    expect(row.deposit_tier).toBe(key)
    expect(row.max_balance).toBe(max)
  })

  it('cleans conditions by removing machine fragments and duplicates', () => {
    const cleaned = cleanConditionsText('PT3M | Bonus when you deposit monthly | Bonus when you deposit monthly | ')
    expect(cleaned).toBe('Bonus when you deposit monthly')
  })

  it('derives core row fields without source_url fallback and with retrieved_at alias', () => {
    const row = presentCoreRowFields({
      source_url: 'https://example.com/rates',
      parsed_at: '2026-02-25 06:17:08',
      published_at: '',
      first_retrieved_at: '2026-02-20 01:02:03',
      rate_confirmed_at: '2026-02-25 06:17:08',
      is_removed: 0,
    })

    expect(row.product_url).toBe('')
    expect(row.retrieved_at).toBe('2026-02-25 06:17:08')
    expect(row.published_at).toBe('')
    expect(row.found_at).toBe('2026-02-20 01:02:03')
    expect(row.rate_confirmed_at).toBe('2026-02-25 06:17:08')
    expect(row.is_removed).toBe(false)
  })

  it('surfaces product_code and derives a series_key fallback', () => {
    const row = presentCoreRowFields({
      bank_name: 'ANZ',
      product_id: 'anz-1',
      product_code: 'anz-1',
      account_type: 'savings',
      rate_type: 'bonus',
      deposit_tier: 'all',
      source_url: 'https://example.com/rates',
      parsed_at: '2026-02-25 06:17:08',
    })

    expect(row.product_code).toBe('anz-1')
    expect(row.series_key).toBe('ANZ|anz-1|savings|bonus|all')
  })

  it('normalizes removed flags and keeps removed timestamp', () => {
    const row = presentCoreRowFields({
      source_url: 'https://example.com/rates',
      parsed_at: '2026-02-25 06:17:08',
      found_at: '2026-02-20 01:02:03',
      is_removed: '1',
      removed_at: '2026-02-26 00:00:00',
    })

    expect(row.found_at).toBe('2026-02-20 01:02:03')
    expect(row.is_removed).toBe(true)
    expect(row.removed_at).toBe('2026-02-26 00:00:00')
  })

  it('falls back to parsed_at for found_at when found_at and first_retrieved_at are missing', () => {
    const row = presentCoreRowFields({
      source_url: 'https://example.com/rates',
      parsed_at: '2026-02-25 06:17:08',
    })

    expect(row.found_at).toBe('2026-02-25 06:17:08')
  })

  it('derives published_at from wayback snapshot timestamp when missing', () => {
    const row = presentCoreRowFields({
      source_url: 'https://web.archive.org/web/20200102030405/https://example.com/rates',
      published_at: null,
      parsed_at: '2026-02-25 06:17:08',
    })

    expect(row.published_at).toBe('2020-01-02T03:04:05Z')
  })

  it('normalizes provider published_at to ISO UTC when present', () => {
    const row = presentCoreRowFields({
      source_url: 'https://example.com/rates',
      product_url: 'https://example.com/product',
      published_at: '2026-02-25T17:30:45+11:00',
      parsed_at: '2026-02-25 06:17:08',
    })

    expect(row.product_url).toBe('https://example.com/product')
    expect(row.published_at).toBe('2026-02-25T06:30:45.000Z')
  })
})
