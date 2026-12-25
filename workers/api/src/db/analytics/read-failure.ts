export type AnalyticsReadFailure = 'projection_schema_missing' | 'resource_exhausted' | 'unexpected'

/** Classify only observed overload wording and the exact expected missing table. */
export function classifyAnalyticsReadFailure(error: unknown, expectedTable?: string): AnalyticsReadFailure {
  const message = String((error as Error | undefined)?.message ?? error)
  if (/d1 db is overloaded\./i.test(message)) return 'resource_exhausted'
  const missing = /\bno such table:\s+([a-z_][a-z0-9_]*)(?=[:\s]|$)/i.exec(message)
  if (expectedTable && missing?.[1].toLowerCase() === expectedTable.toLowerCase()) {
    return 'projection_schema_missing'
  }
  return 'unexpected'
}
