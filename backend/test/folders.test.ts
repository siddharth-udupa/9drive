import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Request, Response } from 'express'
import type { Prisma } from '@prisma/client'
import type { drive_v3 } from '../src/modules/google/google-client.js'
import { folderTreeIds } from '../src/modules/folders/folder-tree.js'

process.env.DATABASE_URL = 'unused'
process.env.FRONTEND_URL = 'https://dashboard.example'
process.env.JWT_ACCESS_SECRET = 'unused-session-authorization-test-key'
process.env.TOKEN_ENCRYPTION_KEY = 'unused-session-encryption-test-key'

test('descendant lookup handles reversed deep trees, cycles, and unrelated branches', () => {
  const chain = Array.from({ length: 20_000 }, (_, i) => ({ id: String(i), parentId: String(i - 1) })).reverse()
  assert.equal(folderTreeIds('0', chain).size, chain.length)
  assert.deepEqual([...folderTreeIds('a', [
    { id: 'a', parentId: 'c' }, { id: 'b', parentId: 'a' }, { id: 'c', parentId: 'b' }, { id: 'other', parentId: null },
  ])], ['a', 'b', 'c'])
})

test('listing unmapped folders is read-only and never requests a Google connection', async (t) => {
  const { prisma } = await import('../src/config/prisma.js')
  const { signAccessToken } = await import('../src/utils/jwt.js')
  const { folderRouter } = await import('../src/modules/folders/folder.routes.js')
  const original = { userSession: prisma.userSession, folder: prisma.folder, connectedAccount: prisma.connectedAccount }
  t.after(() => { Object.assign(prisma, original) })
  const row = { id: 'virtual', providerFolderId: null, createdAt: new Date(), updatedAt: new Date() }
  Object.assign(prisma, {
    userSession: { findUnique: async () => ({ id: 'session', userId: 'user', expiresAt: new Date(Date.now() + 60_000) }) },
    folder: { findMany: async () => [row] },
    connectedAccount: {},
  })
  for (const url of ['/', '/recent']) {
    const req = {
      method: 'GET', url, query: { all: '1' }, header: () => 'Bearer ' + signAccessToken({ sub: 'user', sid: 'session' }),
    } as Request
    const data = await new Promise<{ folders: typeof row[] }>((resolve, reject) => {
      folderRouter(req, { json: resolve } as unknown as Response, reject)
    })
    assert.equal(data.folders[0].providerFolderId, null)
  }
})

test('sync repairs parents first, skips locked folders and avoids cross-account Drive IDs', async (t) => {
  const { prisma } = await import('../src/config/prisma.js')
  const { repairGoogleFolders } = await import('../src/modules/google/google-folder-repair.service.js')
  const original = { folder: prisma.folder, $transaction: prisma.$transaction }
  t.after(() => { Object.assign(prisma, original) })
  const parent = { connectedAccountId: 'drive', userId: 'user', deletedAt: null, providerFolderId: 'existing' }
  const requests: [string, string][] = []
  const drive = { files: { create: async ({ requestBody }: { requestBody: { name: string; parents: string[] } }) => {
    requests.push([requestBody.name, requestBody.parents[0]])
    return { data: { id: 'new-' + requestBody.name } }
  } } } as unknown as drive_v3.Drive
  const db = {
    $queryRaw: async (sql: TemplateStringsArray, id: string) => {
      assert.match(sql.join('?'), /FOR NO KEY UPDATE SKIP LOCKED/)
      assert.match(sql.join('?'), /pending\.reservation_expires_at > NOW\(\)/)
      return id === 'busy' ? [] : [{ id }]
    },
    folder: { update: t.mock.fn(async () => ({})) },
  }
  Object.assign(prisma, {
    $transaction: async (run: (tx: typeof db) => unknown) => run(db),
    folder: { findMany: async ({ where }: Prisma.FolderFindManyArgs) => {
      assert.deepEqual(where, {
        userId: 'user', provider: 'google_drive', providerFolderId: null, deletedAt: null,
        OR: [{ connectedAccountId: 'drive' }, { connectedAccountId: null }],
      })
      return [
        { id: 'child', name: 'child', parentId: 'base', parent: { ...parent, providerFolderId: null } },
        { id: 'busy', name: 'busy', parentId: null },
        { id: 'foreign', name: 'foreign', parentId: 'other', parent: { ...parent, connectedAccountId: 'other' } },
        { id: 'base', name: 'base', parentId: null },
        { id: 'mapped', name: 'mapped', parentId: 'known', parent },
      ]
    } },
  })
  await repairGoogleFolders(drive, 'user', 'drive', 'app')
  assert.deepEqual(requests, [['base', 'app'], ['mapped', 'existing'], ['child', 'new-base']])
  assert.equal(db.folder.update.mock.callCount(), 3)
})
