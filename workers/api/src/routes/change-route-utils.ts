import type { DatasetKind } from '../../../../packages/shared/src/index.js'
import { MELBOURNE_TIMEZONE } from '../constants'
import { queryAnalyticsRateChanges } from '../db/analytics/change-reads'
import { analyticsProjectionReady } from '../db/analytics/readiness'
import { addDays } from '../economic/parser-utils'
import { getMelbourneNowParts } from '../utils/time'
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

/** True when value is a real Gregorian calendar YYYY-MM-DD. */
export function isRealYmd(value: string): boolean {
  if (!YMD_RE.test(value)) return false
  const [year, month, day] = value.split('-').map(Number)
  const dt = new Date(Date.UTC(year, month - 1, day))
  return (
    dt.getUTCFullYear() === year &&
    dt.getUTCMonth() === month - 1 &&
    dt.getUTCDate() === day
  )
}

function melbourneWindowStart(windowDays: number, now = new Date()): string {
  const today = getMelbourneNowParts(now, MELBOURNE_TIMEZONE).date
  return addDays(today, -(windowDays - 1))
}

/** Parse optional window_start (YYYY-MM-DD) or window_days (1–365) for public /changes. */
export function parseChangeWindowQuery(
  q: Record<string, string | undefined>,
  now = new Date(),
): ChangeWindowQuery {
  const explicit = String(q.window_start || '').trim()
  const requestedDays = Number(q.window_days || 0)
  const days = Math.floor(requestedDays)
  const clamped = Number.isFinite(days) && days > 0
    ? Math.min(365, Math.max(1, days)) : undefined
  if (isRealYmd(explicit)) {
    // Preserve the explicit lower bound. Affirm duration only when both
    // request fields agree with the same Melbourne-calendar window.
    if (clamped !== undefined && requestedDays === clamped
        && explicit === melbourneWindowStart(clamped, now)) {
      return { windowStartDate: explicit, windowDays: clamped }
    }
    return { windowStartDate: explicit }
  }
  if (clamped === undefined) return {}
  return { windowStartDate: melbourneWindowStart(clamped, now), windowDays: clamped }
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
