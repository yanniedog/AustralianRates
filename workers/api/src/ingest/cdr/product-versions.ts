// https://consumerdatastandardsaustralia.github.io/standards/#get-products
// https://consumerdatastandardsaustralia.github.io/standards/#get-product-detail
// Product IDs are encoded as one path segment. Queries and brand-specific
// path prefixes do not decide which schema we ask the server to return.
function productPath(url: string): RegExpExecArray | null {
  try {
    return /\/banking\/products(?:\/([^/]+))?\/?$/.exec(new URL(url).pathname)
  } catch {
    return null
  }
}

export function matchesRequestedProduct(url: string, productId: unknown): boolean {
  const encoded = productPath(url)?.[1]
  if (!encoded) return true
  try {
    return typeof productId === 'string' && productId === decodeURIComponent(encoded)
  } catch {
    return false
  }
}

export function productEndpointVersions(url: string, preferred: readonly number[]): number[] | null {
  const match = productPath(url)
  if (!match) return null

  const current = match[1] ? 7 : 5
  const legacy = preferred.filter(v => Number.isInteger(v) && v > 0 && v < current)
  const fallback = Array.from({ length: current - 1 }, (_, i) => current - i - 1)
  return Array.from(new Set([current, ...legacy, ...fallback]))
}

// A lender may reject an API version without advertising a supported range.
// Do not turn a missing product, throttling or a network outage into a sequence
// of version requests. The transport already bounds retries for transient errors.
export function isVersionRejection(status: number, body: string): boolean {
  if (status === 406) return true
  if (status !== 400 && status !== 200) return false
  return /Header\/UnsupportedVersion\b|\bunsupported version\b|\bversion (?:requested )?is not supported\b/i.test(body)
}
