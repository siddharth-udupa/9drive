import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { UploadSession } from '@prisma/client'
import type { drive_v3 } from 'googleapis'
import { googleOffset, googleUploadUri, relayRange, UploadError } from '../src/modules/uploads/browser-upload.protocol.js'

const uri = 'https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&upload_id=example'

test('accepts only a Google HTTPS upload session destination', () => {
  assert.equal(googleUploadUri(uri), uri)
  for (const value of [null, uri.replace('https:', 'http:'), uri.replace('www.googleapis.com', 'www.googleapis.com.example.com'),
    uri.replace('www.googleapis.com', 'someone@www.googleapis.com'), uri.replace('/upload/', '/'), uri.split('?')[0]]) {
    assert.throws(() => googleUploadUri(value), { code: 'UPLOAD_INVALID_PROVIDER_SESSION' })
  }
})

test('calculates confirmed bytes from the inclusive Google Range header', () => {
  assert.equal(googleOffset(null, 1024n), 0n)
  assert.equal(googleOffset('bytes=0-31', 1024n), 32n)
  assert.throws(() => googleOffset('bytes=1-31', 1024n), UploadError)
  assert.throws(() => googleOffset('bytes=0-1024', 1024n), UploadError)
})

test('limits relay chunks and permits an unaligned final chunk', () => {
  const total = 4_194_304n + 3n
  assert.deepEqual(relayRange(`bytes 0-4194303/${total}`, 4_194_304n, total), { first: 0n, last: 4_194_303n })
  assert.deepEqual(relayRange(`bytes 4194304-4194306/${total}`, 3n, total), { first: 4_194_304n, last: 4_194_306n })
  assert.throws(() => relayRange(`bytes 0-4194306/${total}`, total, total), UploadError)
  assert.throws(() => relayRange(`bytes 0-100/${total}`, 101n, total), UploadError)
  assert.throws(() => relayRange(`bytes 4194304-4194306/${total}`, 2n, total), UploadError)
  assert.throws(() => relayRange('bytes 3-5/6', 3n, total), UploadError)
})

test('opens an upload for a pinned Google object and distinguishes a finished provider transfer from a partial or expired one', async (t) => {
  process.env.DATABASE_URL = 'postgresql://unused:unused@localhost:5432/unused'
  process.env.FRONTEND_URL = 'https://dashboard.example'
  process.env.JWT_ACCESS_SECRET = 'unused-browser-upload-test-jwt-key'
  process.env.TOKEN_ENCRYPTION_KEY = 'unused-browser-upload-encryption-key'
  const { encryptText } = await import('../src/utils/crypto.js')
  const { matchesDriveUpload, openDriveSession, probeDriveSession, readDriveUploadDetails } = await import('../src/modules/uploads/browser-google.service.js')
  const session = {
    id: 'session-id', fileName: 'example.bin', mimeType: 'application/octet-stream', sizeBytes: 1024n,
    expectedProviderFileId: 'drive-file-id', providerParentId: 'drive-parent', googleSessionUriEncrypted: encryptText(uri),
  } as UploadSession
  assert.ok(!session.googleSessionUriEncrypted?.includes('upload_id'))

  let status = 308
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    assert.equal(init.redirect, 'manual')
    const headers = new Headers(init.headers)
    if (init.method === 'POST') {
      assert.equal(headers.get('Origin'), 'https://dashboard.example')
      assert.equal(headers.get('Authorization'), 'Bearer fixture')
      assert.equal(headers.get('X-Upload-Content-Length'), '1024')
      assert.deepEqual(JSON.parse(String(init.body)), {
        id: 'drive-file-id', name: 'example.bin', mimeType: 'application/octet-stream',
        parents: ['drive-parent'], appProperties: { '9driveUploadId': 'session-id' },
      })
      return new Response(null, { headers: { Location: uri } })
    }
    assert.equal(url, uri)
    assert.equal(headers.get('Content-Range'), 'bytes */1024')
    assert.equal((init.body as Uint8Array).byteLength, 0)
    return new Response(null, { status, headers: status === 308 ? { Range: 'bytes=0-511' } : {} })
  })

  assert.equal(await openDriveSession(session, 'fixture', 'https://dashboard.example'), uri)
  assert.deepEqual(await probeDriveSession(session, 'fixture'), { state: 'ready', offset: 512n })
  status = 201
  assert.deepEqual(await probeDriveSession(session, 'fixture'), { state: 'complete' })
  status = 404
  assert.deepEqual(await probeDriveSession(session, 'fixture'), { state: 'expired' })

  const file = { id: 'drive-file-id', size: '1024', mimeType: 'application/octet-stream', trashed: false, appProperties: { '9driveUploadId': 'session-id' } }
  assert.ok(matchesDriveUpload(session, file))
  assert.ok(!matchesDriveUpload(session, { ...file, size: '1023' }))
  assert.ok(!matchesDriveUpload(session, { ...file, appProperties: {} }))
  assert.ok(!matchesDriveUpload(session, { ...file, trashed: true }))

  for (const headers of [new Headers({ ETag: '"version"' }), { etag: '"version"' }]) {
    const drive = { files: { get: async () => ({ data: file, headers }) } } as unknown as drive_v3.Drive
    assert.deepEqual(await readDriveUploadDetails(drive, file.id), { file, etag: '"version"' })
  }
})

test('automatic folder uploads use free space even when the folder was created on the fuller Drive', async (t) => {
  process.env.DATABASE_URL = 'unused'
  process.env.FRONTEND_URL = 'https://dashboard.example'
  process.env.JWT_ACCESS_SECRET = 'unused-browser-upload-test-jwt-key'
  process.env.TOKEN_ENCRYPTION_KEY = 'unused-browser-upload-encryption-key'
  const { prisma } = await import('../src/config/prisma.js')
  const { startBrowserUpload, destinationFolder } = await import('../src/modules/uploads/browser-upload.store.js')
  const accounts = [39n, 92n].map((used, index) => ({
    id: String(index + 1), provider: 'google_drive', storageAccount: { availableBytes: 100n - used, lastSyncedAt: new Date() },
  }))
  const folder = { id: 'folder', connectedAccountId: '2', providerFolderId: 'drive-2-parent' }
  let reserved = 0n
  const db = {
    $queryRaw: async () => [],
    connectedAccount: {
      findMany: async ({ where }: { where: { id?: string } }) => accounts.filter(account => !where.id || account.id === where.id),
      findFirst: async () => accounts[1],
    },
    folder: { findFirst: async () => folder },
    uploadSession: {
      findUnique: async () => null,
      groupBy: async () => [{ targetConnectedAccountId: '1', _sum: { sizeBytes: reserved } }],
      create: async ({ data }: { data: UploadSession }) => data,
    },
    uploadRoutingPolicy: { upsert: async () => ({ mode: 'most_available', priorityAccountIds: ['2', '1'] }) },
  }
  const original = { $transaction: prisma.$transaction, uploadSession: prisma.uploadSession, connectedAccount: prisma.connectedAccount }
  t.after(() => { Object.assign(prisma, original) })
  Object.assign(prisma, {
    $transaction: async (run: (tx: typeof db) => unknown) => run(db),
    uploadSession: db.uploadSession,
    connectedAccount: db.connectedAccount,
  })
  const request = { requestId: 'auto', fileName: 'test', mimeType: 'text/plain', sizeBytes: 1n, folderId: folder.id, targetAccountId: null }
  const automatic = await startBrowserUpload('user', request)
  assert.equal(automatic.targetConnectedAccountId, '1')
  assert.equal(automatic.folderId, folder.id)
  const tx = db as unknown as Parameters<typeof destinationFolder>[0]
  assert.equal((await destinationFolder(tx, automatic, '1'))?.providerFolderId, null)
  const manual = await startBrowserUpload('user', { ...request, requestId: 'manual', targetAccountId: '2' })
  assert.equal(manual.targetConnectedAccountId, '2')
  assert.equal((await destinationFolder(tx, manual, '2'))?.providerFolderId, folder.providerFolderId)
  reserved = 60n
  assert.equal((await startBrowserUpload('user', { ...request, requestId: 'reserved' })).targetConnectedAccountId, '2')
})
