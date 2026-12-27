type FolderNode = { id: string; parentId: string | null }

export function childrenByParent<T extends FolderNode>(folders: readonly T[]) {
  const children = new Map<string | null, T[]>()
  for (const folder of folders) {
    const siblings = children.get(folder.parentId)
    if (siblings) siblings.push(folder)
    else children.set(folder.parentId, [folder])
  }
  return children
}

export function folderTreeIds(rootId: string, folders: readonly FolderNode[]) {
  const children = childrenByParent(folders)
  const ids = new Set([rootId])
  // Set iteration visits appended IDs once, even for deep trees or a damaged cycle.
  for (const parentId of ids) {
    for (const child of children.get(parentId) ?? []) ids.add(child.id)
  }
  return ids
}
