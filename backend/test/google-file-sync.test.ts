import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Prisma } from '@prisma/client'
import { google, type drive_v3 } from '../src/modules/google/google-client.js'

test('Drive sync batches imports, deduplicates concurrent registrations and only removes files after all searches complete', async (t) => {
  process.env.DATABASE_URL = 'unused'
  process.env.FRONTEND_URL = 'https://dashboard.example'
  process.env.JWT_ACCESS_SECRET = 'unused-session-authorization-test-key'
  process.env.TOKEN_ENCRYPTION_KEY = 'unused-session-encryption-test-key'
  const { encryptText } = await import('../src/utils/crypto.js')
  const { prisma } = await import('../src/config/prisma.js')
  const { syncGoogleAppFolderFiles } = await import('../src/modules/google/google-file-sync.service.js')
  const encrypted = encryptText('fixture')
  const account = {
    id: 'drive', status: 'connected', providerConfigId: 'config', tokenExpiresAt: new Date(Date.now() + 3600_000),
    accessTokenEncrypted: encrypted, refreshTokenEncrypted: encrypted,
  }
  const folders = Array.from({ length: 25 }, (_, i) => ({ id: 'folder-' + i, providerFolderId: 'parent-' + i }))
  const updates: Prisma.FileUpdateManyArgs[] = []
  const inserted: Prisma.FileCreateManyInput[] = []
  const updatedAt = new Date()
  const db = {
    $queryRaw: t.mock.fn(async () => []),
    folder: { findMany: t.mock.fn(async () => [folders[0]]) },
    file: {
      findMany: t.mock.fn(async () => [{ providerFileId: 'concurrent' }]),
      createMany: t.mock.fn(async ({ data }: { data: Prisma.FileCreateManyInput[] }) => {
        inserted.push(...data)
        return { count: data.length }
      }),
    },
  }
  const original = {
    $transaction: prisma.$transaction, connectedAccount: prisma.connectedAccount, providerConfig: prisma.providerConfig,
    folder: prisma.folder, file: prisma.file, uploadSession: prisma.uploadSession,
  }
  t.after(() => { Object.assign(prisma, original) })
  Object.assign(prisma, {
    $transaction: async (run: (tx: typeof db) => unknown) => run(db),
    connectedAccount: { findFirstOrThrow: async () => account, findUniqueOrThrow: async () => { throw new Error('Quota offline') } },
    providerConfig: { findUniqueOrThrow: async () => ({ clientIdEncrypted: encrypted, clientSecretEncrypted: encrypted }) },
    folder: { findMany: async ({ where }: Prisma.FolderFindManyArgs) => where?.providerFolderId === null ? [] : folders },
    file: {
      findMany: async () => [
        { id: 'gone', providerFileId: 'missing', status: 'active', updatedAt },
        { id: 'hidden', providerFileId: 'trash', status: 'deleted', updatedAt },
      ],
      updateMany: async (args: Prisma.FileUpdateManyArgs) => { updates.push(args); return { count: 1 } },
    },
    uploadSession: { findMany: async ({ where }: Prisma.UploadSessionFindManyArgs) => where?.expectedProviderFileId ? [
      { expectedProviderFileId: 'dav', targetConnectedAccountId: 'drive', transport: 'webdav', status: 'uploading' },
      { expectedProviderFileId: 'completed', targetConnectedAccountId: 'drive', status: 'completed' },
    ] : [] },
  })
  const file = (id: string, parent = 'parent-0') => ({ id, parents: [parent], name: id, mimeType: 'text/plain', size: '10' })
  let incomplete = false
  const pages: (string | null | undefined)[] = []
  const list = async ({ q, pageToken, fields }: drive_v3.Params$Resource$Files$List) => {
    if (q?.includes("'root' in parents")) return { data: { files: [{ id: 'app' }] } }
    assert.match(fields!, /incompleteSearch/)
    pages.push(pageToken)
    if (q?.includes("'parent-24' in parents")) {
      assert.doesNotMatch(q, /'app' in parents/)
      return { data: { files: [], incompleteSearch: incomplete } }
    }
    if (pageToken) return { data: { files: [file('0'), file('dav'), file('completed'), file('trash')] } }
    const files = Array.from({ length: 998 }, (_, i) => file(String(i)))
    return { data: { files: [...files, file('deleted-parent', 'parent-1'), file('concurrent')], nextPageToken: 'next' } }
  }
  t.mock.method(google, 'drive', () => ({ files: { list } }) as unknown as drive_v3.Drive)
  const result = await syncGoogleAppFolderFiles('drive', 'user')
  assert.deepEqual(pages, [undefined, 'next', undefined])
  assert.deepEqual(result, { accountId: 'drive', created: 999, updated: 1, deleted: 1, uploadIssues: [] })
  for (const fn of [db.$queryRaw, db.folder.findMany, db.file.findMany, db.file.createMany]) assert.equal(fn.mock.callCount(), 1)
  assert.equal(inserted[0].folderId, 'folder-0')
  assert.equal(inserted.at(-1)?.folderId, null)
  assert.equal(inserted.some((row) => row.providerFileId === 'concurrent'), false)
  assert.deepEqual(updates[0].data, { name: 'trash', mimeType: 'text/plain', sizeBytes: 10n })
  assert.deepEqual(updates[1].where, { id: 'gone', status: 'active', updatedAt })

  updates.length = 0
  incomplete = true
  await assert.rejects(syncGoogleAppFolderFiles('drive', 'user'), /incomplete file list/)
  assert.equal(updates.some((change) => change.data.status === 'deleted'), false)
})
