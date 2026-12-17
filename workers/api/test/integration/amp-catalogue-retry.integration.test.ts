import { env } from 'cloudflare:test'
import { describe, expect, it } from 'vitest'
import { completeAmpIndex, eligibleAmpSupplements } from '../../src/db/amp-catalogue-retry'
import indexBody from '../fixtures/amp-go-list-v5.json?raw'
import missingBody from '../fixtures/amp-go-missing-v7.json?raw'

// Original public AMP Bank GO bytes on 18 December 2026. This 12 month business TD
// was present in the website catalogue but its identifier was last seen in April.
const endpointUrl = 'https://pub.cdr-sme.amp.com.au/api/cds-au/v1/banking/products'
const productId = '67d891ef-0e63-44fd-9d0b-e1ae422ee42f'
const refs = [{ productId, endpointUrl }]
const page = { sourceUrl: endpointUrl, status: 200, body: indexBody }
const listed = completeAmpIndex([page])
const runId = 'amp-catalogue-' + crypto.randomUUID()

describe('AMP catalogue supplement retries', () => {
  it('requires the complete unfiltered source before applying a cooldown', () => {
    expect(listed?.size).toBe(9)
    expect(listed?.has(productId)).toBe(false)
    expect(listed?.has('0dd854d7-8c62-47bb-a7e6-a5836b88307d')).toBe(true)
    expect(completeAmpIndex([])).toBeNull()
    expect(completeAmpIndex([page, page])).toBeNull()
    expect(completeAmpIndex([{ ...page, sourceUrl: endpointUrl + '?page=1' }])).toBeNull()
    expect(completeAmpIndex([{ ...page, body: indexBody.slice(0, -10) }])).toBeNull()
  })

  it('requires the exact detail error, expires in seven days and leaves presence untouched', async () => {
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(missingBody))
    const missingHash = Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('')
    const probe = (collectionDate: string, ids = listed) => eligibleAmpSupplements(env.DB, refs, {
      runId, dataset: 'term_deposits', listed: ids, collectionDate,
    })
    const record = env.DB.prepare(
      `INSERT INTO fetch_events
        (run_id, lender_code, dataset_kind, source_type, source_url, product_id, collection_date, http_status, content_hash)
       VALUES (?1, 'amp', 'term_deposits', 'cdr_product_detail', ?2, ?3, '2026-12-18', ?4, ?5)`,
    )
    const url = endpointUrl + '/' + productId
    // Same identifier, same observation date. The old v6 request failed on the header.
    const rejectedHash = '440463cb78e0c65d0ba4e379b20d5594aede066d3c93f20d4eb68ef92d6a39be'
    await record.bind(runId, url, productId, 406, rejectedHash).run()
    expect(await probe('2026-12-19')).toEqual(refs)
    await record.bind(runId, url, productId, 400, missingHash).run()
    expect(await probe('2026-12-18')).toEqual(refs)
    expect(await probe('2026-12-19', null)).toEqual(refs)
    expect(await probe('2026-12-19', new Set([productId]))).toEqual(refs)
    expect(await probe('2026-12-19')).toEqual([])
    expect(await probe('2026-12-24')).toEqual([])
    expect(await probe('2026-12-25')).toEqual(refs)
    await record.bind(runId, url, productId, 406, rejectedHash).run()
    expect(await probe('2026-12-19')).toEqual(refs)
    expect(await env.DB.prepare('SELECT * FROM product_presence_status WHERE product_id = ?1').bind(productId).first()).toBeNull()
  })
})
