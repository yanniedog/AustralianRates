import { createHash, randomUUID } from 'node:crypto'
import { appendFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'

const production = 'https://www.australianrates.com'

async function probe(path) {
  const url = new URL(path, production)
  url.searchParams.set('verify_release', randomUUID())
  const response = await fetch(url, {
    headers: { 'cache-control': 'no-cache', accept: 'application/json' },
    redirect: 'error',
    signal: AbortSignal.timeout(20_000),
  })
  if (response.status !== 200 || !/^application\/json(?:\s*;|$)/i.test(response.headers.get('content-type') ?? '')) {
    throw new Error(path + ' did not return JSON with HTTP 200 (HTTP ' + response.status + ')')
  }
  return response.json()
}

function isUtcTimestamp(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value)) return false
  return Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value
}

export function verifyRelease(commit, pages, health, before) {
  if (typeof commit !== 'string' || !/^[a-f0-9]{40}$/.test(commit)) throw new Error('Expected a full release commit')
  if (pages?.branch !== 'main' || pages.commit !== commit || !isUtcTimestamp(pages.buildTime)) {
    throw new Error('Pages does not identify the expected main build')
  }
  if (health?.ok !== true || health.service !== 'australianrates-api' ||
      typeof health.version !== 'string' || !/^[0-9a-f]{40}-\d{8}T\d{6}Z$/.test(health.version) ||
      !health.version.startsWith(commit + '-') ||
      !isUtcTimestamp(health.version.slice(41).replace(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/, '$1-$2-$3T$4:$5:$6.000Z'))) {
    throw new Error('The API must identify the full release commit and UTC deploy time')
  }
  const identity = createHash('sha256')
    .update(JSON.stringify([commit, pages.buildTime, health.version])).digest('hex')
  if (before !== undefined && before !== identity) throw new Error('Deployment changed during verification')
  return identity
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [commit, before] = process.argv.slice(2)
  const [pages, health] = await Promise.all([probe('/version.json'), probe('/api/home-loan-rates/health')])
  const identity = verifyRelease(commit, pages, health, before)
  console.log(JSON.stringify({ commit, buildTime: pages.buildTime, version: health.version, identity }))
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, 'identity=' + identity + '\n')
}
