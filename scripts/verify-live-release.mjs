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

export function pagesBuild(expected, branch, commit, builtAt) {
  if (typeof expected !== 'string' || !/^[a-f0-9]{40}$/.test(expected)) throw new Error('Expected a full release commit')
  if (branch !== 'main' || commit !== expected || !isUtcTimestamp(builtAt)) {
    throw new Error('Pages does not identify the expected main build')
  }
  return builtAt
}

export function apiBuild(expected, ok, service, version) {
  const parts = typeof version === 'string' && /^([0-9a-f]{40})-(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/.exec(version)
  if (ok !== true || service !== 'australianrates-api' || !parts || parts[1] !== expected ||
      !isUtcTimestamp(`${parts[2]}-${parts[3]}-${parts[4]}T${parts[5]}:${parts[6]}:${parts[7]}.000Z`)) {
    throw new Error('The API must identify the full release commit and UTC deploy time')
  }
  return version
}

export function verifyIdentity(commit, buildTime, version, before) {
  const identity = createHash('sha256')
    .update(JSON.stringify([commit, buildTime, version])).digest('hex')
  if (before !== undefined && before !== identity) throw new Error('Deployment changed during verification')
  return identity
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [commit, before] = process.argv.slice(2)
  const [pages, health] = await Promise.all([probe('/version.json'), probe('/api/home-loan-rates/health')])
  const buildTime = pagesBuild(commit, pages?.branch, pages?.commit, pages?.buildTime)
  const version = apiBuild(commit, health?.ok, health?.service, health?.version)
  const identity = verifyIdentity(commit, buildTime, version, before)
  console.log(JSON.stringify({ commit, buildTime, version, identity }))
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, 'identity=' + identity + '\n')
}
