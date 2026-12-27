import assert from 'node:assert/strict'
import { test } from 'node:test'
import { HeadBucketCommand, ListObjectsV2Command, S3Client } from '@aws-sdk/client-s3'
import type { ConnectedAccount } from '@prisma/client'
import { mockDatabase, request } from './route-fixture.js'

const form = { name: 'Storage', bucket: 'my-bucket', region: 'us-east-1', accessKeyId: 'fixture', secretAccessKey: 'fixture', quotaBytes: '100' }

test('long S3 keys fit the catalog columns, preserving identifiers and whole Unicode characters', async () => {
  const { buildS3ObjectKey } = await import('../src/modules/s3/s3.service.js')
  const user = 'u'.repeat(36)
  const session = 's'.repeat(36)
  const config = { prefix: '/9drive/' }
  const path = `9drive/${user}/${session}/`
  assert.equal(buildS3ObjectKey(config, user, session, 'photo.jpg'), path + 'photo.jpg')
  const key = buildS3ObjectKey(config, user, session, 'a' + '📷'.repeat(120))
  assert.equal(key, path + 'a' + '📷'.repeat(190 - path.length))
  assert.throws(() => buildS3ObjectKey({ prefix: 'x'.repeat(191) }, user, session, 'data'), /prefix is too long/)
})

test('S3 connects and reconnects without a Google config or OAuth credentials', async (t) => {
  const { connectedAccountRouter } = await import('../src/modules/connected-accounts/connected-account.routes.js')
  const steps: string[] = []
  t.mock.method(S3Client.prototype, 'send', async (command: HeadBucketCommand | ListObjectsV2Command) => {
    if (command instanceof HeadBucketCommand) {
      steps.push('probe')
      return {}
    }
    steps.push('list')
    return { Contents: [{ Size: 10 }], NextContinuationToken: command.input.ContinuationToken ? undefined : 'next' }
  })
  const writes: Partial<ConnectedAccount>[] = []
  const db = {
    connectedAccount: {
      upsert: async ({ create, update }: { create: ConnectedAccount; update: Partial<ConnectedAccount> }) => {
        writes.push(writes.length ? update : create)
        return { ...create, id: 'account' }
      },
    },
    s3StorageConfig: { upsert: t.mock.fn() },
    storageAccount: { upsert: async ({ create }: { create: unknown }) => create },
  }
  await mockDatabase(t, {
    $transaction: async (run: (tx: typeof db) => unknown) => {
      steps.push('transaction')
      return run(db)
    },
  })
  for (let i = 0; i < 2; i++) {
    const { status, data } = await request(connectedAccountRouter, 'POST', '/s3', form)
    assert.equal(status, 201)
    assert.deepEqual(steps.splice(0), ['probe', 'list', 'list', 'transaction'])
    assert.equal(db.s3StorageConfig.upsert.mock.callCount(), i + 1)
    for (const field of ['providerConfigId', 'accessTokenEncrypted', 'refreshTokenEncrypted', 'tokenExpiresAt'] as const) {
      assert.equal(writes[i][field], null)
    }
    assert.equal(data.account.storageAccount.usedBytes, '20')
    assert.equal(data.account.storageAccount.availableBytes, '80')
    assert.equal('accessTokenEncrypted' in data.account, false)
    assert.equal('refreshTokenEncrypted' in data.account, false)
  }
})

test('failed S3 reconnect leaves the previous connection untouched, including when listing fails after the bucket probe', async (t) => {
  const { connectedAccountRouter } = await import('../src/modules/connected-accounts/connected-account.routes.js')
  const transaction = t.mock.fn()
  await mockDatabase(t, {
    $transaction: transaction,
    connectedAccount: { findUnique: async () => ({ id: 'existing' }) },
    s3StorageConfig: {}, storageAccount: {},
  })
  let failHead = true
  t.mock.method(S3Client.prototype, 'send', async (command: HeadBucketCommand | ListObjectsV2Command) => {
    if (failHead || command instanceof ListObjectsV2Command) throw new Error('Access denied')
    return {}
  })
  for (const failure of [true, false]) {
    failHead = failure
    await assert.rejects(request(connectedAccountRouter, 'POST', '/s3', form), /Access denied/)
    assert.equal(transaction.mock.callCount(), 0)
  }
})

test('OAuth config deletion verifies ownership, protects linked Drives and detaches legacy S3 references', async (t) => {
  const { providerConfigRouter } = await import('../src/modules/provider-configs/provider-config.routes.js')
  let owned = false
  let linked = false
  const changes: unknown[] = []
  const db = {
    $queryRaw: async (sql: TemplateStringsArray, ...params: string[]) => {
      assert.match(sql.join('?'), /WHERE id = \? AND user_id = \? FOR UPDATE/)
      assert.deepEqual(params, ['config', 'user'])
      return owned ? [{ id: 'config' }] : []
    },
    connectedAccount: {
      findFirst: async ({ where }: { where: unknown }) => {
        assert.deepEqual(where, { providerConfigId: 'config', provider: { not: 's3' } })
        return linked ? { id: 'drive' } : null
      },
      updateMany: async (args: unknown) => changes.push(args),
    },
    providerConfig: { delete: async (args: unknown) => changes.push(args) },
  }
  await mockDatabase(t, { $transaction: (run: (tx: typeof db) => unknown) => run(db) })
  const remove = () => request(providerConfigRouter, 'DELETE', '/config')
  assert.equal((await remove()).status, 200)
  owned = linked = true
  const blocked = await remove()
  assert.equal(blocked.status, 409)
  assert.equal(blocked.data.code, 'PROVIDER_CONFIG_IN_USE')
  assert.deepEqual(changes, [])
  linked = false
  assert.equal((await remove()).status, 200)
  assert.deepEqual(changes, [
    { where: { providerConfigId: 'config', provider: 's3' }, data: { providerConfigId: null } },
    { where: { id: 'config', userId: 'user' } },
  ])
})
