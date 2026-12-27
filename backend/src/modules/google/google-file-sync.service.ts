import { google, type drive_v3 } from './google-client.js'
import { prisma } from '../../config/prisma.js'
import { UploadError } from '../uploads/browser-upload.protocol.js'
import { readDriveUpload } from '../uploads/browser-google.service.js'
import { lockUploadRouting } from '../uploads/upload-routing.service.js'
import { reconcileBrowserUpload, sweepCanceledBrowserUploads } from '../uploads/browser-upload.service.js'
import { ensureGoogleAppFolder, getAuthedGoogleClient, syncGoogleQuota } from './google.service.js'
import { repairGoogleFolders } from './google-folder-repair.service.js'

type DriveImport = { providerFileId: string; name: string; mimeType: string; sizeBytes: bigint; folderId: string | null }
type DriveScope = { userId: string; connectedAccountId: string; provider: string }

async function importDriveFiles(scope: DriveScope, files: DriveImport[]) {
  if (!files.length) return 0
  return prisma.$transaction(async (db) => {
    await lockUploadRouting(db, scope.userId)
    // Another sync or upload can register an object after this sync took its snapshot.
    const registered = await db.file.findMany({
      where: { ...scope, providerFileId: { in: files.map((file) => file.providerFileId) } },
      select: { providerFileId: true },
    })
    const registeredIds = new Set(registered.map((file) => file.providerFileId))
    const pending = files.filter((file) => !registeredIds.has(file.providerFileId))
    if (!pending.length) return 0
    const folderIds = new Set(pending.flatMap((file) => file.folderId ? [file.folderId] : []))
    const folders = folderIds.size ? await db.folder.findMany({
      where: { id: { in: [...folderIds] }, userId: scope.userId, deletedAt: null },
      select: { id: true },
    }) : []
    const activeFolders = new Set(folders.map((folder) => folder.id))
    const result = await db.file.createMany({
      data: pending.map((file) => ({
        ...scope, ...file, folderId: file.folderId && activeFolders.has(file.folderId) ? file.folderId : null,
      })),
    })
    return result.count
  })
}

async function* drivePages(drive: drive_v3.Drive, parentIds: Set<string>) {
  // Limit the length of each Drive query and keep its page tokens local to that query.
  const parents = [...parentIds]
  const batchSize = 25
  for (let i = 0; i < parents.length; i += batchSize) {
    const conditions = parents.slice(i, i + batchSize).map((id) => `'${id}' in parents`)
    const q = `(${conditions.join(' or ')}) and mimeType != 'application/vnd.google-apps.folder' and trashed = false`
    let pageToken: string | undefined
    do {
      const { data } = await drive.files.list({
        q, spaces: 'drive', fields: 'nextPageToken,incompleteSearch,files(id,name,mimeType,size,parents)', pageSize: 1000, pageToken,
      })
      // The deletion pass requires a complete inventory across all parent groups.
      if (data.incompleteSearch) throw new Error('Google Drive returned an incomplete file list. Please retry sync.')
      if (data.files?.length) yield data.files
      pageToken = data.nextPageToken ?? undefined
    } while (pageToken)
  }
}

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
  const existingFiles = await prisma.file.findMany({
    where: scope,
    select: {
      id: true, providerFileId: true, name: true, mimeType: true, sizeBytes: true, status: true, updatedAt: true,
      completedUpload: { select: { id: true } },
    },
  })
  const existingByProviderId = new Map(existingFiles.map((file) => [file.providerFileId, file]))
  const seen = new Set<string>()
  const uploadIssues = new Set<string>()
  let created = 0
  let updated = 0
  let deleted = 0

  for await (const files of drivePages(drive, parentIds)) {
    const imports: DriveImport[] = []
    const managed = await prisma.uploadSession.findMany({
      where: { userId, expectedProviderFileId: { in: files.flatMap((file) => file.id ? [file.id] : []) } },
      select: { id: true, expectedProviderFileId: true, targetConnectedAccountId: true, status: true, transport: true },
    })
    const managedById = new Map(managed.map((session) => [session.expectedProviderFileId, session]))

    for (const file of files) {
      if (!file.id || seen.has(file.id)) continue
      seen.add(file.id)
      if (!file.name || !file.mimeType) continue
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
        imports.push({
          providerFileId: file.id, name: file.name, mimeType: file.mimeType, sizeBytes,
          folderId: folderIdMap.get(file.parents?.[0] ?? '') ?? null,
        })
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
    created += await importDriveFiles(scope, imports)
  }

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

  await repairGoogleFolders(drive, userId, accountId, appFolderId)
  await sweepCanceledBrowserUploads({ userId, accountId })
  const review = await prisma.uploadSession.findMany({
    where: { userId, targetConnectedAccountId: account.id, status: 'canceled', errorMessage: { not: null } },
    select: { fileName: true, errorMessage: true }, take: 10, orderBy: { createdAt: 'desc' },
  })
  for (const session of review) uploadIssues.add(`${session.fileName}. ${session.errorMessage}`)
  await syncGoogleQuota(account.id).catch(() => undefined)
  return { accountId: account.id, created, updated, deleted, uploadIssues: [...uploadIssues].slice(0, 10) }
}
