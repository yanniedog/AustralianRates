import { describe, expect, it } from 'vitest'
import { classifyAnalyticsReadFailure } from '../src/db/analytics/read-failure'

describe('analytics projection read failure classification', () => {
  // Genuine backend log from issue #402, 25 Dec 2026, not a mock D1 error.
  const overloaded = 'D1_ERROR: D1 DB is overloaded. Too many resources consumed within a 10 second window.'
  // Genuine local D1 errors observed on the original projection schema.
  const missingTable = 'D1_ERROR: no such table: analytics_projection_state: SQLITE_ERROR'
  const unexpectedColumn = 'D1_ERROR: no such column: status at offset 7: SQLITE_ERROR'

  it('distinguishes captured resource exhaustion from an unavailable projection', () => {
    expect(classifyAnalyticsReadFailure(overloaded, 'analytics_projection_state')).toBe('resource_exhausted')
  })

  it('accepts only the expected unavailable projection schema as not ready', () => {
    expect(classifyAnalyticsReadFailure(missingTable, 'analytics_projection_state')).toBe('projection_schema_missing')
    expect(classifyAnalyticsReadFailure(missingTable, 'home_loan_rate_events')).toBe('unexpected')
  })

  it('does not treat the genuine unexpected database failure as not ready', () => {
    expect(classifyAnalyticsReadFailure(unexpectedColumn, 'analytics_projection_state')).toBe('unexpected')
  })
})
