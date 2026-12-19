import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { cdrDetailPayloadUnchangedForLatestRow } from '../src/db/change-aware-writes'
import { sha256HexFromText } from '../src/utils/hash'

// The retained Online Saver response ends in LF. Store it as a JSON string so
// a checkout's newline settings cannot change the provider's bytes.
const original = JSON.parse(
  readFileSync(new URL('./fixtures/real-anz-detail-raw.json', import.meta.url), 'utf8'),
) as { payload: string; sha256: string }

describe('latest CDR detail comparison', () => {
  it('recognises an unchanged ANZ response by the digest used by the payload store', async () => {
    expect(original.payload.endsWith('\n')).toBe(true)
    expect(await sha256HexFromText(original.payload)).toBe(original.sha256)
    expect(await cdrDetailPayloadUnchangedForLatestRow(
      { cdr_product_detail_hash: original.sha256 },
      { cdrProductDetailJson: original.payload },
    )).toBe(true)
  })

  it('does not attribute the trimmed digest to the original response', async () => {
    const trimmed = await sha256HexFromText(original.payload.trim())
    expect(trimmed).not.toBe(original.sha256)
    expect(await cdrDetailPayloadUnchangedForLatestRow(
      { cdr_product_detail_hash: trimmed },
      { cdrProductDetailJson: original.payload },
    )).toBe(false)
  })
})
