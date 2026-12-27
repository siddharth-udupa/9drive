import Busboy from 'busboy'
import type { ConnectedAccount, UploadSession } from '@prisma/client'
import type { NextFunction, Response } from 'express'
import { Router } from 'express'
import { Readable } from 'node:stream'
import { MIMEType } from 'node:util'
import { z } from 'zod'
import { env } from '../../config/env.js'
import { prisma } from '../../config/prisma.js'
import { requireAuth, type AuthRequest } from '../../middleware/auth.middleware.js'
import { ensureGoogleAppFolder, getAuthedGoogleClient, syncGoogleQuota } from '../google/google.service.js'
import { GoogleReconnectError } from '../google/google-reconnect.js'
import { buildS3ObjectKey, getS3ConfigForAccount, syncS3Quota, uploadS3Object } from '../s3/s3.service.js'
import { createAuditLog } from '../../utils/audit.js'
import { providerFolderForAccount, selectAccount } from './upload-routing.service.js'
import { recordLegacyUpload } from './legacy-upload.store.js'
import { browserUploadRouter } from './browser-upload.routes.js'
import { googleOffset, googleUploadUri, UploadError } from './browser-upload.protocol.js'

export const uploadRouter = Router()
uploadRouter.use('/browser', browserUploadRouter)

const uploadSizeSchema = z.union([z.string().regex(/^\d{1,16}$/), z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER)]).transform((size) => BigInt(size))
const mimeTypeSchema = z.string().max(191).transform((value, ctx) => {
  try {
    return new MIMEType(value || 'application/octet-stream').essence
  } catch {
    ctx.addIssue({ code: 'custom', message: 'Invalid file MIME type.' })
    return z.NEVER
  }
})
const filesMetaSchema = z.array(z.object({
  fieldName: z.string().min(1).max(100),
  fileName: z.string().min(1).max(255),
  mimeType: mimeTypeSchema,
  sizeBytes: uploadSizeSchema,
  folderId: z.string().nullish(),
})).min(1).max(25).refine((items) => new Set(items.map((item) => item.fieldName)).size === items.length)

async function* checkedUploadBody(file: Readable & { truncated?: boolean }, expected: bigint) {
  let count = 0n
  let lastChunk: Buffer | undefined
  const mismatch = () => new UploadError(400, 'UPLOAD_SIZE_MISMATCH', 'File size does not match its upload metadata.')
  for await (const chunk of file as AsyncIterable<Buffer>) {
    count += BigInt(chunk.length)
    if (count > expected) throw mismatch()
    // Hold the last chunk until EOF so storage cannot accept a truncated or oversized file.
    if (count === expected) lastChunk = chunk
    else yield chunk
  }
  if (file.truncated || count !== expected) throw mismatch()
  if (lastChunk) yield lastChunk
}

async function openGoogleUpload(account: Parameters<typeof getAuthedGoogleClient>[0], fileName: string, mimeType: string, size: bigint, parent: string, signal?: AbortSignal) {
  const auth = await getAuthedGoogleClient(account)
  const { token } = await auth.getAccessToken()
  if (!token) throw new Error('Google Drive authorization failed.')
  const response = await fetch('https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable', {
    method: 'POST',
    redirect: 'error',
    headers: {
      Authorization: `Bearer ${token}`, 'Content-Type': 'application/json',
      'X-Upload-Content-Type': mimeType, 'X-Upload-Content-Length': size.toString(),
    },
    body: JSON.stringify({ name: fileName, mimeType, parents: [parent] }),
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(20_000)]) : AbortSignal.timeout(20_000),
  })
  await response.body?.cancel()
  if (!response.ok) throw new Error('Google Drive could not start the upload.')
  return { token, url: googleUploadUri(response.headers.get('Location')) }
}

function logUpload(message: string, metadata?: Record<string, unknown>) {
  console.info('[upload]', message, metadata ?? '')
}

function syncQuotaInBackground(accountId: string, sessionId: string) {
  logUpload('quota sync started', { accountId, sessionId })
  syncGoogleQuota(accountId)
    .then(() => logUpload('quota sync completed', { accountId, sessionId }))
    .catch(() => logUpload('quota sync failed', { accountId, sessionId }))
}

async function completeResumable(session: UploadSession, account: ConnectedAccount, response: globalThis.Response) {
  const metadata = await response.json() as { id?: string; name?: string; mimeType?: string }
  if (!metadata?.id) throw new Error('Google Drive did not return the uploaded file ID.')
  const { file, completedNow } = await recordLegacyUpload(session, account, { ...metadata, id: metadata.id })
  if (completedNow) {
    await createAuditLog(session.userId, 'UPLOAD_FILE', 'file', file.id, { name: file.name, size: file.sizeBytes.toString() })
  }
  syncQuotaInBackground(account.id, session.id)
  return file
}

export async function handleUpload(req: AuthRequest, res: Response, next: NextFunction) {
  try {
    logUpload('request started', { userId: req.user!.id, contentLength: req.headers['content-length'] })
    const contentType = req.headers['content-type']
    if (!contentType?.includes('multipart/form-data')) return res.status(400).json({ code: 'UPLOAD_INVALID_CONTENT_TYPE', message: 'multipart/form-data required.' })

    let busboy: ReturnType<typeof Busboy>
    try {
      busboy = Busboy({ headers: req.headers, limits: { files: 25, fields: 5, fieldSize: 128 * 1024, fileSize: env.MAX_UPLOAD_BYTES + 1 } })
    } catch {
      return res.status(400).json({ code: 'UPLOAD_INVALID_MULTIPART', message: 'The multipart body could not be read.' })
    }
    const fields: { sizeBytes?: bigint; fileName?: string; mimeType?: string; folderId?: string } = {}
    let batchMeta: z.infer<typeof filesMetaSchema> | undefined
    let responded = false
    let fileSeen = false
    const seenFields = new Set<string>()
    const reservedBytesByAccount = new Map<string, bigint>()
    const completed: Array<Record<string, unknown>> = []
    const failed: Array<{ fileName: string; code: string; message: string }> = []
    const pendingUploads: Array<Promise<void>> = []
    const controller = new AbortController()
    res.once('close', () => {
      if (!res.writableFinished) controller.abort()
    })

    const fail = (status: number, code: string, message: string) => {
      if (responded) return
      responded = true
      controller.abort()
      req.unpipe(busboy)
      busboy.destroy()
      req.resume()
      return res.status(status).json({ code, message })
    }

    const uploadOne = async (fieldName: string, fileStream: Readable, info: { filename: string; mimeType: string }) => {
      const userId = req.user!.id
      const meta = batchMeta ? batchMeta.find((item) => item.fieldName === fieldName) : fields
      const fileName = meta?.fileName || info.filename || 'file'
      let sessionId: string | undefined
      let body: Readable | undefined
      let sizeError: unknown
      try {
        if (seenFields.has(fieldName)) throw new UploadError(400, 'UPLOAD_INVALID_METADATA', 'Each file field must have a unique name.')
        seenFields.add(fieldName)
        if (fileName.length > 255) throw new UploadError(400, 'UPLOAD_INVALID_METADATA', 'The file name exceeds 255 characters.')
        const sizeBytes = meta?.sizeBytes
        if (!sizeBytes || sizeBytes < 1n) throw new UploadError(400, 'UPLOAD_SIZE_REQUIRED', 'Send sizeBytes before the file field.')
        if (sizeBytes > BigInt(env.MAX_UPLOAD_BYTES)) throw new UploadError(413, 'UPLOAD_TOO_LARGE', 'File exceeds max upload size.')
        const parsedType = mimeTypeSchema.safeParse(meta?.mimeType ?? info.mimeType)
        const mimeType = parsedType.success ? parsedType.data : 'application/octet-stream'
        const folderId = meta?.folderId || null
        const folder = folderId ? await prisma.folder.findFirstOrThrow({ where: { id: folderId, userId, deletedAt: null } }) : null
        const account = await selectAccount(userId, sizeBytes, reservedBytesByAccount)
        if (!account) throw new UploadError(400, 'NO_ACCOUNT_WITH_ENOUGH_SPACE', 'No connected storage account has enough space for this upload.')

        const session = await prisma.uploadSession.create({ data: { userId, targetConnectedAccountId: account.id, folderId, fileName, mimeType, sizeBytes, status: 'uploading' } })
        sessionId = session.id
        body = Readable.from(checkedUploadBody(fileStream, sizeBytes), { objectMode: false })
        body.on('error', (error) => { sizeError = error })
        let providerFileId: string
        let uploadedName = fileName
        let uploadedMimeType = mimeType
        if (account.provider === 's3') {
          const config = await getS3ConfigForAccount(account.id, userId)
          providerFileId = buildS3ObjectKey(config, userId, session.id, fileName)
          await uploadS3Object(config, providerFileId, body, mimeType, { contentLength: Number(sizeBytes), abortController: controller })
        } else {
          const parent = providerFolderForAccount(folder, account.id) ?? await ensureGoogleAppFolder(account)
          const { token, url } = await openGoogleUpload(account, fileName, mimeType, sizeBytes, parent, controller.signal)
          const request: RequestInit & { duplex: 'half' } = {
            method: 'PUT', duplex: 'half', redirect: 'error', body: body as unknown as BodyInit, signal: controller.signal,
            headers: { Authorization: `Bearer ${token}`, 'Content-Type': mimeType, 'Content-Length': sizeBytes.toString(), 'Content-Range': `bytes 0-${sizeBytes - 1n}/${sizeBytes}` },
          }
          const response = await fetch(url, request)
          if (!response.ok) {
            await response.body?.cancel()
            throw new Error('Google Drive could not finish the upload.')
          }
          const file = await response.json() as { id?: string; name?: string; mimeType?: string }
          if (!file.id) throw new Error('Google Drive did not return the uploaded file ID.')
          providerFileId = file.id
          uploadedName = file.name ?? fileName
          uploadedMimeType = file.mimeType ?? mimeType
        }

        const { file } = await recordLegacyUpload(session, account, { id: providerFileId, name: uploadedName, mimeType: uploadedMimeType })
        completed.push({ ...file, sizeBytes: file.sizeBytes.toString() })
        if (account.provider === 's3') syncS3Quota(account.id).catch(() => undefined)
        else syncQuotaInBackground(account.id, session.id)
      } catch (error) {
        const cause = sizeError ?? error
        const known = cause instanceof UploadError || cause instanceof GoogleReconnectError
        const code = known ? cause.code : 'UPLOAD_FAILED'
        const message = known ? cause.message : 'Storage could not complete this upload.'
        if (sessionId) await prisma.uploadSession.updateMany({ where: { id: sessionId, status: 'uploading' }, data: { status: 'failed', errorMessage: message } }).catch(() => undefined)
        failed.push({ fileName, code, message })
      } finally {
        body?.destroy()
        fileStream.resume()
      }
    }

    busboy.on('field', (name, value, info) => {
      if (fileSeen || responded) return
      try {
        if (info.valueTruncated) throw new Error('Field too long')
        if (name === 'sizeBytes') fields.sizeBytes = uploadSizeSchema.parse(value)
        if (name === 'fileName') fields.fileName = z.string().min(1).max(255).parse(value)
        if (name === 'mimeType') fields.mimeType = mimeTypeSchema.parse(value)
        if (name === 'folderId') fields.folderId = value
        if (name === 'filesMeta') batchMeta = filesMetaSchema.parse(JSON.parse(value))
      } catch {
        // Busboy emits fields synchronously while parsing its current input.
        queueMicrotask(() => fail(400, 'UPLOAD_INVALID_METADATA', 'Upload metadata is invalid.'))
        controller.abort()
      }
    })

    busboy.on('file', (name, fileStream, info) => {
      fileStream.on('error', () => controller.abort())
      if (responded || controller.signal.aborted) return fileStream.resume()
      fileSeen = true
      pendingUploads.push(uploadOne(name, fileStream, info))
    })

    busboy.on('error', () => fail(400, 'UPLOAD_INVALID_MULTIPART', 'The multipart body could not be read.'))
    req.once('close', () => {
      if (!req.complete) {
        controller.abort()
        busboy.destroy()
      }
    })

    busboy.on('finish', () => {
      if (!responded && !fileSeen) return fail(400, 'UPLOAD_FILE_REQUIRED', 'file field required.')
      Promise.all(pendingUploads).then(() => {
        if (responded || res.destroyed) return
        responded = true
        if (completed.length === 0) return res.status(400).json({ code: failed[0]?.code ?? 'UPLOAD_FAILED', message: failed[0]?.message ?? 'Upload failed', failed })
        if (!batchMeta && completed.length === 1 && failed.length === 0) return res.status(201).json({ file: completed[0] })
        return res.status(201).json({ files: completed, failed })
      }).catch(next)
    })

    req.pipe(busboy)
  } catch (error) {
    return next(error)
  }
}

uploadRouter.post('/', requireAuth, handleUpload)

// Resumable upload endpoints

// 1. Initialize resumable session
uploadRouter.post('/resumable/init', requireAuth, async (req: AuthRequest, res, next) => {
  try {
    const body = z.object({
      fileName: z.string().min(1).max(255),
      mimeType: mimeTypeSchema,
      sizeBytes: uploadSizeSchema,
      folderId: z.string().nullable().optional(),
      targetAccountId: z.string().nullable().optional()
    }).parse(req.body)

    const sizeBytes = body.sizeBytes
    if (sizeBytes <= 0n) return res.status(400).json({ code: 'UPLOAD_SIZE_REQUIRED', message: 'Valid sizeBytes required.' })
    if (sizeBytes > BigInt(env.MAX_UPLOAD_BYTES)) return res.status(400).json({ code: 'UPLOAD_TOO_LARGE', message: 'File exceeds max upload size.' })

    const folderId = body.folderId || null
    const folder = folderId ? await prisma.folder.findFirstOrThrow({ where: { id: folderId, userId: req.user!.id, deletedAt: null } }) : null
    const account = await selectAccount(req.user!.id, sizeBytes, undefined, body.targetAccountId)
    if (!account) return res.status(400).json({ code: 'NO_ACCOUNT_WITH_ENOUGH_SPACE', message: 'No connected storage account has enough space.' })

    if (account.provider !== 'google_drive') {
      const session = await prisma.uploadSession.create({
        data: {
          userId: req.user!.id,
          targetConnectedAccountId: account.id,
          folderId,
          fileName: body.fileName,
          mimeType: body.mimeType,
          sizeBytes,
          status: 'uploading'
        }
      })
      return res.status(201).json({ sessionId: session.id, provider: account.provider, offset: 0 })
    }

    const targetParentId = providerFolderForAccount(folder, account.id) ?? await ensureGoogleAppFolder(account)
    const { url: sessionUri } = await openGoogleUpload(account, body.fileName, body.mimeType, sizeBytes, targetParentId)

    const session = await prisma.uploadSession.create({
      data: {
        userId: req.user!.id,
        targetConnectedAccountId: account.id,
        folderId,
        fileName: body.fileName,
        mimeType: body.mimeType,
        sizeBytes,
        status: 'uploading',
        googleSessionUri: sessionUri
      }
    })

    return res.status(201).json({ sessionId: session.id, provider: 'google_drive', offset: 0 })
  } catch (error) {
    return next(error)
  }
})

// 2. Query/Resume resumable status
uploadRouter.get('/resumable/status/:id', requireAuth, async (req: AuthRequest, res, next) => {
  try {
    const session = await prisma.uploadSession.findFirstOrThrow({
      where: { id: String(req.params.id), userId: req.user!.id }
    })

    if (session.status === 'completed') {
      return res.json({ status: 'completed', offset: session.sizeBytes.toString() })
    }

    if (!session.googleSessionUri || !session.targetConnectedAccountId) {
      return res.json({ status: 'uploading', offset: '0' })
    }

    const account = await prisma.connectedAccount.findFirstOrThrow({
      where: { id: session.targetConnectedAccountId, userId: req.user!.id }
    })
    const auth = await getAuthedGoogleClient(account)
    const token = await auth.getAccessToken()

    // Query Google Drive for uploaded offset
    const queryHeaders = new Headers()
    queryHeaders.set('Authorization', `Bearer ${token.token}`)
    queryHeaders.set('Content-Range', `bytes */${session.sizeBytes}`)

    const queryRes = await fetch(googleUploadUri(session.googleSessionUri), {
      redirect: 'manual',
      method: 'PUT',
      headers: queryHeaders
    })

    if (queryRes.status === 308) {
      await queryRes.body?.cancel()
      return res.json({ status: 'uploading', offset: googleOffset(queryRes.headers.get('range'), session.sizeBytes).toString() })
    }
    if (queryRes.ok) {
      await completeResumable(session, account, queryRes)
      return res.json({ status: 'completed', offset: session.sizeBytes.toString() })
    }

    await queryRes.body?.cancel()
    if (queryRes.status === 404 || queryRes.status === 410) return res.json({ status: 'failed', offset: '0' })
    return res.status(503).json({ code: 'UPLOAD_PROVIDER_UNAVAILABLE', message: 'Google Drive could not confirm the upload. Retry the status check.' })
  } catch (error) {
    if (error instanceof UploadError) return res.status(error.status).json({ code: error.code, message: error.message })
    // A database timeout does not tell us that the provider has zero bytes.
    return next(error)
  }
})

// 3. Upload chunk
uploadRouter.put('/resumable/chunk/:id', requireAuth, async (req: AuthRequest, res, next) => {
  try {
    const session = await prisma.uploadSession.findFirstOrThrow({
      where: { id: String(req.params.id), userId: req.user!.id }
    })

    const rangeHeader = req.headers['content-range']
    if (!rangeHeader || typeof rangeHeader !== 'string') {
      return res.status(400).json({ code: 'MISSING_CONTENT_RANGE', message: 'Content-Range header is required.' })
    }

    // Parse Content-Range, e.g. bytes 0-5242879/10485760
    const match = rangeHeader.match(/^bytes (\d{1,16})-(\d{1,16})\/(\d{1,16})$/)
    if (!match) return res.status(400).json({ code: 'INVALID_CONTENT_RANGE', message: 'Invalid Content-Range format.' })

    const startByte = BigInt(match[1])
    const endByte = BigInt(match[2])
    const totalBytes = BigInt(match[3])
    const length = req.get('Content-Length')
    if (totalBytes !== session.sizeBytes || endByte < startByte || endByte >= totalBytes || (length !== undefined && length !== (endByte - startByte + 1n).toString())) {
      return res.status(400).json({ code: 'INVALID_CONTENT_RANGE', message: 'The chunk range and length must match the upload session.' })
    }

    if (session.status === 'completed' && session.completedFileId && !session.clientRequestId) {
      req.resume()
      const file = await prisma.file.findFirstOrThrow({ where: { id: session.completedFileId, userId: session.userId } })
      return res.status(201).json({ status: 'completed', file: { ...file, sizeBytes: file.sizeBytes.toString() } })
    }
    if (!session.googleSessionUri || !session.targetConnectedAccountId) {
      return res.status(400).json({ code: 'UNSUPPORTED_PROVIDER', message: 'Only Google Drive resumable uploads supported.' })
    }

    const account = await prisma.connectedAccount.findFirstOrThrow({
      where: { id: session.targetConnectedAccountId, userId: req.user!.id }
    })
    const auth = await getAuthedGoogleClient(account)
    const token = await auth.getAccessToken()

    // Stream chunk body from client to Google Drive resumable URI
    const putHeaders = new Headers()
    putHeaders.set('Authorization', `Bearer ${token.token}`)
    putHeaders.set('Content-Range', rangeHeader)
    putHeaders.set('Content-Length', (endByte - startByte + 1n).toString())

    const putRes = await fetch(googleUploadUri(session.googleSessionUri), {
      redirect: 'manual',
      method: 'PUT',
      headers: putHeaders,
      body: req as any,
      duplex: 'half'
    } as any)

    if (putRes.status === 308) {
      await putRes.body?.cancel()
      return res.json({ status: 'uploading', offset: googleOffset(putRes.headers.get('range'), session.sizeBytes).toString() })
    }

    if (putRes.ok) {
      const file = await completeResumable(session, account, putRes)
      return res.status(201).json({ status: 'completed', file: { ...file, sizeBytes: file.sizeBytes.toString() } })
    }

    const errorMsg = await putRes.text()
    await prisma.uploadSession.updateMany({
      where: { id: session.id, status: 'uploading' },
      data: { status: 'failed', errorMessage: errorMsg }
    })

    return res.status(putRes.status).json({ code: 'UPLOAD_FAILED', message: errorMsg })
  } catch (error) {
    if (error instanceof UploadError) return res.status(error.status).json({ code: error.code, message: error.message })
    return next(error)
  }
})
