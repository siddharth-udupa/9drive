import { randomUUID } from 'node:crypto'
import type { Prisma, UploadSession } from '@prisma/client'
import { env } from '../../config/env.js'
import { prisma } from '../../config/prisma.js'
import { hashToken } from '../../utils/crypto.js'
import { retryUploadWrite, transactionOptions } from './upload-transaction.js'
import { DRIVE_SESSION_MS, folderChanged, uploadBusy, UploadError } from './browser-upload.protocol.js'
import { lockUploadRouting, providerFolderForAccount, refreshStaleUploadQuotas, selectUploadAccount } from './upload-routing.service.js'

export type Transport = 'direct' | 'relay'
export type BrowserSession = Prisma.UploadSessionGetPayload<{ include: { targetConnectedAccount: true } }>
export type UploadKey = { userId: string; sessionId: string }

const includeAccount = { targetConnectedAccount: true } as const
export const writerLeaseMs = 150_000
const operationLeaseMs = 150_000

type StartUpload = {
  requestId: string
  fileName: string
  mimeType: string
  sizeBytes: bigint
  folderId: string | null
  targetAccountId: string | null
}

function keyWhere({ sessionId, userId }: UploadKey) {
  return { id: sessionId, userId, clientRequestId: { not: null } }
}

function noSpace() {
  return new UploadError(409, 'NO_ACCOUNT_WITH_ENOUGH_SPACE', 'No eligible storage account has enough space. Free storage or choose another account for a new upload.')
}

export function connectedAccount(session: BrowserSession) {
  const account = session.targetConnectedAccount
  if (!account || account.status !== 'connected') {
    throw new UploadError(409, 'UPLOAD_RECONNECT_ACCOUNT', 'Reconnect the selected storage account in Settings, then retry.')
  }
  return account
}

export async function startBrowserUpload(userId: string, request: StartUpload) {
  const fingerprint = hashToken(JSON.stringify([request.fileName, request.mimeType, request.sizeBytes.toString(), request.folderId, request.targetAccountId]))
  const where = { userId_clientRequestId: { userId, clientRequestId: request.requestId } }
  const findExisting = async (db: Prisma.TransactionClient) => {
    const existing = await db.uploadSession.findUnique({ where, include: includeAccount })
    if (existing && existing.requestFingerprint !== fingerprint) {
      throw new UploadError(409, 'UPLOAD_REQUEST_REUSED', 'This upload ID is already assigned to a different file or destination.')
    }
    return existing
  }

  const existing = await findExisting(prisma)
  if (existing) return existing
  if (request.sizeBytes > BigInt(env.MAX_UPLOAD_BYTES) || request.sizeBytes > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new UploadError(413, 'UPLOAD_TOO_LARGE', 'The file exceeds the configured upload limit.')
  }

  const { targetAccountId, folderId } = request
  await refreshStaleUploadQuotas(userId, targetAccountId)

  return retryUploadWrite('reserve', () => prisma.$transaction(async (db) => {
    await lockUploadRouting(db, userId)
    const started = await findExisting(db)
    if (started) return started
    if (folderId && !await db.folder.findFirst({ where: { id: folderId, userId, deletedAt: null }, select: { id: true } })) {
      throw new UploadError(404, 'UPLOAD_FOLDER_NOT_FOUND', 'The destination folder no longer exists.')
    }
    if (targetAccountId && !await db.connectedAccount.findFirst({ where: { id: targetAccountId, userId, status: 'connected' }, select: { id: true } })) {
      throw new UploadError(409, 'UPLOAD_RECONNECT_ACCOUNT', 'The selected storage account is unavailable. Check the connection in Settings.')
    }
    const account = await selectUploadAccount(db, userId, request.sizeBytes, targetAccountId)
    if (!account) throw noSpace()

    return db.uploadSession.create({
      data: {
        userId, clientRequestId: request.requestId, requestFingerprint: fingerprint,
        folderId: request.folderId, targetConnectedAccountId: account.id,
        fileName: request.fileName, mimeType: request.mimeType, sizeBytes: request.sizeBytes,
        status: 'uploading', reservationExpiresAt: new Date(Date.now() + DRIVE_SESSION_MS),
      },
      include: includeAccount,
    })
  }, transactionOptions))
}

export async function browserSession(key: UploadKey) {
  return prisma.uploadSession.findFirstOrThrow({ where: keyWhere(key), include: includeAccount })
}

export async function withUploadOperation<T>(key: UploadKey, run: (session: BrowserSession) => Promise<T>): Promise<T> {
  const operationId = randomUUID()
  // A connection can fail just after the lease was acquired. In that case
  // still attempt to release this ID, never the next writer's lease.
  let release = true
  try {
    const [session] = await prisma.uploadSession.updateManyAndReturn({
      where: {
        ...keyWhere(key), status: { not: 'completed' },
        OR: [{ operationId: null }, { operationExpiresAt: { lte: new Date() } }],
      },
      data: { operationId, operationExpiresAt: new Date(Date.now() + operationLeaseMs) },
      include: includeAccount,
    })
    if (!session) {
      release = false
      const current = await browserSession(key)
      if (current.status === 'completed') return run(current)
      throw uploadBusy()
    }
    return await run(session)
  } finally {
    if (release) await retryUploadWrite('release', () => prisma.uploadSession.updateMany({
      where: { id: key.sessionId, operationId },
      data: { operationId: null, operationExpiresAt: null },
    })).catch(() => console.warn('[upload] Could not release the operation lease'))
  }
}

export async function updateUpload(session: BrowserSession, data: Prisma.UploadSessionUncheckedUpdateManyInput, db: Prisma.TransactionClient = prisma) {
  const [updated] = await db.uploadSession.updateManyAndReturn({
    where: { id: session.id, status: 'uploading', operationId: session.operationId },
    data, include: includeAccount,
  })
  if (!updated) throw new UploadError(409, 'UPLOAD_STATE_CHANGED', 'The upload changed during this request. Check its status and retry if needed.')
  return updated
}

export async function ensureUploadReservation(session: BrowserSession) {
  if (session.reservationExpiresAt && session.reservationExpiresAt > new Date()) return session
  const account = connectedAccount(session)
  await refreshStaleUploadQuotas(session.userId, account.id)
  return prisma.$transaction(async (db) => {
    await lockUploadRouting(db, session.userId)
    if (!await selectUploadAccount(db, session.userId, session.sizeBytes, account.id)) throw noSpace()
    return updateUpload(session, { reservationExpiresAt: new Date(Date.now() + DRIVE_SESSION_MS) }, db)
  }, transactionOptions)
}

export async function claimWriter(session: BrowserSession, writerId: string, requested?: Transport) {
  const account = connectedAccount(session)
  if (session.writerId !== writerId && session.writerExpiresAt && session.writerExpiresAt > new Date()) throw uploadBusy()
  const transport = account.provider === 'google_drive' && env.GOOGLE_DIRECT_UPLOADS && (requested ?? session.transport) !== 'relay'
    ? 'direct' : 'relay'
  return updateUpload(session, { writerId, transport, writerExpiresAt: new Date(Date.now() + writerLeaseMs) })
}

export async function renewWriter(key: UploadKey, writerId: string) {
  const session = await browserSession(key)
  if (session.status !== 'uploading') return session
  connectedAccount(session)
  if (session.transport === 'direct' && !env.GOOGLE_DIRECT_UPLOADS) {
    throw new UploadError(409, 'UPLOAD_DIRECT_DISABLED', 'Direct transfers are paused. Retry to continue through 9Drive.')
  }
  const [renewed] = await prisma.uploadSession.updateManyAndReturn({
    where: { ...keyWhere(key), status: 'uploading', writerId, writerExpiresAt: { gt: new Date() } },
    data: { writerExpiresAt: new Date(Date.now() + writerLeaseMs) },
    include: includeAccount,
  })
  if (!renewed) throw uploadBusy()
  return renewed
}

export function requireWriter(session: BrowserSession, writerId: string) {
  if (session.writerId !== writerId || !session.writerExpiresAt || session.writerExpiresAt <= new Date()) throw uploadBusy()
}

export async function extendRelayOperation(session: BrowserSession) {
  const { count } = await prisma.uploadSession.updateMany({
    where: { id: session.id, status: 'uploading', operationId: session.operationId, writerId: session.writerId },
    data: { operationExpiresAt: new Date(Date.now() + operationLeaseMs), writerExpiresAt: new Date(Date.now() + writerLeaseMs) },
  })
  return count === 1
}

export async function destinationFolder(db: Prisma.TransactionClient, session: UploadSession, accountId: string) {
  if (!session.folderId) return null
  const folder = await db.folder.findFirst({ where: { id: session.folderId, userId: session.userId, deletedAt: null } })
  if (!folder || (session.transport === 'webdav' && folder.connectedAccountId !== accountId)) throw folderChanged()
  return { ...folder, providerFolderId: providerFolderForAccount(folder, accountId) }
}

type VerifiedFile = { name: string; mimeType: string; checksum: string | null }

export async function recordUploadedFile(session: BrowserSession, verified: VerifiedFile) {
  return retryUploadWrite('finalize', () => prisma.$transaction(async (db) => {
    await lockUploadRouting(db, session.userId)
    await db.$queryRaw`SELECT id FROM upload_sessions WHERE id = ${session.id} FOR UPDATE`
    const current = await db.uploadSession.findUniqueOrThrow({ where: { id: session.id }, include: includeAccount })
    if (current.status !== 'uploading') return { session: current, created: false }
    if (current.operationId !== session.operationId) throw uploadBusy()
    const account = connectedAccount(current)
    const [locked] = await db.$queryRaw<{ status: string }[]>`SELECT status FROM connected_accounts WHERE id = ${account.id} FOR SHARE`
    if (locked?.status !== 'connected') {
      throw new UploadError(409, 'UPLOAD_RECONNECT_ACCOUNT', 'Reconnect the selected storage account before completing this upload.')
    }
    if (current.folderId) await db.$queryRaw`SELECT id FROM folders WHERE id = ${current.folderId} FOR SHARE`
    const folder = await destinationFolder(db, current, account.id)
    if (account.provider === 'google_drive' && folder?.providerFolderId && folder.providerFolderId !== current.providerParentId) throw folderChanged()
    if (!current.expectedProviderFileId) throw new Error('Missing provider file ID for browser upload.')

    const identity = { userId: current.userId, connectedAccountId: account.id, provider: account.provider, providerFileId: current.expectedProviderFileId }
    const select = { id: true, name: true, sizeBytes: true } as const
    const existing = await db.file.findFirst({ where: identity, select })
    if (current.transport === 'webdav') {
      // A dashboard upload may have claimed the name while this PUT was in flight.
      if (!folder || folder.connectedAccountId !== account.id || folder.providerFolderId !== current.providerParentId) throw folderChanged()
      if (existing || await db.file.findFirst({
        where: { userId: current.userId, folderId: folder.id, name: verified.name, status: 'active' },
        select: { id: true },
      })) throw new UploadError(409, 'DAV_CONFLICT', 'The destination already exists.')
    }
    const file = existing ?? await db.file.create({
      select,
      data: {
        ...identity, folderId: current.folderId, sizeBytes: current.sizeBytes,
        name: verified.name, mimeType: verified.mimeType, checksum: verified.checksum,
      },
    })
    await db.auditLog.create({ data: {
      userId: current.userId, action: 'UPLOAD_FILE', entityType: 'file', entityId: file.id,
      metadata: { name: file.name, size: file.sizeBytes.toString() },
    } })
    // Account for the commit in an older quota snapshot until the provider refresh runs.
    await db.storageAccount.updateMany({
      where: { connectedAccountId: account.id, lastSyncedAt: { lt: current.createdAt }, availableBytes: { not: null } },
      data: { availableBytes: { decrement: current.sizeBytes }, usedBytes: { increment: current.sizeBytes } },
    })
    const completed = await db.uploadSession.update({
      where: { id: current.id },
      data: {
        status: 'completed', completedAt: new Date(), completedFileId: file.id, googleSessionUriEncrypted: null,
        reservationExpiresAt: null, writerId: null, writerExpiresAt: null,
      },
    })
    return { session: { ...completed, targetConnectedAccount: account }, created: true }
  }, transactionOptions))
}

export async function cancelBrowserUpload(key: UploadKey) {
  const session = await browserSession(key)
  if (session.status !== 'uploading') return session
  await prisma.uploadSession.updateMany({
    where: { ...keyWhere(key), status: 'uploading' },
    data: { status: 'canceled', cleanupAfter: new Date(), googleSessionUriEncrypted: null, reservationExpiresAt: null, writerId: null, writerExpiresAt: null },
  })
  return browserSession(key)
}
