import assert from 'node:assert/strict'
import { test } from 'node:test'
import { PrismaClientKnownRequestError } from '@prisma/client/runtime/library'
import type { Request, Response } from 'express'
import type { BrowserSession } from '../src/modules/uploads/browser-upload.store.js'
import { errorMiddleware } from '../src/middleware/error.middleware.js'
import { mockDatabase, request } from './route-fixture.js'

function databaseError(code: string, meta?: Record<string, unknown>) {
  return new PrismaClientKnownRequestError('internal details', { code, clientVersion: 'test', meta })
}

test('database timeouts and write conflicts return retryable responses without database details', () => {
  function response(error: Error) {
    let status = 0
    const res = {
      status(value: number) { status = value; return this },
      json(data: unknown) { return { status, data } },
    } as unknown as Response
    return errorMiddleware(error, {} as Request, res, assert.fail)
  }

  for (const code of ['P2024', 'P2028', 'P2034', 'P2037', 'P1017', 'P2010']) {
    const result = response(databaseError(code, { code: '40P01' }))
    assert.equal(result?.status, 503)
    assert.equal(result?.data.code, 'DATABASE_UNAVAILABLE')
    assert.doesNotMatch(result?.data.message, /internal details/)
  }
  assert.equal(response(databaseError('P2002'))?.status, 409)
  assert.equal(response(databaseError('P2000'))?.data.code, 'VALUE_TOO_LONG')
  assert.equal(response(databaseError('P2010', { code: '42601' }))?.status, 400)
})

test('a lost finalization acknowledgement rechecks the locked session without duplicating files, quota or audit writes', async (t) => {
  const { recordUploadedFile } = await import('../src/modules/uploads/browser-upload.store.js')
  const session = {
    id: 'session', userId: 'user', status: 'uploading', operationId: 'op', sizeBytes: 4n,
    targetConnectedAccount: { id: 'account', status: 'connected', provider: 'google_drive' },
    expectedProviderFileId: 'object',
  } as BrowserSession
  let current = session
  const db = {
    $queryRaw: async () => [{ status: 'connected' }],
    uploadSession: {
      findUniqueOrThrow: async () => current,
      update: async ({ data }: { data: Partial<BrowserSession> }) => current = { ...current, ...data },
    },
    file: { findFirst: async () => null, create: t.mock.fn(async () => ({ id: 'file', name: 'photo', sizeBytes: 4n })) },
    storageAccount: { updateMany: t.mock.fn() },
    auditLog: { create: t.mock.fn() },
  }
  let attempts = 0
  await mockDatabase(t, {
    $transaction: async (run: (tx: typeof db) => Promise<unknown>) => {
      const result = await run(db)
      if (++attempts === 1) throw databaseError('P1017')
      return result
    },
  })
  const result = await recordUploadedFile(session, { name: 'photo', mimeType: 'image/jpeg', checksum: null })
  assert.equal(attempts, 2)
  assert.equal(result.session.status, 'completed')
  assert.equal(result.session.completedFileId, 'file')
  for (const fn of [db.file.create, db.storageAccount.updateMany, db.auditLog.create]) assert.equal(fn.mock.callCount(), 1)
})

test('an ambiguous lease acquisition releases only that operation and never repeats provider work', async (t) => {
  const { withUploadOperation } = await import('../src/modules/uploads/browser-upload.store.js')
  let acquired: string | undefined
  let releases = 0
  const run = t.mock.fn()
  await mockDatabase(t, { uploadSession: {
    updateManyAndReturn: async ({ data }: { data: { operationId: string } }) => {
      acquired = data.operationId
      throw databaseError('P2028')
    },
    updateMany: async ({ where }: { where: unknown }) => {
      assert.deepEqual(where, { id: 'session', operationId: acquired })
      if (++releases === 1) throw databaseError('P2034')
    },
  } })
  await assert.rejects(withUploadOperation({ sessionId: 'session', userId: 'user' }, run), { code: 'P2028' })
  assert.ok(acquired)
  assert.equal(releases, 2)
  assert.equal(run.mock.callCount(), 0)
})

test('legacy upload completion reuses an object already registered by Drive sync and tolerates a lost commit acknowledgement', async (t) => {
  const { recordLegacyUpload } = await import('../src/modules/uploads/legacy-upload.store.js')
  const session = { id: 'session', userId: 'user', status: 'uploading', sizeBytes: 5n } as BrowserSession
  const account = { id: 'drive', provider: 'google_drive' }
  const file = { id: 'file', name: 'preserve my rename' }
  const identity = { userId: 'user', connectedAccountId: 'drive', provider: 'google_drive', providerFileId: 'remote' }
  let current = session
  let attempts = 0
  const db = {
    $queryRaw: t.mock.fn(),
    uploadSession: {
      findFirstOrThrow: async () => current,
      update: t.mock.fn(async ({ data }: { data: Partial<BrowserSession> }) => current = { ...current, ...data }),
    },
    file: {
      findFirst: async ({ where }: { where: unknown }) => {
        assert.equal(db.$queryRaw.mock.callCount(), 1)
        assert.deepEqual(where, identity)
        return file
      },
      findFirstOrThrow: async ({ where }: { where: unknown }) => {
        assert.deepEqual(where, { ...identity, id: 'file' })
        return file
      },
      create: assert.fail,
    },
  }
  await mockDatabase(t, { $transaction: async (run: (tx: typeof db) => Promise<unknown>) => {
    const result = await run(db)
    if (++attempts === 1) throw databaseError('P1017')
    return result
  } })
  assert.deepEqual(await recordLegacyUpload(session, account, { id: 'remote' }), { file, completedNow: false })
  assert.equal(current.completedFileId, file.id)
  assert.equal(current.status, 'completed')
  assert.equal(db.uploadSession.update.mock.callCount(), 1)
  current.completedFileId = null
  await assert.rejects(recordLegacyUpload(session, account, { id: 'remote' }), { code: 'UPLOAD_FILE_GONE' })
})

test('legacy status checks register a finished Google upload before reporting success', async (t) => {
  const { uploadRouter } = await import('../src/modules/uploads/upload.routes.js')
  const { encryptText } = await import('../src/utils/crypto.js')
  const encrypted = encryptText('fixture')
  const session = {
    id: 'session', userId: 'user', status: 'uploading', sizeBytes: 5n, targetConnectedAccountId: 'drive',
    googleSessionUri: 'https://www.googleapis.com/upload/drive/v3/files?upload_id=fixture',
    fileName: 'photo', mimeType: 'image/jpeg', folderId: 'gone',
  }
  const account = {
    id: 'drive', provider: 'google_drive', status: 'connected', tokenExpiresAt: new Date(Date.now() + 3600_000),
    accessTokenEncrypted: encrypted, refreshTokenEncrypted: encrypted, providerConfigId: 'config',
  }
  const db = {
    $queryRaw: async () => [],
    uploadSession: { findFirstOrThrow: async () => session, update: t.mock.fn() },
    folder: { findFirst: async () => null },
    file: {
      findFirst: async () => null,
      create: t.mock.fn(async ({ data }: { data: object }) => ({ ...data, id: 'file' })),
    },
  }
  await mockDatabase(t, {
    $transaction: async (run: (tx: typeof db) => unknown) => run(db),
    uploadSession: db.uploadSession, auditLog: { create: async () => ({}) },
    providerConfig: { findUniqueOrThrow: async () => ({ clientIdEncrypted: encrypted, clientSecretEncrypted: encrypted }) },
    connectedAccount: { findFirstOrThrow: async () => account, findUniqueOrThrow: async () => { throw new Error('Quota offline') } },
  })
  let response = globalThis.Response.json({ id: 'remote' })
  const probe = t.mock.method(globalThis, 'fetch', async () => response.clone())
  assert.deepEqual(await request(uploadRouter, 'GET', '/resumable/status/session'), {
    status: 200, data: { status: 'completed', offset: '5' },
  })
  assert.equal(probe.mock.callCount(), 1)
  assert.deepEqual(db.file.create.mock.calls[0].arguments[0].data, {
    userId: 'user', connectedAccountId: 'drive', provider: 'google_drive', providerFileId: 'remote',
    folderId: null, sizeBytes: 5n, name: 'photo', mimeType: 'image/jpeg',
  })
  assert.equal(db.uploadSession.update.mock.calls[0].arguments[0].data.completedFileId, 'file')

  response = new globalThis.Response(null, { status: 308, headers: { Range: 'bytes=0-2' } })
  assert.deepEqual((await request(uploadRouter, 'GET', '/resumable/status/session')).data, { status: 'uploading', offset: '3' })
  response = new globalThis.Response(null, { status: 503 })
  assert.equal((await request(uploadRouter, 'GET', '/resumable/status/session')).status, 503)
  assert.equal(db.file.create.mock.callCount(), 1)

  db.uploadSession.findFirstOrThrow = async () => { throw databaseError('P2024') }
  await assert.rejects(request(uploadRouter, 'GET', '/resumable/status/session'), { code: 'P2024' })
})
