import { google } from 'googleapis'
import { prisma } from '../../config/prisma.js'
import { UploadError } from '../uploads/browser-upload.protocol.js'
import { readDriveUpload } from '../uploads/browser-google.service.js'
import { lockUploadRouting } from '../uploads/upload-routing.service.js'
import { reconcileBrowserUpload, sweepCanceledBrowserUploads } from '../uploads/browser-upload.service.js'
import { ensureGoogleAppFolder, getAuthedGoogleClient, syncGoogleQuota } from './google.service.js'

export async function syncGoogleAppFolderFiles(accountId: string, userId: string) {
  const account = await prisma.connectedAccount.findFirstOrThrow({ where: { id: accountId, userId, provider: 'google_drive', status: 'connected' } })
  const drive = google.drive({ version: 'v3', auth: await getAuthedGoogleClient(account) })
  const appFolderId = await ensureGoogleAppFolder(account, drive)
  const userFolders = await prisma.folder.findMany({
    where: { userId, connectedAccountId: account.id },
    select: { id: true, providerFolderId: true },
  })
  const folderIdMap = new Map(userFolders.flatMap(({ id, providerFolderId }) => providerFolderId ? [[providerFolderId, id]] : []))
  const parentIds = new Set([appFolderId, ...folderIdMap.keys()])
  const scope = { userId, connectedAccountId: account.id, provider: 'google_drive' }
  const existingFiles = await prisma.file.findMany({ where: scope, include: { completedUpload: { select: { id: true } } } })
  const existingByProviderId = new Map(existingFiles.map((file) => [file.providerFileId, file]))
  const seen = new Set<string>()
  const q = `(${Array.from(parentIds, (id) => `'${id}' in parents`).join(' or ')}) and mimeType != 'application/vnd.google-apps.folder' and trashed = false`
  const uploadIssues = new Set<string>()
  let created = 0
  let updated = 0
  let deleted = 0
  let pageToken: string | undefined

  do {
    const { data } = await drive.files.list({ q, spaces: 'drive', fields: 'nextPageToken,files(id,name,mimeType,size,parents)', pageSize: 1000, pageToken })
    const managed = await prisma.uploadSession.findMany({
      where: { userId, expectedProviderFileId: { in: (data.files ?? []).flatMap((file) => file.id ? [file.id] : []) } },
      select: { id: true, expectedProviderFileId: true, targetConnectedAccountId: true, status: true, transport: true },
    })
    const managedById = new Map(managed.map((session) => [session.expectedProviderFileId, session]))

    for (const file of data.files ?? []) {
      if (!file.id || !file.name || !file.mimeType || seen.has(file.id)) continue
      seen.add(file.id)
      const session = managedById.get(file.id)
      const existing = existingByProviderId.get(file.id)
      if (session && session.targetConnectedAccountId !== account.id) continue
      if (session && session.status !== 'completed') {
        // A repeated DAV PUT verifies the original bytes before registration.
        if (session.transport === 'webdav') continue
        try {
          const result = await reconcileBrowserUpload({ userId, sessionId: session.id }, true)
          if (result.status === 'completed' && !existing) created += 1
          if (result.cleanupMessage) uploadIssues.add(`${file.name}. ${result.cleanupMessage}`)
        } catch (error) {
          if (!(error instanceof UploadError)) throw error
          if (error.code !== 'UPLOAD_BUSY') uploadIssues.add(`${file.name}. ${error.message}`)
        }
        continue
      }

      const sizeBytes = BigInt(file.size ?? 0)
      if (!existing) {
        if (session) continue
        const providerFileId = file.id
        const name = file.name
        const mimeType = file.mimeType
        const parentId = folderIdMap.get(file.parents?.[0] ?? '')
        await prisma.$transaction(async (db) => {
          await lockUploadRouting(db, userId)
          const folder = parentId ? await db.folder.findFirst({ where: { id: parentId, userId, deletedAt: null }, select: { id: true } }) : null
          await db.file.create({ data: { ...scope, providerFileId, name, mimeType, sizeBytes, folderId: folder?.id ?? null } })
        })
        created += 1
        continue
      }

      // Preserve app moves and trash status when refreshing provider metadata.
      if (existing.name !== file.name || existing.mimeType !== file.mimeType || existing.sizeBytes !== sizeBytes) {
        const result = await prisma.file.updateMany({
          where: { id: existing.id, updatedAt: existing.updatedAt },
          data: { name: file.name, mimeType: file.mimeType, sizeBytes },
        })
        updated += result.count
      }
    }
    pageToken = data.nextPageToken ?? undefined
  } while (pageToken)

  for (const file of existingFiles) {
    if (file.status !== 'active' || seen.has(file.providerFileId)) continue
    if (file.completedUpload) {
      // A list response can lag a just-completed upload. Confirm missing managed objects by ID.
      const object = await readDriveUpload(drive, file.providerFileId)
      if (object && !object.trashed && object.parents?.some((parent) => parentIds.has(parent))) continue
    }
    const result = await prisma.file.updateMany({
      where: { id: file.id, status: 'active', updatedAt: file.updatedAt },
      data: { status: 'deleted', deletedAt: new Date() },
    })
    deleted += result.count
  }

  await sweepCanceledBrowserUploads({ userId, accountId })
  const review = await prisma.uploadSession.findMany({
    where: { userId, targetConnectedAccountId: account.id, status: 'canceled', errorMessage: { not: null } },
    select: { fileName: true, errorMessage: true }, take: 10, orderBy: { createdAt: 'desc' },
  })
  for (const session of review) uploadIssues.add(`${session.fileName}. ${session.errorMessage}`)
  await syncGoogleQuota(account.id).catch(() => undefined)
  return { accountId: account.id, created, updated, deleted, uploadIssues: [...uploadIssues].slice(0, 10) }
}
