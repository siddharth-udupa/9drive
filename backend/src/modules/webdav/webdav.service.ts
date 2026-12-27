import { createHash, randomUUID } from 'node:crypto'
import type { Request } from 'express'
import type { drive_v3 } from '../google/google-client.js'
import { fetch } from 'undici'
import { prisma } from '../../config/prisma.js'
import { hashToken } from '../../utils/crypto.js'
import {
  browserGoogleClient, googleRequestOptions, googleUploadRequest, matchesDriveUpload,
  objectFields, openDriveSession,
} from '../uploads/browser-google.service.js'
import { folderChanged, UploadError } from '../uploads/browser-upload.protocol.js'
import { recordUploadedFile, updateUpload, type BrowserSession } from '../uploads/browser-upload.store.js'
import { lockUploadRouting, refreshStaleUploadQuotas, selectUploadAccount } from '../uploads/upload-routing.service.js'
import type { DavConfig } from './webdav.routes.js'

function conflict() {
  return new UploadError(409, 'DAV_CONFLICT', 'The destination already exists or changed.')
}

async function destination(config: DavConfig) {
  const { userId, accountId, folderId, providerFolderId, name } = config
  const folder = await prisma.folder.findFirst({
    where: {
      id: folderId, userId, name, parentId: null, deletedAt: null, providerFolderId,
      provider: 'google_drive', connectedAccountId: accountId, user: { status: 'active' },
      connectedAccount: { userId, provider: 'google_drive', status: 'connected' },
    },
    include: { connectedAccount: true },
  })
  if (!folder?.connectedAccount || await prisma.workspaceInvite.count({
    where: { inviterId: userId, targetId: folderId, targetType: 'folder', revokedAt: null },
  })) throw folderChanged()
  return folder.connectedAccount
}

export async function listPhotos(config: DavConfig, name: string, children: boolean) {
  await destination(config)
  if (!name && !children) return []
  const files = await prisma.file.findMany({
    where: {
      userId: config.userId, folderId: config.folderId, connectedAccountId: config.accountId,
      provider: 'google_drive', status: 'active', deletedAt: null, ...(name ? { name } : {}),
    },
    select: { id: true, name: true, mimeType: true, sizeBytes: true, createdAt: true, updatedAt: true },
  })
  if (new Set(files.map(file => file.name)).size !== files.length) throw conflict()
  return files
}

const leaseMs = 15 * 60_000

async function reserve(config: DavConfig, fileName: string, mimeType: string, sizeBytes: bigint) {
  const { userId, accountId, folderId, providerFolderId } = config
  // Both servers use the same PostgreSQL primary key. Keep clientRequestId null
  // so the browser upload lifecycle cannot resume or cancel a DAV transfer.
  const id = 'dav-' + hashToken(JSON.stringify([userId, folderId, fileName]))
  const operationId = randomUUID()
  const expires = new Date(Date.now() + leaseMs)
  const include = { targetConnectedAccount: true } as const
  return prisma.$transaction(async db => {
    await lockUploadRouting(db, userId)
    const prior = await db.uploadSession.findUnique({ where: { id }, include })
    const files = await db.file.findMany({
      where: { userId, folderId, name: fileName, status: 'active' },
      select: { id: true, connectedAccountId: true, providerFileId: true }, take: 2,
    })
    if (prior && (prior.transport !== 'webdav' || prior.folderId !== folderId ||
      prior.targetConnectedAccountId !== accountId || prior.providerParentId !== providerFolderId ||
      prior.sizeBytes !== sizeBytes || prior.fileName !== fileName)) throw conflict()
    if (prior?.status === 'completed') {
      if (files.length !== 1 || files[0].id !== prior.completedFileId ||
        files[0].connectedAccountId !== accountId || files[0].providerFileId !== prior.expectedProviderFileId) throw conflict()
      return prior
    }
    if (files.length || (prior && prior.status !== 'uploading')) throw conflict()
    if (prior?.operationExpiresAt && prior.operationExpiresAt > new Date()) {
      throw new UploadError(423, 'DAV_BUSY', 'Upload in progress.')
    }
    if (!await selectUploadAccount(db, userId, sizeBytes, accountId)) {
      throw new UploadError(507, 'DAV_QUOTA', 'Insufficient space.')
    }
    const lease = { operationId, operationExpiresAt: expires, reservationExpiresAt: expires }
    if (prior) return db.uploadSession.update({ where: { id }, data: lease, include })
    return db.uploadSession.create({
      data: {
        id, userId, folderId, targetConnectedAccountId: accountId, providerParentId: providerFolderId,
        fileName, mimeType, sizeBytes, status: 'uploading', transport: 'webdav', ...lease,
      }, include,
    })
  })
}

async function checkTarget(drive: drive_v3.Drive, config: DavConfig, session: BrowserSession) {
  const fileId = config.providerFolderId
  const parent = await googleUploadRequest(() => drive.files.get({
    fileId, fields: 'id,name,parents,mimeType,trashed,shared,ownedByMe',
  }, googleRequestOptions), 'folder')
  const folder = parent?.data
  if (folder?.mimeType !== 'application/vnd.google-apps.folder' || folder.name !== config.name ||
    folder.trashed !== false || folder.shared !== false || !folder.ownedByMe ||
    !folder.parents?.includes(config.rootId)) throw folderChanged()

  // Drive permits duplicate names, including files that 9Drive hasn't synced yet.
  const name = session.fileName.replaceAll('\\', '\\\\').replaceAll("'", "\\'")
  const matches = await googleUploadRequest(() => drive.files.list({
    q: "'" + fileId + "' in parents and name = '" + name + "' and trashed = false",
    fields: 'nextPageToken,incompleteSearch,files(id)', spaces: 'drive', pageSize: 2,
  }, googleRequestOptions))
  if (!matches || matches.data.incompleteSearch || matches.data.nextPageToken ||
    matches.data.files?.some(file => file.id !== session.expectedProviderFileId)) throw conflict()
}

async function readPhoto(drive: drive_v3.Drive, session: BrowserSession) {
  const fileId = session.expectedProviderFileId
  if (!fileId) return null
  const result = await googleUploadRequest(() => drive.files.get({
    fileId, fields: objectFields + ',shared,ownedByMe,sha256Checksum',
  }, googleRequestOptions), 'object')
  return result?.data
}

// A retry is a complete PUT. Never append a new request to an abandoned partial
// transfer. Reopen a fresh upload against the same pre-generated Google ID.
async function streamPhoto(req: Request, session: BrowserSession, uri?: string) {
  const hash = createHash('sha256')
  let bytes = 0n
  async function* body() {
    for await (const chunk of req) {
      bytes += BigInt(chunk.length)
      hash.update(chunk)
      yield chunk
    }
  }
  if (uri) {
    const response = await fetch(uri, {
      method: 'PUT', redirect: 'manual', duplex: 'half',
      headers: { 'Content-Length': String(session.sizeBytes), 'Content-Type': session.mimeType },
      body: body(), signal: AbortSignal.timeout(leaseMs - 60_000),
    })
    await response.body?.cancel()
    if (!response.ok) throw new UploadError(503, 'DAV_INCOMPLETE', 'Retry the whole file.')
  } else {
    for await (const _ of body()) { /* Compare a replay without writing it. */ }
  }
  if (bytes !== session.sizeBytes || !req.complete) throw conflict()
  return hash.digest('hex')
}

export async function putPhoto(config: DavConfig, name: string, mimeType: string, size: bigint, req: Request) {
  const account = await destination(config)
  await refreshStaleUploadQuotas(config.userId, account.id)
  let session = await reserve(config, name, mimeType, size)
  const { id, operationId } = session
  try {
    const { auth, drive } = await browserGoogleClient(account)
    await checkTarget(drive, config, session)
    let photo = await readPhoto(drive, session)
    let uri: string | undefined
    if (!photo) {
      if (session.status === 'completed') throw conflict()
      if (!session.expectedProviderFileId) {
        const generated = await googleUploadRequest(() => drive.files.generateIds({ count: 1, space: 'drive' }, googleRequestOptions))
        const fileId = generated?.data.ids?.[0]
        if (!fileId) throw conflict()
        session = await updateUpload(session, { expectedProviderFileId: fileId })
      }
      const { token } = await auth.getAccessToken()
      if (!token) throw folderChanged()
      uri = await openDriveSession(session, token) ?? undefined
      if (!uri) throw new UploadError(503, 'DAV_PENDING', 'Retry after Drive confirms the file.')
    }
    const digest = await streamPhoto(req, session, uri)
    photo ??= await readPhoto(drive, session)
    if (!photo) throw new UploadError(503, 'DAV_PENDING', 'Retry after Drive confirms the file.')
    if (!matchesDriveUpload(session, photo) || photo.name !== name || !photo.ownedByMe ||
      photo.shared !== false || !photo.parents?.includes(config.providerFolderId) ||
      !photo.sha256Checksum || photo.sha256Checksum !== digest) throw conflict()
    await destination(config)
    if (session.status === 'completed') return false
    const saved = await recordUploadedFile(session, { name, mimeType, checksum: photo.md5Checksum ?? null })
    if (saved.session.status !== 'completed') throw conflict()
    return saved.created
  } finally {
    if (session.status !== 'completed' && operationId) await prisma.uploadSession.updateMany({
      where: { id, operationId },
      data: { operationId: null, operationExpiresAt: null, reservationExpiresAt: null },
    })
  }
}
