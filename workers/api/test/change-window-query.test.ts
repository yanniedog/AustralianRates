import { describe, expect, it } from 'vitest'
import { parseChangeWindowQuery } from '../src/routes/change-route-utils'

describe('parseChangeWindowQuery', () => {
  it('accepts explicit window_start YYYY-MM-DD', () => {
    expect(parseChangeWindowQuery({ window_start: '2026-11-28' })).toEqual({
      windowStartDate: '2026-11-28',
    })
  })

  it('ignores invalid window_start and empty window_days', () => {
    expect(parseChangeWindowQuery({ window_start: '28-11-2026', window_days: '0' })).toEqual({})
  })

  it('derives window_start from window_days', () => {
    const parsed = parseChangeWindowQuery({ window_days: '7' })
    expect(parsed.windowDays).toBe(7)
    expect(parsed.windowStartDate).toMatch(/^\d{4}-\d{2}-\d{2}$/)
  })

  it('clamps window_days to 1–365', () => {
    expect(parseChangeWindowQuery({ window_days: '999' }).windowDays).toBe(365)
    expect(parseChangeWindowQuery({ window_days: '-3' })).toEqual({})
  })
})
