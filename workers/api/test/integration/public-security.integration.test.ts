import { SELF, env } from 'cloudflare:test'
import { describe, expect, it } from 'vitest'

describe('public security compatibility', () => {
  it('returns stable 403 payload for public log routes', async () => {
    for (const path of ['/api/home-loan-rates/logs', '/api/home-loan-rates/logs/stats']) {
      const response = await SELF.fetch(`https://example.com${path}`)
      expect(response.status).toBe(403)
      const json = (await response.json()) as {
        ok?: boolean
        error?: { code?: string }
      }
      expect(json.ok).toBe(false)
      expect(json.error?.code).toBe('PUBLIC_LOGS_DISABLED')
    }
  })

  it('requires admin authentication for admin routes', async () => {
    const response = await SELF.fetch('https://example.com/api/home-loan-rates/admin/runs')
    expect(response.status).toBe(401)
  })

  it('keeps validation errors out of the public series cache', async () => {
    const response = await SELF.fetch('https://example.com/api/economic-data/series?preset=invalid')
    expect(response.status).toBe(400)
    expect(await response.json()).toMatchObject({ ok: false, error: { code: 'INVALID_SERIES' } })
    expect(response.headers.get('cache-control')).toContain('no-store')
    expect(response.headers.get('cache-control')).not.toContain('s-maxage')
  })

  it('overrides public caching on an unhandled read failure and caches the recovered response', async () => {
    const url = 'https://example.com/api/economic-data/catalog'
    // The route sets its success TTL before reading D1. Interrupt that read
    // in the local test database, keeping the real handler and cache policy.
    await env.DB.prepare('ALTER TABLE economic_series_status RENAME TO offline_series_status').run()
    try {
      const response = await SELF.fetch(url)
      expect(response.status).toBe(500)
      expect(await response.json()).toMatchObject({ ok: false, error: { code: 'INTERNAL_ERROR' } })
      const policy = response.headers.get('cache-control')
      expect(policy).toContain('no-store')
      expect(policy).not.toMatch(/public|s-maxage|stale-while-revalidate/)
    } finally {
      await env.DB.prepare('ALTER TABLE offline_series_status RENAME TO economic_series_status').run()
    }
    const recovered = await SELF.fetch(url)
    expect(recovered.status).toBe(200)
    expect(await recovered.json()).toMatchObject({ ok: true })
    expect(recovered.headers.get('cache-control')).toBe('public, s-maxage=3600, stale-while-revalidate=7200')
  })
})