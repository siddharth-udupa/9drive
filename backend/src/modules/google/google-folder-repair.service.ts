import { prisma } from '../../config/prisma.js'
import { childrenByParent } from '../folders/folder-tree.js'
import type { drive_v3 } from './google-client.js'

export async function repairGoogleFolders(drive: drive_v3.Drive, userId: string, accountId: string, appFolderId: string) {
  const missing = await prisma.folder.findMany({
    where: {
      userId, deletedAt: null, provider: 'google_drive', providerFolderId: null,
      OR: [{ connectedAccountId: accountId }, { connectedAccountId: null }],
    },
    select: {
      id: true, name: true, parentId: true, updatedAt: true, connectedAccountId: true,
      parent: { select: { userId: true, deletedAt: true, providerFolderId: true, connectedAccountId: true } },
    },
  })
  if (!missing.length) return

  // Start at roots and mapped parents. Children of a missing parent must wait
  // for its Drive ID, even if the database returned them first.
  const children = childrenByParent(missing)
  const queue: { folder: typeof missing[number]; parentId: string }[] = []
  for (const folder of missing) {
    const parent = folder.parent
    if (!folder.parentId) queue.push({ folder, parentId: appFolderId })
    else if (parent?.userId === userId && !parent.deletedAt && parent.providerFolderId) {
      if (parent.connectedAccountId === accountId) queue.push({ folder, parentId: parent.providerFolderId })
      // Cross-account virtual moves cannot be mirrored as physical Drive moves.
      else if (folder.connectedAccountId === accountId) queue.push({ folder, parentId: appFolderId })
    }
  }

  for (const { folder, parentId } of queue) {
    try {
      const providerFolderId = await prisma.$transaction(async (db) => {
        // Concurrent syncs skip this folder. Never hold the user's routing lock during Drive I/O.
        const rows = await db.$queryRaw<{ id: string }[]>`
          SELECT id FROM folders
          WHERE id = ${folder.id} AND user_id = ${userId} AND deleted_at IS NULL
            AND provider_folder_id IS NULL AND updated_at = ${folder.updatedAt}
            AND (connected_account_id IS NULL OR connected_account_id = ${accountId})
            AND NOT EXISTS (
              SELECT 1 FROM upload_sessions AS pending
              WHERE pending.folder_id = folders.id AND pending.target_connected_account_id = ${accountId}
                AND pending.status = 'uploading' AND pending.reservation_expires_at > NOW()
            )
          FOR NO KEY UPDATE SKIP LOCKED
        `
        if (!rows.length) return null
        const { data } = await drive.files.create({
          requestBody: { name: folder.name, mimeType: 'application/vnd.google-apps.folder', parents: [parentId] },
          fields: 'id',
        }, { timeout: 5_000, retry: false })
        if (!data.id) return null
        await db.folder.update({
          where: { id: folder.id }, data: { providerFolderId: data.id, connectedAccountId: accountId },
          select: { id: true },
        })
        return data.id
      }, { timeout: 8_000 })
      if (!providerFolderId) continue
      for (const child of children.get(folder.id) ?? []) queue.push({ folder: child, parentId: providerFolderId })
    } catch {
      console.warn('[folders] Google Drive folder repair deferred', { folderId: folder.id })
    }
  }
}
