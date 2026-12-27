import type { ConnectedAccount, UploadSession } from '@prisma/client'
import { prisma } from '../../config/prisma.js'
import { UploadError } from './browser-upload.protocol.js'
import { lockUploadRouting } from './upload-routing.service.js'
import { retryUploadWrite, transactionOptions } from './upload-transaction.js'

// The provider has already accepted the bytes. Drive sync can discover the
// object before either the final chunk or a status check registers it.
export function recordLegacyUpload(
  session: UploadSession,
  account: Pick<ConnectedAccount, 'id' | 'provider'>,
  object: { id: string; name?: string; mimeType?: string },
) {
  const { userId, sizeBytes } = session
  const identity = { userId, connectedAccountId: account.id, provider: account.provider, providerFileId: object.id }
  return retryUploadWrite('legacy-finalize', () => prisma.$transaction(async (db) => {
    await lockUploadRouting(db, userId)
    const current = await db.uploadSession.findFirstOrThrow({
      where: { id: session.id, userId, targetConnectedAccountId: account.id, clientRequestId: null },
      select: { status: true, completedFileId: true, folderId: true },
    })
    if (current.status === 'completed') {
      // Never recreate a file that was permanently deleted after completion.
      if (!current.completedFileId) throw new UploadError(410, 'UPLOAD_FILE_GONE', 'The uploaded file no longer exists.')
      const file = await db.file.findFirstOrThrow({ where: { ...identity, id: current.completedFileId } })
      return { file, completedNow: false }
    }
    let file = await db.file.findFirst({ where: identity })
    if (!file) {
      const folder = current.folderId ? await db.folder.findFirst({
        where: { id: current.folderId, userId, deletedAt: null }, select: { id: true },
      }) : null
      file = await db.file.create({ data: {
        ...identity, folderId: folder?.id ?? null, sizeBytes,
        name: object.name || session.fileName, mimeType: object.mimeType || session.mimeType,
      } })
    }
    await db.uploadSession.update({
      where: { id: session.id },
      data: { status: 'completed', completedFileId: file.id, completedAt: new Date(), googleSessionUri: null, errorMessage: null },
      select: { id: true },
    })
    return { file, completedNow: true }
  }, transactionOptions))
}
