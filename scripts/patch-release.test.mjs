import assert from 'node:assert/strict'
import { test } from 'node:test'
import { patchRelease } from './patch-release.mjs'

test('one stable patch bump yields the tag and both image aliases', () => {
  assert.deepEqual(patchRelease('0.19.0', '0.19.1'), { tag: 'v0.19.1', version: '0.19.1', series: '0.19' })
  assert.equal(patchRelease('2.8.9', '2.8.10')?.tag, 'v2.8.10')
})

test('normal pushes and unsupported version changes produce no release', () => {
  for (const [before, after] of [
    ['0.19.0', '0.19.0'], ['0.19.1', '0.19.0'], ['0.19.0', '0.19.2'],
    ['0.19.0', '0.20.0'], ['0.19.0', '1.0.0'], ['0.19.0', '0.19.1-beta.0'],
    ['0.19.0-beta.0', '0.19.1'], ['0.19.0', '0.19.01'], ['invalid', '0.19.1'],
  ]) assert.equal(patchRelease(before, after), null)
})
