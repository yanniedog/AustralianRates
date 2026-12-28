import { nowIso } from '../utils/time'

type ObservedKey = {
  run_id: string
  lender_code: string
  dataset_kind: string
  updated_at: string
}

// D1 emergency mode omits run_seen_* writes, so there is no evidence to
// finalize product presence. Preserve the caller's exact selection. In
// particular a limit on the stale scan must also limit the write, and a
// concurrent detail update or another finalizer must win over this snapshot.
export async function finalizeWithoutPresence(
  db: D1Database,
  selected: readonly ObservedKey[],
): Promise<{ finalized: number; errors: string[] }> {
  let finalized = 0
  const errors: string[] = []
  const pageSize = 200
  for (let start = 0; start < selected.length; start += pageSize) {
    const page = selected.slice(start, start + pageSize)
    const keys = page.map((row) => [row.run_id, row.lender_code, row.dataset_kind, row.updated_at])
    try {
      // One bound value avoids D1's parameter limit. Use the composite
      // primary key, as lender_dataset_runs is a WITHOUT ROWID table.
      const closed = await db
        .prepare(
          `UPDATE lender_dataset_runs
           SET finalized_at = ?1, updated_at = ?1
           WHERE finalized_at IS NULL
             AND (run_id, lender_code, dataset_kind, updated_at) IN (
               SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]'),
                      json_extract(value, '$[2]'), json_extract(value, '$[3]')
               FROM json_each(?2)
             )
           RETURNING 1 AS closed`,
        )
        .bind(nowIso(), JSON.stringify(keys))
        .all<{ closed: number }>()
      finalized += closed.results.length
    } catch (error) {
      errors.push(`finalize_without_presence:offset=${start}:${(error as Error)?.message || String(error)}`)
      break
    }
  }
  return { finalized, errors }
}
