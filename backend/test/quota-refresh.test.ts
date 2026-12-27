import assert from 'node:assert/strict'
import { test } from 'node:test'
import { coalesceQuotaRefresh } from '../src/modules/storage/quota-refresh.js'

test('quota requests share one scan per account and a commit during the scan queues one fresh snapshot', async () => {
  let release!: () => void
  const firstScan = new Promise<void>((resolve) => { release = resolve })
  const calls: string[] = []
  const refresh = coalesceQuotaRefresh(async (id) => {
    const scan = calls.push(id)
    if (scan === 1) await firstScan
    return scan
  })
  const first = refresh('a')
  assert.equal(refresh('a'), first)
  assert.equal(await refresh('b'), 2)
  const trailing = refresh('a')
  for (let i = 0; i < 100; i++) assert.equal(refresh('a'), trailing)
  assert.deepEqual(calls, ['a', 'b'])
  release()
  assert.deepEqual(await Promise.all([first, trailing]), [1, 3])
  assert.equal(await refresh('a'), 4)
})

test('a failed scan rejects its callers but neither blocks the queued scan nor caches errors', async () => {
  let calls = 0
  const refresh = coalesceQuotaRefresh(async () => {
    if (++calls % 2) throw new Error('Unavailable')
    return calls
  })
  const first = refresh('drive')
  await Promise.resolve()
  const trailing = refresh('drive')
  await assert.rejects(first, /Unavailable/)
  assert.equal(await trailing, 2)
  await assert.rejects(refresh('drive'), /Unavailable/)
  assert.equal(await refresh('drive'), 4)
})
