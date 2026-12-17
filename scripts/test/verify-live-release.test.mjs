import assert from 'node:assert/strict'
import test from 'node:test'
import { apiBuild, pagesBuild, verifyIdentity } from '../verify-live-release.mjs'

// Scalar inputs from the production version and health markers. The Worker
// still used the short version format when Pages published 9bacd170.
const commit = '9bacd1704a0d272ac81c1f9b3cc056eba12444ab'
const built = '2026-12-07T20:16:45.901Z'
const service = 'australianrates-api'
const version = commit + '-20261207T202222Z'

test('require an exact main build with a UTC timestamp', () => {
  assert.equal(pagesBuild(commit, 'main', commit, built), built)
  assert.throws(() => pagesBuild(commit.slice(0, 7), 'main', commit, built), /full release commit/)
  assert.throws(() => pagesBuild(commit, 'preview', commit, built), /Pages/)
  assert.throws(() => pagesBuild(commit, 'main', commit.slice(0, 7), built), /Pages/)
  assert.throws(() => pagesBuild(commit, 'main', commit, null), /Pages/)
})

test('reject unhealthy, partial or different Worker identities', () => {
  assert.equal(apiBuild(commit, true, service, version), version)
  assert.throws(() => apiBuild(commit, false, service, version), /API/)
  assert.throws(() => apiBuild(commit, true, 'archive', version), /API/)
  for (const invalid of [null, '4f198b25-20261207T202222Z', commit + '-20261340T000000Z', '0' + version.slice(1)]) {
    assert.throws(() => apiBuild(commit, true, service, invalid), /API/)
  }
})

test('detect a same-source redeploy of either service during verification', () => {
  const receipt = verifyIdentity(commit, built, version)
  assert.match(receipt, /^[0-9a-f]{64}$/)
  assert.equal(verifyIdentity(commit, built, version, receipt), receipt)
  assert.throws(() => verifyIdentity(commit, '2026-12-08T00:01:02.123Z', version, receipt), /changed/)
  assert.throws(() => verifyIdentity(commit, built, commit + '-20261208T102211Z', receipt), /changed/)
  assert.throws(() => verifyIdentity(commit, built, version, ''), /changed/)
})
