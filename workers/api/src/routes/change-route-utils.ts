import type { DatasetKind } from '../../../../packages/shared/src/index.js'
import { queryAnalyticsRateChanges } from '../db/analytics/change-reads'
import { analyticsProjectionReady } from '../db/analytics/readiness'
import { log } from '../utils/logger'

type ChangeQueryResult = {
  total: number
  rows: Array<Record<string, unknown>>
}

export type ChangeWindowQuery = {
  windowStartDate?: string
  windowDays?: number
}

export type ChangeListQueryInput = {
  limit?: number
  offset?: number
  windowStartDate?: string
}

const YMD_RE = /^\d{4}-\d{2}-\d{2}$/

function toYmdUtc(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10)
}

/** Parse optional window_start (YYYY-MM-DD) or window_days (1–365) for public /changes. */
export function parseChangeWindowQuery(
  q: Record<string, string | undefined>,
): ChangeWindowQuery {
  const explicit = String(q.window_start || '').trim()
  if (YMD_RE.test(explicit)) {
    return { windowStartDate: explicit }
  }
  const days = Math.floor(Number(q.window_days || 0))
  if (!Number.isFinite(days) || days <= 0) return {}
  const clamped = Math.min(365, Math.max(1, days))
  const startMs = Date.now() - (clamped - 1) * 24 * 60 * 60 * 1000
  return { windowStartDate: toYmdUtc(startMs), windowDays: clamped }
}

export async function queryChangesWithFallback(
  canonicalDb: D1Database,
  analyticsDb: D1Database,
  dataset: DatasetKind,
  input: ChangeListQueryInput,
  queryLegacyChanges: (
    db: D1Database,
    input: { limit?: number; offset?: number; maxLimit?: number; windowStartDate?: string },
  ) => Promise<ChangeQueryResult>,
): Promise<{ source: 'optimized' | 'legacy'; result: ChangeQueryResult }> {
  const ready = await analyticsProjectionReady(analyticsDb, dataset)
  if (ready) {
    try {
      return {
        source: 'optimized',
        result: await queryAnalyticsRateChanges(analyticsDb, dataset, input),
      }
    } catch (error) {
      const message = (error as Error)?.message || String(error)
      const knownDetailColumns = ['security_purpose', 'repayment_type', 'rate_structure', 'lvr_tier', 'feature_set']
      const isSchemaMismatch =
        message.includes('no such column') &&
        knownDetailColumns.some((col) => message.includes(col))
      if (isSchemaMismatch) {
        log.warn('public', 'analytics_change_query_schema_mismatch', {
          code: 'analytics_change_query_schema_mismatch',
          context: JSON.stringify({ dataset, message }),
        })
      } else {
        log.error('public', 'analytics_change_query_failed', {
          code: 'analytics_change_query_failed',
          context: JSON.stringify({ dataset, message }),
        })
      }
    }
  }

  return {
    source: 'legacy',
    result: await queryLegacyChanges(canonicalDb, { ...input, maxLimit: 1000 }),
  }
}

export async function queryIntegritySafely<T>(
  dataset: DatasetKind,
  queryIntegrity: () => Promise<T>,
): Promise<T | null> {
  try {
    return await queryIntegrity()
  } catch (error) {
    log.error('public', 'rate_change_integrity_failed', {
      context: JSON.stringify({
        dataset,
        message: (error as Error)?.message || String(error),
      }),
    })
    return null
  }
}
