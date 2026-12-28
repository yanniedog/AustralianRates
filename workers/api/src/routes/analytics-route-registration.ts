import type { Context, Hono } from 'hono'
import {
  getCachedOrCompute,
  resolveDefaultChartCacheScope,
  resolveChartDateRangeFromDb,
  type ChartCacheScope,
  type ChartCacheSection,
} from '../db/chart-cache'
import { queryLatestSectionMaxCollectionDate } from '../db/public-cache-support'
import { getCachedOrComputeSnapshot } from '../db/snapshot-cache'
import { getReadDb } from '../db/read-db'
import type { AppContext } from '../types'
import { buildGroupedChartRows } from '../utils/chart-row-groups'
import { log } from '../utils/logger'
import { jsonError, withPublicCache } from '../utils/http'
import { isPublicLiveD1FallbackDisabled } from '../utils/d1-budget'
import { chartEndDate } from '../db/analytics/change-reads'
import type { ChartWindow } from '../utils/chart-window'
import type { PublicQueryParams } from '../utils/query-params'
import { defaultPublicSnapshotScopeForQuery } from '../pipeline/public-package-scopes'
import {
  parseAnalyticsRepresentation,
  type AnalyticsRepresentation,
} from './analytics-route-utils'
import type { ResolvedAnalyticsRows } from './analytics-data'

const CHART_CACHE_MAX_AGE = 300

type AnalyticsDbs = {
  canonicalDb: D1Database
  analyticsDb: D1Database
}

type AnalyticsFilters = Record<string, unknown> & {
  startDate?: string
  endDate?: string
  chartWindow?: ChartWindow | null
}

type AnalyticsResult = Pick<ResolvedAnalyticsRows, 'rows' | 'representation' | 'fallbackReason'>

type AnalyticsRouteOptions<TFilters extends AnalyticsFilters> = {
  section: ChartCacheSection
  buildFilters: (query: PublicQueryParams) => TFilters
  collectRowsResolved: (
    dbs: AnalyticsDbs,
    representation: AnalyticsRepresentation,
    filters: TFilters,
  ) => Promise<AnalyticsResult>
}

function toQueryParams(input: PublicQueryParams): PublicQueryParams {
  const params: PublicQueryParams = {}
  for (const [key, value] of Object.entries(input)) {
    params[key] = value == null ? undefined : String(value)
  }
  return params
}

function wantsCompactRows(query: PublicQueryParams): boolean {
  const value = String(query.compact || '').trim().toLowerCase()
  return value === '1' || value === 'true' || value === 'yes' || value === 'on'
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : null
}

async function getPackagedCompactSeries(
  c: Context<AppContext>,
  section: ChartCacheSection,
  representation: AnalyticsRepresentation,
  params: PublicQueryParams,
  latestAvailableCollectionDate: string | null,
): Promise<{ payload: Record<string, unknown>; cache: 'kv' | 'd1' | 'live'; scope: ChartCacheScope } | null> {
  if (!wantsCompactRows(params) || representation !== 'day') return null
  const scope = defaultPublicSnapshotScopeForQuery(section, params)
  if (!scope) return null
  try {
    const snapshot = await getCachedOrComputeSnapshot(
      c.env,
      section,
      scope,
      async () => {
        throw new Error('snapshot_live_compute_disabled')
      },
      {
        allowD1Fallback: false,
        allowLiveCompute: false,
        latestAvailableCollectionDate,
      },
    )
    const entry = asRecord(asRecord(snapshot.data)?.analyticsSeries)
    if (!entry || entry.ok !== true || entry.rows_format !== 'grouped_v1') return null
    return { payload: entry, cache: snapshot.fromCache, scope }
  } catch {
    return null
  }
}

export function clampAnalyticsFiltersToToday<TFilters extends AnalyticsFilters>(
  filters: TFilters, now: Date, timeZone?: string,
): TFilters {
  const startDate = typeof filters.startDate === 'string' ? filters.startDate.trim() : ''
  const rawEndDate = typeof filters.endDate === 'string' ? filters.endDate.trim() : ''
  const endDate = chartEndDate(rawEndDate, now, timeZone)
  const nextStartDate = startDate && startDate <= endDate ? startDate : endDate
  return {
    ...filters,
    startDate: nextStartDate,
    endDate,
  }
}

async function handleAnalyticsRequest<TFilters extends AnalyticsFilters>(
  c: Context<AppContext>,
  options: AnalyticsRouteOptions<TFilters>,
  merged: PublicQueryParams,
) {
  const requestedRepresentation = parseAnalyticsRepresentation(merged.representation)
  const db = getReadDb(c)
  const dbs = { canonicalDb: db, analyticsDb: db }
  const baseFilters = options.buildFilters(merged)
  if (options.section === 'savings' || options.section === 'term_deposits') {
    Object.assign(baseFilters, { seriesKey: merged.series_key, productKey: merged.product_key })
  }
  const params = toQueryParams(merged)
  const couldUsePublicCache =
    Boolean(defaultPublicSnapshotScopeForQuery(options.section, params)) ||
    Boolean(resolveDefaultChartCacheScope(options.section, params))
  const latestAvailableCollectionDate = couldUsePublicCache
    ? await queryLatestSectionMaxCollectionDate(db, options.section)
    : null

  const packaged = await getPackagedCompactSeries(
    c,
    options.section,
    requestedRepresentation,
    params,
    latestAvailableCollectionDate,
  )
  if (packaged) {
    withPublicCache(c, CHART_CACHE_MAX_AGE)
    if (c.req.method === 'GET') {
      c.header('X-AR-Cache', packaged.cache)
      c.header('X-AR-Snapshot-Scope', packaged.scope)
      c.header('X-AR-Analytics-Source', 'snapshot')
    }
    return c.json(packaged.payload)
  }

  const liveAllowed = !(await isPublicLiveD1FallbackDisabled(c.env))
  const seriesStarted = Date.now()
  let result: Awaited<ReturnType<typeof getCachedOrCompute>>
  try {
    result = await getCachedOrCompute(
      c.env,
      options.section,
      requestedRepresentation,
      params,
      () =>
        Promise.resolve()
          .then(async () => {
            const resolvedFilters = clampAnalyticsFiltersToToday(
              (
                baseFilters.startDate && baseFilters.endDate
                  ? baseFilters
                  : (await resolveChartDateRangeFromDb(dbs.canonicalDb, options.section, baseFilters, {
                    window: baseFilters.chartWindow ?? null,
                  }))
              ) as TFilters,
              new Date(), c.env.MELBOURNE_TIMEZONE || undefined,
            )
            return options.collectRowsResolved(dbs, requestedRepresentation, resolvedFilters)
          })
          .then((rows) => ({
            rows: rows.rows,
            representation: rows.representation,
            fallbackReason: rows.fallbackReason,
          })),
      {
        allowLiveCompute: liveAllowed,
        latestAvailableCollectionDate,
      },
    )
  } catch (error) {
    if (!liveAllowed) {
      return jsonError(
        c,
        503,
        'PUBLIC_LIVE_D1_FALLBACK_DISABLED',
        'Live chart data is temporarily restricted by D1 usage guardrails. Cached data will be served when available.',
      )
    }
    throw error
  }
  const seriesElapsedMs = Date.now() - seriesStarted
  if (seriesElapsedMs >= 8000) {
    log.warn('public', 'analytics_series_slow', {
      code: 'analytics_series_slow',
      context: {
        section: options.section,
        representation: requestedRepresentation,
        ms: seriesElapsedMs,
        fromCache: result.fromCache,
        rowCount: result.rows.length,
        compact: wantsCompactRows(merged),
      },
    })
  }
  const compactRows = wantsCompactRows(merged) ? buildGroupedChartRows(result.rows) : null

  withPublicCache(c, CHART_CACHE_MAX_AGE)
  if (c.req.method === 'GET') {
    c.header('X-AR-Cache', result.fromCache)
  }
  return c.json({
    ok: true,
    representation: result.representation,
    requested_representation: requestedRepresentation,
    fallback_reason: result.fallbackReason,
    count: result.rows.length,
    total: result.rows.length,
    rows: compactRows ? [] : result.rows,
    rows_format: compactRows ? 'grouped_v1' : 'flat_v1',
    grouped_rows: compactRows,
  })
}

export function registerAnalyticsRoutes<TFilters extends AnalyticsFilters>(
  publicRoutes: Hono<AppContext>,
  options: AnalyticsRouteOptions<TFilters>,
): void {
  publicRoutes.get('/analytics/series', async (c) =>
    handleAnalyticsRequest(c, options, { ...c.req.query() } as PublicQueryParams),
  )

  publicRoutes.post('/analytics/pivot', async (c) => {
    const body =
      (await c.req.json<Record<string, string | undefined>>().catch(() => ({}))) as PublicQueryParams
    return handleAnalyticsRequest(c, options, {
      ...c.req.query(),
      ...body,
    } as PublicQueryParams)
  })
}
