import assert from 'node:assert/strict'
import { test } from 'node:test'
import { OAuth2Client } from 'google-auth-library'
import type { ConnectedAccount, Prisma } from '@prisma/client'
import { googleReconnectCode } from '../src/modules/google/google-reconnect.js'

test('a rejected Google refresh marks only that grant and survives quota and browser upload error handling', async (t) => {
  process.env.DATABASE_URL = 'unused'
  process.env.FRONTEND_URL = 'https://dashboard.example'
  process.env.JWT_ACCESS_SECRET = 'unused-session-authorization-test-key'
  process.env.TOKEN_ENCRYPTION_KEY = 'unused-session-encryption-test-key'
  const { prisma } = await import('../src/config/prisma.js')
  const { encryptText } = await import('../src/utils/crypto.js')
  const { browserGoogleClient } = await import('../src/modules/uploads/browser-google.service.js')
  const { refreshStaleUploadQuotas, selectUploadAccount } = await import('../src/modules/uploads/upload-routing.service.js')
  const encrypted = encryptText('fixture')
  const drive = {
    id: 'drive', provider: 'google_drive', status: 'connected', providerConfigId: 'config',
    accessTokenEncrypted: encrypted, refreshTokenEncrypted: encrypted, tokenExpiresAt: new Date(0), lastError: null,
  } as ConnectedAccount
  const original = { connectedAccount: prisma.connectedAccount, providerConfig: prisma.providerConfig }
  t.after(() => { Object.assign(prisma, original) })
  const writes: { where: Partial<ConnectedAccount>; data: Partial<ConnectedAccount> }[] = []
  Object.assign(prisma, {
    providerConfig: { findUniqueOrThrow: async () => ({ clientIdEncrypted: encrypted, clientSecretEncrypted: encrypted }) },
    connectedAccount: {
      findMany: async () => [drive],
      findUniqueOrThrow: async () => drive,
      updateMany: async (change: typeof writes[number]) => { writes.push(change) },
    },
  })
  let reason = 'temporarily_unavailable'
  const refresh = t.mock.method(OAuth2Client.prototype as unknown as { refreshTokenNoCache: () => Promise<never> }, 'refreshTokenNoCache', async () => {
    throw { response: { status: 400, data: { error: reason } } }
  })
  await assert.rejects(browserGoogleClient(drive), { code: 'UPLOAD_PROVIDER_UNAVAILABLE' })
  assert.equal(writes.length, 0)
  reason = 'invalid_grant'
  await assert.rejects(browserGoogleClient(drive), { code: googleReconnectCode })
  await refreshStaleUploadQuotas('user')
  assert.equal(writes.length, 2)
  for (const write of writes) {
    assert.equal(write.where.id, drive.id)
    assert.equal(write.where.refreshTokenEncrypted, encrypted)
    assert.equal(write.data.lastError, googleReconnectCode)
  }

  drive.lastError = googleReconnectCode
  await refreshStaleUploadQuotas('user')
  assert.equal(refresh.mock.callCount(), 3)
  const accounts = [drive]
  const db = {
    connectedAccount: { findMany: async () => accounts },
    uploadSession: { groupBy: async () => [] },
    uploadRoutingPolicy: { findUnique: async () => ({ mode: 'most_available' }) },
  } as unknown as Prisma.TransactionClient
  await assert.rejects(selectUploadAccount(db, 'user', 10n), { code: googleReconnectCode })
  accounts.push({ ...drive, id: 'healthy', lastError: null })
  assert.equal((await selectUploadAccount(db, 'user', 10n))?.id, 'healthy')
})
