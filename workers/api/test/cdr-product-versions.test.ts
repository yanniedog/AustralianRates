import { describe, expect, it } from 'vitest'
import { isVersionRejection, matchesRequestedProduct, productEndpointVersions } from '../src/ingest/cdr/product-versions'

// Public CDR URLs and error messages from the December 17 production failures.
// Each successful version 7 response was matched by productId.
const base = 'https://id-ob.suncorpbank.com.au/cds-au/v1/banking/products'
const detail = base + '/KS'
const preferred = [3, 4, 5, 6, 2, 1]

describe('CDR product request versions', () => {
  it('requests the current product detail even when a lender only lists legacy versions', () => {
    for (const url of [
      detail,
      'https://open-api.bankwest.com.au/bwpublic/cds-au/v1/banking/products/31de797c85b94a709de741c8b253dc17',
      'https://api.open-banking.greatsouthernbank.com.au/cds-au/v1/banking/products/4300-7302',
      'https://api.anz/cds-au/v1/banking/products/4740c27d-eb72-375d-2d25-ad256ed37b1e',
    ]) {
      expect(productEndpointVersions(url, preferred)).toEqual([7, 3, 4, 5, 6, 2, 1])
    }
    expect(productEndpointVersions(detail, [7, 7, 0, 8, 5, 5])).toEqual([7, 5, 6, 4, 3, 2, 1])
  })

  it('distinguishes paged listings, detail paths and provider registration', () => {
    expect(productEndpointVersions(base + '?page=1&page-size=5', preferred)).toEqual([5, 3, 4, 2, 1])
    expect(productEndpointVersions(base + '/', [])).toEqual([5, 4, 3, 2, 1])
    expect(productEndpointVersions(base + '/%2F/', [])?.[0]).toBe(7)
    expect(productEndpointVersions('', preferred)).toBeNull()
    expect(productEndpointVersions('https://api.cdr.gov.au/cdr-register/v1/banking/data-holders/brands', preferred)).toBeNull()
  })

  it('rejects a different or unidentifiable detail and decodes the ID only once', () => {
    expect(matchesRequestedProduct(detail, 'KS')).toBe(true)
    expect(matchesRequestedProduct(detail, '4300-7302')).toBe(false)
    expect(matchesRequestedProduct(detail, undefined)).toBe(false)
    expect(matchesRequestedProduct(base + '/%252F', '%2F')).toBe(true)
    expect(matchesRequestedProduct(base + '/%252F', '/')).toBe(false)
    expect(matchesRequestedProduct(base + '/%', '%')).toBe(false)
    expect(matchesRequestedProduct(base + '?page=1', undefined)).toBe(true)
  })

  it('preserves actual failure reasons when the detail request did not reject the version', () => {
    expect(isVersionRejection(406, 'Not acceptable value in headers x-v or x-min-v')).toBe(true)
    expect(isVersionRejection(400, 'urn:au-cds:error:cds-all:Header/UnsupportedVersion')).toBe(true)
    expect(isVersionRejection(400, 'default: The requested productId could not be found.')).toBe(false)
    for (const status of [404, 429, 500, 502, 503]) expect(isVersionRejection(status, '')).toBe(false)
  })
})
