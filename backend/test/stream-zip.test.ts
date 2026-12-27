import assert from 'node:assert/strict'
import { test } from 'node:test'
import { PassThrough, Readable } from 'node:stream'
import type { Response } from 'express'
import { S3Client } from '@aws-sdk/client-s3'
import { mockDatabase } from './route-fixture.js'
import type { streamZip } from '../src/modules/files/stream-zip.js'

function files() {
  return ['one.jpg', 'two.jpg', 'three.jpg'].map(name => ({
    userId: 'user', name, mimeType: 'image/jpeg', provider: 's3', connectedAccountId: 's3', providerFileId: name,
  })) as Parameters<typeof streamZip>[0]
}

function response() {
  const chunks: Buffer[] = []
  const stream = new PassThrough()
  stream.on('data', (chunk) => chunks.push(chunk))
  return {
    res: Object.assign(stream, { setHeader() {} }) as unknown as Response,
    bytes: () => Buffer.concat(chunks),
  }
}

async function config() {
  const { encryptText } = await import('../src/utils/crypto.js')
  return {
    bucket: 'example', region: 'us-east-1',
    accessKeyIdEncrypted: encryptText('fixture'), secretAccessKeyEncrypted: encryptText('fixture'),
  }
}

test('ZIP opens one source at a time, stores JPEGs and releases its shared S3 client', async (t) => {
  const { streamZip } = await import('../src/modules/files/stream-zip.js')
  const find = t.mock.fn(config)
  await mockDatabase(t, { s3StorageConfig: { findFirstOrThrow: find } })
  const destroyed = t.mock.method(S3Client.prototype, 'destroy', () => {})
  let opened = 0
  let finished = 0
  t.mock.method(S3Client.prototype, 'send', async () => {
    assert.equal(opened, finished)
    opened++
    return { Body: Readable.from((async function* () {
      yield Buffer.from('photo-' + opened)
      finished++
    })()) }
  })
  const { res, bytes } = response()
  await streamZip(files(), res)
  assert.equal(finished, 3)
  assert.equal(destroyed.mock.callCount(), 1)
  assert.equal(find.mock.callCount(), 1)
  const zip = bytes()
  assert.equal(zip.readUInt32LE(0), 0x04034b50)
  assert.equal(zip.readUInt16LE(8), 0) // stored, no DEFLATE
  assert.equal(zip.readUInt32LE(zip.length - 22), 0x06054b50)
  assert.equal(zip.readUInt16LE(zip.length - 12), 3)
  for (const i of [1, 2, 3]) assert.ok(zip.includes('photo-' + i))
})

test('ZIP streams Google exports and ordinary files with one account lookup', async (t) => {
  const { streamZip } = await import('../src/modules/files/stream-zip.js')
  const { encryptText } = await import('../src/utils/crypto.js')
  const encrypted = encryptText('fixture')
  const find = t.mock.fn(async () => ({ clientIdEncrypted: encrypted, clientSecretEncrypted: encrypted }))
  await mockDatabase(t, { providerConfig: { findUniqueOrThrow: find } })
  const connectedAccount = {
    id: 'drive', status: 'connected', providerConfigId: 'config', tokenExpiresAt: new Date(Date.now() + 3600_000),
    accessTokenEncrypted: encrypted, refreshTokenEncrypted: encrypted,
  }
  const selected = files().slice(0, 2).map((file, i) => ({
    ...file, provider: 'google_drive', connectedAccountId: 'drive', connectedAccount,
    providerFileId: String(i), name: i ? 'photo.jpg' : 'notes',
    mimeType: i ? 'image/jpeg' : 'application/vnd.google-apps.document',
  })) as Parameters<typeof streamZip>[0]
  const urls: string[] = []
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    urls.push(url)
    return new globalThis.Response(urls.length === 1 ? 'exported' : 'original')
  })
  const { res, bytes } = response()
  await streamZip(selected, res)
  assert.equal(find.mock.callCount(), 1)
  assert.equal(urls.length, 2)
  assert.ok(urls[0].endsWith('/0/export?mimeType=application%2Fpdf'))
  assert.ok(urls[1].endsWith('/1?alt=media'))
  const zip = bytes()
  assert.ok(zip.includes('notes.pdf'))
  assert.ok(zip.includes('original'))
  assert.equal(zip.readUInt16LE(zip.length - 12), 2)
})

test('ZIP stops on a provider stream failure and does not report a partial archive as complete', async (t) => {
  const { streamZip } = await import('../src/modules/files/stream-zip.js')
  await mockDatabase(t, { s3StorageConfig: { findFirstOrThrow: config } })
  const destroyed = t.mock.method(S3Client.prototype, 'destroy', () => {})
  let opened = 0
  t.mock.method(S3Client.prototype, 'send', async () => {
    opened++
    return { Body: Readable.from((async function* () {
      yield Buffer.from('partial')
      if (opened === 2) throw new Error('interrupted')
    })()) }
  })
  const { res } = response()
  await assert.rejects(streamZip(files(), res))
  assert.ok(res.destroyed)
  assert.equal(opened, 2)
  assert.equal(destroyed.mock.callCount(), 1)
})
