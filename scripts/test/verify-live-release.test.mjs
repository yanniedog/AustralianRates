import assert from 'node:assert/strict'
import test from 'node:test'
import { verifyRelease } from '../verify-live-release.mjs'

const commit = '9bacd1704a0d272ac81c1f9b3cc056eba12444ab'
const pages = { commit, branch: 'main', buildTime: '2026-12-07T20:16:45.901Z' }
const health = { ok: true, service: 'australianrates-api', version: commit + '-20261207T202222Z' }

test('require an exact full release on main and a healthy identified API', () => {
  assert.throws(() => verifyRelease(commit.slice(0, 7), pages, health), /full release commit/)
  for (const bad of [null, { branch: 'preview' }, { commit: commit.slice(0, 7) }, { buildTime: null }]) {
    assert.throws(() => verifyRelease(commit, bad && { ...pages, ...bad }, health), /Pages/)
  }
  for (const bad of [null, { service: 'archive' }, { ok: false }, { version: '4f198b25-20261207T202222Z' },
    { version: commit + '-20261340T000000Z' }, { version: '0' + health.version.slice(1) }]) {
    assert.throws(() => verifyRelease(commit, pages, bad && { ...health, ...bad }), /API/)
  }
})

test('compare both build identities across the entire suite, even on a same-source redeploy', () => {
  const receipt = verifyRelease(commit, pages, health)
  assert.match(receipt, /^[0-9a-f]{64}$/)
  assert.equal(verifyRelease(commit, pages, health, receipt), receipt)
  assert.throws(() => verifyRelease(commit, { ...pages, buildTime: '2026-12-08T00:01:02.123Z' }, health, receipt), /changed/)
  assert.throws(() => verifyRelease(commit, pages, { ...health, version: commit + '-20261208T102211Z' }, receipt), /changed/)
  assert.throws(() => verifyRelease(commit, pages, health, ''), /changed/)
})
