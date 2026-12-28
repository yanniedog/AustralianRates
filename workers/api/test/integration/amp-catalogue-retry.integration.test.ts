import { env } from 'cloudflare:test'
import { describe, expect, it } from 'vitest'
import { completeAmpIndex, eligibleAmpSupplements } from '../../src/db/amp-catalogue-retry'
import { ensureProductDetailFetchEventId } from '../../src/queue/consumer/detail-fetch-event'
import indexBody from '../fixtures/amp-go-list-v5.json?raw'
import missingBody from '../fixtures/amp-go-missing-v7.json?raw'
import rejectedBody from '../fixtures/amp-go-rejected-v6.json?raw'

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
    const probe = (collectionDate: string, ids = listed) => eligibleAmpSupplements(env.DB, refs, {
      runId, dataset: 'term_deposits', listed: ids, collectionDate,
    })
    const record = (httpStatus: number, payload: string) => ensureProductDetailFetchEventId(env, {
      runId, productId, httpStatus, payload, lenderCode: 'amp', dataset: 'term_deposits',
      jobKind: 'product_detail_fetch', sourceType: 'cdr_product_detail',
      sourceUrl: endpointUrl + '/' + productId, collectionDate: '2026-12-18',
    })
    // Same identifier, same observation date. The old v6 request failed on the header.
    await record(406, rejectedBody)
    expect(await probe('2026-12-19')).toEqual(refs)
    await record(400, missingBody)
    expect(await probe('2026-12-18')).toEqual(refs)
    expect(await probe('2026-12-19', null)).toEqual(refs)
    expect(await probe('2026-12-19', new Set([productId]))).toEqual(refs)
    expect(await probe('2026-12-19')).toEqual([])
    expect(await probe('2026-12-24')).toEqual([])
    expect(await probe('2026-12-25')).toEqual(refs)
    await record(406, rejectedBody)
    expect(await probe('2026-12-19')).toEqual(refs)
    expect(await env.DB.prepare('SELECT * FROM product_presence_status WHERE product_id = ?1').bind(productId).first()).toBeNull()
  })
})
