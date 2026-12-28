import type { ActiveCdrProductRef } from './active-cdr-products'
import { log } from '../utils/logger'

const endpoint = 'https://pub.cdr-sme.amp.com.au/api/cds-au/v1/banking/products'
// Exact HTTP 400 detail response from the 25 unlisted AMP GO identifiers.
// Re-probe on a body change. A status, similar name or generic error is insufficient.
const missingDetailHash = '396eff2e8a8bc1d37e0eab5b4a8eceb1750fcef986d20df76f5bce15deba712c'

type IndexPage = { sourceUrl: string; status: number; body: string }

export function completeAmpIndex(pages: IndexPage[]): Set<string> | null {
  const page = pages[0]
  if (pages.length !== 1 || page.status !== 200 || page.sourceUrl !== endpoint) return null
  try {
    const payload = JSON.parse(page.body)
    const items = payload?.data?.products
    if (!Array.isArray(items) || !items.length || payload.errors?.length || payload.errorCode || payload.errorMessage ||
        payload.links?.self !== endpoint || payload.links.next || payload.meta?.totalPages !== 1 ||
        payload.meta.totalRecords !== items.length) return null
    const ids = new Set<string>()
    for (const item of items) {
      const id = item?.productId
      if (typeof id !== 'string' || !id.trim() || id.trim() !== id || ids.has(id)) return null
      ids.add(id)
    }
    return ids
  } catch {
    return null
  }
}

// Use only the most recent event at this source, including non-400s. An intervening
// success, outage, different error or a gap of seven days restores the ordinary probe.
const recentMissing = `SELECT e.product_id, e.collection_date
  FROM json_each(?1) ids
  JOIN fetch_events e ON e.id = (
    SELECT f.id FROM fetch_events f
    WHERE f.source_type = 'cdr_product_detail' AND f.source_url = ?2 || '/' || ids.value
    ORDER BY f.fetched_at DESC, f.id DESC LIMIT 1
  )
  WHERE e.lender_code = 'amp' AND e.product_id = ids.value AND e.dataset_kind = ?3
    AND e.http_status = 400 AND e.content_hash = ?4
    AND e.collection_date = date(e.collection_date)
    AND e.collection_date > date(?5, '-7 days') AND e.collection_date < date(?5)`

type ProbeContext = {
  runId: string
  dataset: 'savings' | 'term_deposits'
  collectionDate: string
  listed: Set<string> | null
}

export async function eligibleAmpSupplements(
  db: D1Database,
  refs: ActiveCdrProductRef[],
  { runId, dataset, collectionDate, listed }: ProbeContext,
): Promise<ActiveCdrProductRef[]> {
  if (!listed?.size) return refs
  const absent = refs
    .filter(ref => ref.endpointUrl === endpoint && !listed.has(ref.productId) && /^[a-f0-9-]{36}$/.test(ref.productId))
    .map(ref => ref.productId)
  if (!absent.length) return refs
  try {
    const result = await db.prepare(recentMissing)
      .bind(JSON.stringify(absent), endpoint, dataset, missingDetailHash, collectionDate)
      .all<{ product_id: string; collection_date: string }>()
    if (!result.success || !result.results.length) return refs
    const deferred = new Set(result.results.map(row => row.product_id))
    for (const row of result.results) {
      log.warn('consumer', 'amp_unlisted_detail_cooldown', {
        runId, lenderCode: 'amp',
        context: `dataset=${dataset} product=${row.product_id} missing_on=${row.collection_date} body_sha256=${missingDetailHash}`,
      })
    }
    return refs.filter(ref => ref.endpointUrl !== endpoint || !deferred.has(ref.productId))
  } catch {
    log.warn('consumer', 'amp_cooldown_lookup_failed', { runId, lenderCode: 'amp', context: `dataset=${dataset}` })
    return refs
  }
}
