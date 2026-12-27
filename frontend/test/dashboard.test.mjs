import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createServer } from 'vite'

const vite = await createServer({
  configFile: false, envFile: false, optimizeDeps: { noDiscovery: true },
  server: { middlewareMode: true, hmr: false, watch: null, ws: false },
})
const { summarizeStorage, indexFolders, folderView } = await vite.ssrLoadModule('/src/lib/dashboard.ts')
await vite.close()

test('storage totals retain precision and distinguish loading from an empty account list', () => {
  assert.equal(summarizeStorage(null), null)
  assert.deepEqual(summarizeStorage([]), { totalBytes: 0n, usedBytes: 0n, availableBytes: 0n })
  assert.deepEqual(summarizeStorage([
    { storageAccount: null },
    { storageAccount: { totalBytes: '9007199254740993', usedBytes: '3', availableBytes: '9007199254740990' } },
    { storageAccount: { totalBytes: null, usedBytes: '15', availableBytes: null } },
  ]), { totalBytes: 9007199254740993n, usedBytes: 18n, availableBytes: 9007199254740990n })
})

test('one ordered folder list supplies root sections, children and nested breadcrumbs', () => {
  const roots = ['z', 'b', 'a', 'd', 'e'].map(id => ({ id, parentId: null }))
  const children = [{ id: 'y', parentId: 'z' }, { id: 'x', parentId: 'z' }]
  const grandchild = { id: 'w', parentId: 'x' }
  const index = indexFolders([children[0], ...roots, grandchild, children[1]])
  const root = folderView(index, null)
  assert.deepEqual(root.recentFolders, roots.slice(0, 4))
  assert.deepEqual(root.moreFolders, roots.slice(4))
  assert.deepEqual(folderView(index, 'z').folders, children)
  const selected = folderView(index, 'w')
  assert.equal(selected.activeFolder, grandchild)
  assert.deepEqual(selected.breadcrumbs, [roots[0], children[1], grandchild])
  assert.deepEqual(selected.folders, [])
})

test('a broken or cyclic parent chain ends without duplicating breadcrumbs', () => {
  const a = { id: 'a', parentId: 'b' }
  const b = { id: 'b', parentId: 'a' }
  const c = { id: 'c', parentId: 'missing' }
  const index = indexFolders([a, b, c])
  assert.deepEqual(folderView(index, 'a').breadcrumbs, [b, a])
  assert.deepEqual(folderView(index, 'c').breadcrumbs, [c])
})
