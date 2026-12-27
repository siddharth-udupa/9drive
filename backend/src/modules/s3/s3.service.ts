import { DeleteObjectCommand, GetObjectCommand, HeadBucketCommand, ListObjectsV2Command, S3Client } from '@aws-sdk/client-s3'
import { Upload } from '@aws-sdk/lib-storage'
import type { ConnectedAccount, File, Prisma, S3StorageConfig } from '@prisma/client'
import type { Response } from 'express'
import type { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { z } from 'zod'
import { env } from '../../config/env.js'
import { prisma } from '../../config/prisma.js'
import { decryptText } from '../../utils/crypto.js'
import { setFileResponseHeaders } from '../files/file-response.js'
import { coalesceQuotaRefresh } from '../storage/quota-refresh.js'

type S3Config = S3StorageConfig
type S3Connection = Pick<S3Config, 'bucket' | 'region' | 'endpoint' | 'forcePathStyle' | 'accessKeyIdEncrypted' | 'secretAccessKeyEncrypted'>
type FileWithAccount = File & { connectedAccount: ConnectedAccount }
type StreamOptions = { disposition?: 'inline' | 'attachment' }

const s3AddressSchema = z.object({
  bucket: z.string().regex(/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/).refine((bucket) => !bucket.includes('..'), 'Enter a valid S3 bucket name.'),
  region: z.string().max(63).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, 'Enter a valid S3 region.'),
  endpoint: z.string().nullable().optional(),
})

function normalizeS3Endpoint(value: string) {
  try {
    const url = new URL(value)
    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) return null
    return url.href.replace(/\/$/, '')
  } catch {
    return null
  }
}

const allowedEndpoints = new Set(env.S3_ALLOWED_ENDPOINTS.split(',').map((value) => normalizeS3Endpoint(value.trim())).filter(Boolean))

export function validateS3Address(address: z.input<typeof s3AddressSchema>) {
  const { endpoint } = s3AddressSchema.parse(address)
  if (!endpoint) return undefined
  return z.string().refine((url) => allowedEndpoints.has(url), 'This S3 endpoint must be approved by the 9Drive operator.').parse(normalizeS3Endpoint(endpoint) ?? '')
}

export function createS3Client(config: S3Connection) {
  const endpoint = validateS3Address(config)
  return new S3Client({
    region: config.region,
    endpoint,
    forcePathStyle: config.forcePathStyle || Boolean(endpoint),
    credentials: {
      accessKeyId: decryptText(config.accessKeyIdEncrypted),
      secretAccessKey: decryptText(config.secretAccessKeyEncrypted),
    },
  })
}

export async function getS3ConfigForAccount(accountId: string, userId?: string) {
  return prisma.s3StorageConfig.findFirstOrThrow({ where: { connectedAccountId: accountId, status: 'active', connectedAccount: { status: 'connected' }, ...(userId ? { userId } : {}) } })
}

export async function testS3Connection(config: S3Connection) {
  const client = createS3Client(config)
  try {
    await client.send(new HeadBucketCommand({ Bucket: config.bucket }), { abortSignal: AbortSignal.timeout(30_000) })
  } finally {
    client.destroy()
  }
}

export function buildS3ObjectKey(config: Pick<S3Config, 'prefix'>, userId: string, fileId: string, fileName: string) {
  const directory = `${config.prefix.replace(/^\/+|\/+$/g, '')}/${userId}/${fileId}/`
  // The catalog stores the full display name separately. Keep the entire
  // object key within File.providerFileId and UploadSession.expectedProviderFileId.
  const room = 191 - Array.from(directory).length
  if (room < 1) throw new Error('The S3 storage prefix is too long for upload keys.')
  const name = fileName.replace(/[\\/]+/g, '-').replace(/[\u0000-\u001f\u007f]+/g, '') || 'file'
  return directory + Array.from(name).slice(0, Math.min(180, room)).join('')
}

export async function uploadS3Object(config: S3Config, key: string, body: NodeJS.ReadableStream, mimeType: string, options?: {
  contentLength: number
  metadata?: Record<string, string>
  abortController: AbortController
}) {
  const client = createS3Client(config)
  try {
    await new Upload({
      client,
      abortController: options?.abortController,
      params: {
        Bucket: config.bucket, Key: key, Body: body as Readable, ContentType: mimeType,
        ContentLength: options?.contentLength, Metadata: options?.metadata,
      },
    }).done()
  } finally {
    client.destroy()
  }
}

export async function deleteS3Object(file: FileWithAccount) {
  const config = await getS3ConfigForAccount(file.connectedAccountId)
  const client = createS3Client(config)
  try {
    await client.send(new DeleteObjectCommand({ Bucket: config.bucket, Key: file.providerFileId }))
  } finally {
    client.destroy()
  }
}

export async function readS3Quota(config: S3Connection & Pick<S3Config, 'quotaBytes'>) {
  const client = createS3Client(config)
  let usedBytes = 0n
  try {
    let continuationToken: string | undefined
    do {
      const response = await client.send(new ListObjectsV2Command({
        Bucket: config.bucket, ContinuationToken: continuationToken,
      }), { abortSignal: AbortSignal.timeout(30_000) })
      for (const object of response.Contents ?? []) usedBytes += BigInt(object.Size ?? 0)
      continuationToken = response.NextContinuationToken
    } while (continuationToken)
  } finally {
    client.destroy()
  }

  return {
    totalBytes: config.quotaBytes,
    usedBytes,
    availableBytes: config.quotaBytes === null ? null : config.quotaBytes - usedBytes,
    lastSyncedAt: new Date(),
  }
}

export function saveS3Quota(db: Prisma.TransactionClient, accountId: string, quota: Awaited<ReturnType<typeof readS3Quota>>) {
  return db.storageAccount.upsert({
    where: { connectedAccountId: accountId },
    create: { connectedAccountId: accountId, ...quota },
    update: quota,
  })
}

export const syncS3Quota = coalesceQuotaRefresh(async (accountId) => {
  const config = await getS3ConfigForAccount(accountId)
  return saveS3Quota(prisma, accountId, await readS3Quota(config))
})

export async function streamS3File(file: FileWithAccount, range: string | undefined, res: Response, options: StreamOptions = {}) {
  const config = await getS3ConfigForAccount(file.connectedAccountId)
  const client = createS3Client(config)
  try {
    const response = await client.send(new GetObjectCommand({ Bucket: config.bucket, Key: file.providerFileId, Range: range }))
    res.status(response.ContentRange ? 206 : 200)
    setFileResponseHeaders(res, response.ContentType ?? file.mimeType, file.name, options.disposition)
    res.setHeader('Accept-Ranges', 'bytes')
    if (response.ContentLength !== undefined) res.setHeader('Content-Length', response.ContentLength.toString())
    if (response.ContentRange) res.setHeader('Content-Range', response.ContentRange)

    const body = response.Body as Readable | undefined
    if (!body) return res.end()
    await pipeline(body, res)
  } finally {
    client.destroy()
  }
}
