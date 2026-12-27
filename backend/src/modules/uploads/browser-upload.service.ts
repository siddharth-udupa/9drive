import { DeleteObjectCommand, HeadObjectCommand } from '@aws-sdk/client-s3'
import { Readable } from 'node:stream'
import type { Request } from 'express'
import type { drive_v3 } from '../google/google-client.js'
import { env } from '../../config/env.js'
import { prisma } from '../../config/prisma.js'
import { encryptText } from '../../utils/crypto.js'
import { ensureGoogleAppFolder, syncGoogleQuota } from '../google/google.service.js'
import { buildS3ObjectKey, createS3Client, getS3ConfigForAccount, syncS3Quota, uploadS3Object } from '../s3/s3.service.js'
import {
  browserGoogleClient, driveUploadMetadata, googleRequestOptions, googleUploadRequest, matchesDriveUpload,
  openDriveSession, probeDriveSession, readDriveSessionUri, readDriveUpload, readDriveUploadDetails,
  sendDriveRelayChunk, uploadMarker, uploadMetadataOptions,
} from './browser-google.service.js'
import { DRIVE_SESSION_MS, folderChanged, relayRange, UploadError } from './browser-upload.protocol.js'
import {
  claimWriter, connectedAccount, destinationFolder, ensureUploadReservation, extendRelayOperation,
  recordUploadedFile, requireWriter, updateUpload, withUploadOperation,
  type BrowserSession, type Transport, type UploadKey,
} from './browser-upload.store.js'

const s3Marker = '9drive-upload-id'
const cleanupRetryMs = 15 * 60_000

type GoogleContext = Awaited<ReturnType<typeof browserGoogleClient>>
type S3Config = Awaited<ReturnType<typeof getS3ConfigForAccount>>

export function uploadView(session: BrowserSession, status = session.status === 'uploading' ? 'ready' : session.status, offset = 0n) {
  return {
    sessionId: session.id,
    status,
    offset: (status === 'completed' ? session.sizeBytes : offset).toString(),
    accountId: session.targetConnectedAccountId,
    provider: session.targetConnectedAccount?.provider ?? null,
    transport: session.transport,
    fileId: session.completedFileId,
    writerLeaseMs: session.writerExpiresAt ? Math.max(0, session.writerExpiresAt.getTime() - Date.now()) : 0,
    ...(status === 'canceled' && session.errorMessage ? { cleanupMessage: session.errorMessage } : {}),
  }
}

function objectMismatch() {
  return new UploadError(409, 'UPLOAD_OBJECT_MISMATCH', 'The uploaded object no longer matches this upload. Check the selected storage account before retrying.')
}

function providerPending() {
  return new UploadError(503, 'UPLOAD_PROVIDER_PENDING', 'Storage is still confirming the file. Retry to finish registering it.')
}

async function finishUpload(session: BrowserSession, name: string, mimeType: string, checksum: string | null) {
  const { session: saved } = await recordUploadedFile(session, { name, mimeType, checksum })
  // The first commit may have succeeded even when only the retry returned.
  if (saved.status === 'completed' && saved.targetConnectedAccountId) {
    const syncQuota = saved.targetConnectedAccount?.provider === 's3' ? syncS3Quota : syncGoogleQuota
    void syncQuota(saved.targetConnectedAccountId).catch(() => {
      console.warn('[upload] post-commit quota refresh failed', { accountId: saved.targetConnectedAccountId })
    })
  }
  return uploadView(saved)
}

async function finishGoogleUpload(session: BrowserSession, file: drive_v3.Schema$File) {
  if (!matchesDriveUpload(session, file)) throw objectMismatch()
  if (!session.providerParentId || !file.parents?.includes(session.providerParentId)) throw folderChanged()
  return finishUpload(session, file.name ?? session.fileName, file.mimeType ?? session.mimeType, file.md5Checksum ?? null)
}

async function googleToken(context: GoogleContext) {
  const result = await googleUploadRequest(() => context.auth.getAccessToken())
  if (!result?.token) throw new UploadError(409, 'UPLOAD_RECONNECT_ACCOUNT', 'Reconnect the selected Google Drive account in Settings.')
  return result.token
}

function allowedUploadOrigin(origin?: string) {
  const allowed = env.FRONTEND_URL.split(',').map((value) => value.trim().replace(/\/+$/, ''))
  return origin && allowed.includes(origin) ? origin : undefined
}

function driveRoot(session: BrowserSession, context: GoogleContext) {
  return googleUploadRequest(() => ensureGoogleAppFolder(connectedAccount(session), context.drive, uploadMetadataOptions.timeout))
}

async function googleParent(session: BrowserSession, context: GoogleContext, folderId?: string | null) {
  if (!folderId) return driveRoot(session, context)
  const parent = await googleUploadRequest(() => context.drive.files.get({
    fileId: folderId, fields: 'id,mimeType,trashed',
  }, uploadMetadataOptions), 'folder')
  if (parent?.data.mimeType !== 'application/vnd.google-apps.folder' || parent.data.trashed) throw folderChanged()
  return folderId
}

// Only share in-flight checks. A later upload must observe a moved or deleted folder.
const pendingParents = new Map<string, Promise<string | null>>()

function resolveGoogleParent(session: BrowserSession, context: GoogleContext, folderId?: string | null) {
  const key = JSON.stringify([connectedAccount(session).id, folderId ?? null])
  const pending = pendingParents.get(key)
  if (pending) return pending
  const lookup = googleParent(session, context, folderId).finally(() => pendingParents.delete(key))
  pendingParents.set(key, lookup)
  return lookup
}

async function prepareGoogleUpload(session: BrowserSession, context: GoogleContext, folderId?: string | null) {
  if (session.expectedProviderFileId) return session
  const [parentId, generated] = await Promise.all([
    resolveGoogleParent(session, context, folderId),
    googleUploadRequest(() => context.drive.files.generateIds({ count: 1, space: 'drive', type: 'files' }, uploadMetadataOptions)),
  ])
  const fileId = generated?.data.ids?.[0]
  if (!fileId || !parentId) throw providerPending()
  // Store the ID before creating any object, so every later attempt uses the same ID.
  return updateUpload(session, { expectedProviderFileId: fileId, providerParentId: parentId })
}

async function driveObject(session: BrowserSession, context: GoogleContext) {
  return session.expectedProviderFileId ? readDriveUpload(context.drive, session.expectedProviderFileId) : null
}

async function finishKnownGoogleObject(session: BrowserSession, context: GoogleContext) {
  const file = await driveObject(session, context)
  if (!file) throw providerPending()
  return finishGoogleUpload(session, file)
}

async function recoverGoogleToRoot(session: BrowserSession, context: GoogleContext) {
  const file = await driveObject(session, context)
  if (!file) throw new UploadError(409, 'UPLOAD_INCOMPLETE', 'Google Drive has no finished file to recover. Start a new upload in All Files.')
  if (!matchesDriveUpload(session, file) || !session.expectedProviderFileId) throw objectMismatch()
  const root = await driveRoot(session, context)
  const currentParent = file.parents?.[0]
  if (!root || !currentParent || (currentParent !== root && currentParent !== session.providerParentId)) throw folderChanged()
  if (currentParent !== root) {
    await googleUploadRequest(() => context.drive.files.update({
      fileId: session.expectedProviderFileId!, addParents: root, removeParents: currentParent, fields: 'id',
    }, googleRequestOptions), 'folder')
  }
  const moved = await updateUpload(session, { folderId: null, providerParentId: root })
  return finishKnownGoogleObject(moved, context)
}

async function resumeGoogleUpload(session: BrowserSession, writerId: string, origin?: string) {
  const context = await browserGoogleClient(connectedAccount(session))
  const existing = await driveObject(session, context)
  if (existing) return finishGoogleUpload(session, existing)

  session = await ensureUploadReservation(session)
  const folder = await destinationFolder(prisma, session, connectedAccount(session).id)
  if (session.providerParentId && folder?.providerFolderId && folder.providerFolderId !== session.providerParentId) throw folderChanged()
  session = await prepareGoogleUpload(session, context, folder?.providerFolderId)

  if (session.sizeBytes === 0n) {
    await googleUploadRequest(() => context.drive.files.create({ requestBody: driveUploadMetadata(session), fields: 'id' }, googleRequestOptions), 'conflict')
    return finishKnownGoogleObject(session, context)
  }

  const token = await googleToken(context)
  let offset = 0n
  let needsSession = !session.googleSessionUriEncrypted
  if (!needsSession) {
    const state = await probeDriveSession(session, token)
    if (state.state === 'complete') return finishKnownGoogleObject(session, context)
    if (state.state === 'ready') offset = state.offset
    needsSession = state.state === 'expired'
  }

  if (needsSession) {
    const uri = await openDriveSession(session, token, allowedUploadOrigin(origin))
    if (!uri) return finishKnownGoogleObject(session, context)
    session = await updateUpload(session, {
      googleSessionUriEncrypted: encryptText(uri), providerExpiresAt: new Date(Date.now() + DRIVE_SESSION_MS),
    })
  }
  // Give the writer a full lease after provider preparation and status checks.
  session = await claimWriter(session, writerId, session.transport === 'relay' ? 'relay' : 'direct')
  return { ...uploadView(session, 'ready', offset), ...(session.transport === 'direct' ? { uploadUrl: readDriveSessionUri(session) } : {}) }
}

async function s3Request<T>(request: () => Promise<T>, allowMissing = false) {
  try {
    return await request()
  } catch (error) {
    const status = (error as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode
    if (allowMissing && status === 404) return null
    if (error instanceof UploadError) throw error
    if (status === 401 || status === 403) throw new UploadError(409, 'UPLOAD_RECONNECT_ACCOUNT', 'Check the selected S3 account and its object permissions in Settings.')
    throw new UploadError(502, 'UPLOAD_PROVIDER_UNAVAILABLE', 'S3 could not confirm the upload. Retry to check its status.')
  }
}

async function readS3Upload(session: BrowserSession, config: S3Config) {
  if (!session.expectedProviderFileId) return null
  const client = createS3Client(config)
  const key = session.expectedProviderFileId
  try {
    return await s3Request(() => client.send(new HeadObjectCommand({ Bucket: config.bucket, Key: key }), {
      abortSignal: AbortSignal.timeout(15_000),
    }), true)
  } finally {
    client.destroy()
  }
}

async function finishS3Upload(session: BrowserSession, config: S3Config, recoverToRoot = false) {
  const object = await readS3Upload(session, config)
  if (!object) return null
  if (object.Metadata?.[s3Marker] !== session.id || object.ContentLength !== Number(session.sizeBytes)) throw objectMismatch()
  if (recoverToRoot) session = await updateUpload(session, { folderId: null })
  return finishUpload(session, session.fileName, session.mimeType, object.ETag?.replaceAll('"', '') ?? null)
}

export async function resumeBrowserUpload(key: UploadKey, writerId: string, options: { transport?: Transport; recoverToRoot?: boolean }, origin?: string) {
  return withUploadOperation(key, async (session) => {
    if (session.status !== 'uploading') return uploadView(session)
    const sameWriter = session.writerId === writerId
    session = await claimWriter(session, writerId, options.transport)
    const account = connectedAccount(session)
    if (account.provider === 'google_drive') {
      if (options.recoverToRoot) return recoverGoogleToRoot(session, await browserGoogleClient(account))
      return { ...await resumeGoogleUpload(session, writerId, origin), sameWriter }
    }

    const config = await getS3ConfigForAccount(account.id, session.userId)
    const finished = await finishS3Upload(session, config, options.recoverToRoot)
    if (finished) return finished
    if (options.recoverToRoot) throw new UploadError(409, 'UPLOAD_INCOMPLETE', 'S3 has no finished file to recover. Start a new upload in All Files.')
    session = await ensureUploadReservation(session)
    await destinationFolder(prisma, session, account.id)
    if (!session.expectedProviderFileId) {
      session = await updateUpload(session, { expectedProviderFileId: buildS3ObjectKey(config, session.userId, session.id, 'data') })
    }
    return uploadView(session)
  })
}

export async function reconcileBrowserUpload(key: UploadKey, expectComplete = false) {
  return withUploadOperation(key, async (session) => {
    if (session.status === 'canceled') return cleanupCanceledUpload(session)
    if (session.status === 'completed' || !session.expectedProviderFileId) return uploadView(session)
    const account = connectedAccount(session)
    if (account.provider === 's3') {
      return await finishS3Upload(session, await getS3ConfigForAccount(account.id, session.userId)) ?? uploadView(session)
    }

    const context = await browserGoogleClient(account)
    // A successful browser PUT or a Drive listing is only a hint. Verify the
    // pinned object ourselves, and only probe for an offset if it's missing.
    if (expectComplete || !session.googleSessionUriEncrypted) {
      const file = await driveObject(session, context)
      if (file) return finishGoogleUpload(session, file)
      if (!session.googleSessionUriEncrypted) return uploadView(session)
    }
    const result = await probeDriveSession(session, await googleToken(context))
    if (result.state === 'ready') return uploadView(session, 'ready', result.offset)
    const file = await driveObject(session, context)
    if (file) return finishGoogleUpload(session, file)
    if (result.state === 'expired') return uploadView(session, 'expired')
    throw providerPending()
  })
}

function requestLength(req: Request) {
  const length = req.get('Content-Length')
  if (req.get('Content-Type') !== 'application/octet-stream' || req.get('Content-Encoding')) {
    throw new UploadError(415, 'UPLOAD_INVALID_CONTENT_TYPE', 'Send the original file bytes as application/octet-stream.')
  }
  if (!length || !/^\d{1,16}$/.test(length)) throw new UploadError(411, 'UPLOAD_LENGTH_REQUIRED', 'The upload request needs a valid Content-Length header.')
  return BigInt(length)
}

async function* exactBody(req: Request, length: bigint) {
  let received = 0n
  for await (const chunk of req) {
    const data = chunk as Buffer
    received += BigInt(data.length)
    if (received > length) throw new UploadError(400, 'UPLOAD_SIZE_MISMATCH', 'The request body exceeded its declared length.')
    yield data
  }
  if (received !== length) throw new UploadError(400, 'UPLOAD_SIZE_MISMATCH', 'The request body was shorter than its declared length.')
}

async function relayToGoogle(session: BrowserSession, req: Request, length: bigint, signal: AbortSignal) {
  const range = req.get('Content-Range')
  const { first } = relayRange(range, length, session.sizeBytes)
  const context = await browserGoogleClient(connectedAccount(session))
  const token = await googleToken(context)
  const status = await probeDriveSession(session, token)
  if (status.state === 'complete') return finishKnownGoogleObject(session, context)
  if (status.state === 'expired') {
    const file = await driveObject(session, context)
    return file ? finishGoogleUpload(session, file) : uploadView(session, 'expired')
  }
  if (status.state !== 'ready' || status.offset !== first) {
    throw new UploadError(409, 'UPLOAD_OFFSET_CHANGED', 'Google Drive has a different upload offset. Check the status and retry.')
  }

  const chunks: Buffer[] = []
  for await (const chunk of exactBody(req, length)) chunks.push(chunk)
  signal.throwIfAborted()
  if (!await extendRelayOperation(session)) throw new UploadError(409, 'UPLOAD_STATE_CHANGED', 'The upload changed. Check its status before retrying.')
  const result = await sendDriveRelayChunk(session, token, range!, Buffer.concat(chunks), signal)
  if (result.state === 'ready') return uploadView(session, 'ready', result.offset)
  if (result.state === 'complete') return finishKnownGoogleObject(session, context)
  const file = await driveObject(session, context)
  return file ? finishGoogleUpload(session, file) : uploadView(session, 'expired')
}

async function relayToS3(session: BrowserSession, req: Request, length: bigint, controller: AbortController) {
  if (length !== session.sizeBytes || req.get('Content-Range')) {
    throw new UploadError(400, 'UPLOAD_SIZE_MISMATCH', 'Send the complete S3 file with the length declared at upload start.')
  }
  const account = connectedAccount(session)
  await destinationFolder(prisma, session, account.id)
  const config = await getS3ConfigForAccount(account.id, session.userId)
  const finished = await finishS3Upload(session, config)
  if (finished) return finished

  const body = Readable.from(exactBody(req, length), { objectMode: false })
  const heartbeat = setInterval(() => {
    void extendRelayOperation(session).then((active) => {
      if (!active) controller.abort()
    }).catch(() => controller.abort())
  }, 40_000)
  heartbeat.unref()
  const abort = () => body.destroy()
  controller.signal.addEventListener('abort', abort, { once: true })
  try {
    controller.signal.throwIfAborted()
    await s3Request(() => uploadS3Object(config, session.expectedProviderFileId!, body, session.mimeType, {
      contentLength: Number(length), metadata: { [s3Marker]: session.id }, abortController: controller,
    }))
    const completed = await finishS3Upload(session, config)
    if (!completed) throw providerPending()
    return completed
  } finally {
    clearInterval(heartbeat)
    controller.signal.removeEventListener('abort', abort)
    body.destroy()
  }
}

export async function relayBrowserUpload(key: UploadKey, writerId: string, req: Request, controller: AbortController) {
  const length = requestLength(req)
  return withUploadOperation(key, async (session) => {
    if (session.status !== 'uploading') return uploadView(session)
    requireWriter(session, writerId)
    if (session.transport !== 'relay' || !session.expectedProviderFileId) throw new UploadError(409, 'UPLOAD_RELAY_NOT_READY', 'Resume the upload through 9Drive before sending bytes.')
    if (!await extendRelayOperation(session)) throw new UploadError(409, 'UPLOAD_STATE_CHANGED', 'The upload changed. Check its status before retrying.')
    const account = connectedAccount(session)
    if (account.provider === 's3') return relayToS3(session, req, length, controller)
    if (!session.googleSessionUriEncrypted) return uploadView(session, 'expired')
    return relayToGoogle(session, req, length, controller.signal)
  })
}

async function updateCleanup(session: BrowserSession, cleanupAfter: Date | null, errorMessage: string | null = null) {
  await prisma.uploadSession.updateMany({
    where: { id: session.id, status: 'canceled', operationId: session.operationId },
    data: { cleanupAfter, errorMessage },
  })
  return uploadView({ ...session, cleanupAfter, errorMessage })
}

async function cleanupCanceledUpload(session: BrowserSession) {
  const fileId = session.expectedProviderFileId
  if (!fileId) return updateCleanup(session, null)
  const review = () => updateCleanup(session, null, 'The canceled upload changed in storage. Review the file on the selected account.')
  const account = connectedAccount(session)
  if (account.provider === 'google_drive') {
    const context = await browserGoogleClient(account)
    const object = await readDriveUploadDetails(context.drive, fileId)
    if (object) {
      const { file, etag } = object
      if (file.trashed && file.appProperties?.[uploadMarker] === session.id) return updateCleanup(session, null)
      if (!etag || etag.startsWith('W/') || !matchesDriveUpload(session, file) || !session.providerParentId || !file.parents?.includes(session.providerParentId)
        || file.name !== session.fileName || !file.createdTime || file.createdTime !== file.modifiedTime) return review()
      try {
        await googleUploadRequest(() => context.drive.files.update({
          fileId, requestBody: { trashed: true }, fields: 'id,trashed',
        }, { ...googleRequestOptions, headers: { 'If-Match': etag } }), 'object')
      } catch (error) {
        if (error instanceof UploadError && error.code === 'UPLOAD_OBJECT_CHANGED') return review()
        throw error
      }
      return updateCleanup(session, null)
    }
  } else {
    const config = await getS3ConfigForAccount(account.id, session.userId)
    const object = await readS3Upload(session, config)
    if (object) {
      if (object.Metadata?.[s3Marker] !== session.id || object.ContentLength !== Number(session.sizeBytes) || !object.ETag) return review()
      const client = createS3Client(config)
      try {
        await s3Request(() => client.send(new DeleteObjectCommand({ Bucket: config.bucket, Key: fileId, IfMatch: object.ETag }), {
          abortSignal: AbortSignal.timeout(15_000),
        }), true)
      } finally {
        client.destroy()
      }
      return updateCleanup(session, null)
    }
  }

  const expiresAt = session.providerExpiresAt?.getTime() ?? session.createdAt.getTime() + DRIVE_SESSION_MS
  return updateCleanup(session, Date.now() > expiresAt + cleanupRetryMs ? null : new Date(Date.now() + cleanupRetryMs))
}

export async function sweepCanceledBrowserUploads(scope?: { userId: string; accountId: string }) {
  const due = await prisma.uploadSession.findMany({
    where: {
      status: 'canceled', cleanupAfter: { lte: new Date() },
      ...(scope ? { userId: scope.userId, targetConnectedAccountId: scope.accountId } : {}),
    },
    orderBy: { cleanupAfter: 'asc' }, take: 10, select: { id: true, userId: true, providerExpiresAt: true, createdAt: true },
  })
  for (const session of due) {
    try {
      await reconcileBrowserUpload({ userId: session.userId, sessionId: session.id })
    } catch {
      const expiry = session.providerExpiresAt?.getTime() ?? session.createdAt.getTime() + DRIVE_SESSION_MS
      const overdue = Date.now() > expiry + cleanupRetryMs
      await prisma.uploadSession.updateMany({
        where: { id: session.id, status: 'canceled', cleanupAfter: { lte: new Date() } },
        data: overdue
          ? { cleanupAfter: null, errorMessage: '9Drive could not verify cleanup. Check the selected storage account for a late upload.' }
          : { cleanupAfter: new Date(Date.now() + cleanupRetryMs) },
      })
    }
  }
}
