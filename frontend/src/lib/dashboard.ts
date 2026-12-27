import type { FolderItem } from '@/data/drive-data'

type AccountQuota = {
  storageAccount: { totalBytes: string | null; usedBytes: string; availableBytes: string | null } | null
}

// /connected-accounts already includes the quotas used by /storage/summary.
export function summarizeStorage(accounts: AccountQuota[] | null) {
  if (accounts === null) return null
  let totalBytes = 0n
  let usedBytes = 0n
  let availableBytes = 0n
  for (const { storageAccount } of accounts) {
    totalBytes += BigInt(storageAccount?.totalBytes ?? 0)
    usedBytes += BigInt(storageAccount?.usedBytes ?? 0)
    availableBytes += BigInt(storageAccount?.availableBytes ?? 0)
  }
  return { totalBytes, usedBytes, availableBytes }
}

export function indexFolders(folders: FolderItem[]) {
  const byId = new Map<string, FolderItem>()
  const children = new Map<string | null, FolderItem[]>()
  for (const folder of folders) {
    if (folder.id) byId.set(folder.id, folder)
    const parentId = folder.parentId ?? null
    const siblings = children.get(parentId)
    if (siblings) siblings.push(folder)
    else children.set(parentId, [folder])
  }
  return { byId, children }
}

export function folderView(index: ReturnType<typeof indexFolders>, folderId: string | null) {
  const folders = index.children.get(folderId) ?? []
  const activeFolder = folderId ? index.byId.get(folderId) : undefined
  const breadcrumbs: FolderItem[] = []
  const visited = new Set<string>()
  let current = activeFolder
  while (current?.id && !visited.has(current.id)) {
    breadcrumbs.push(current)
    visited.add(current.id)
    current = current.parentId ? index.byId.get(current.parentId) : undefined
  }
  return {
    activeFolder, folders, breadcrumbs: breadcrumbs.reverse(),
    recentFolders: activeFolder ? [] : folders.slice(0, 4),
    moreFolders: activeFolder ? [] : folders.slice(4),
  }
}
