import { afterEach, describe, expect, it, vi } from 'vitest'
import { isRealYmd, parseChangeWindowQuery } from '../src/routes/change-route-utils'

describe('parseChangeWindowQuery', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('accepts explicit real window_start YYYY-MM-DD', () => {
    expect(parseChangeWindowQuery({ window_start: '2026-11-28' })).toEqual({
      windowStartDate: '2026-11-28',
    })
  })

  it('affirms both window fields from the real 2026-12-25 public changes request', () => {
    // Real seven-day changes page: evidence receipt checked at 00:13:20.432Z;
    // the retained service response lacked both metadata fields.
    const capturedAt = new Date('2026-12-25T00:13:20.432Z')
    expect(parseChangeWindowQuery({ window_start: '2026-12-19', window_days: '7' }, capturedAt)).toEqual({
      windowStartDate: '2026-12-19',
      windowDays: 7,
    })
  })

  it('rejects invalid calendar window_start', () => {
    expect(isRealYmd('2026-02-30')).toBe(false)
    expect(parseChangeWindowQuery({ window_start: '2026-02-30', window_days: '7' }).windowStartDate).toMatch(
      /^\d{4}-\d{2}-\d{2}$/,
    )
    expect(parseChangeWindowQuery({ window_start: '28-11-2026' })).toEqual({})
  })

  it('derives exact Melbourne window_start from window_days', () => {
    // 2026-12-05 20:00 UTC = 2026-12-06 07:00 Melbourne (AEDT, UTC+11)
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-05T20:00:00.000Z'))
    const parsed = parseChangeWindowQuery({ window_days: '7' })
    expect(parsed).toEqual({
      windowStartDate: '2026-11-30',
      windowDays: 7,
    })
  })

  it('clamps window_days to 1–365', () => {
    expect(parseChangeWindowQuery({ window_days: '999' }).windowDays).toBe(365)
    expect(parseChangeWindowQuery({ window_days: '-3' })).toEqual({})
  })
})
