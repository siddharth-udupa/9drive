import { prisma } from '../config/prisma.js'

export async function createAuditLog(userId: string, action: string, entityType: string, entityId?: string, metadata?: any) {
  try {
    await prisma.auditLog.create({
      data: {
        userId,
        action,
        entityType,
        entityId,
        metadata: metadata ? JSON.stringify(metadata) : undefined
      }
    })
  } catch (error) {
    console.error('Failed to create audit log:', error)
  }
}

export async function logFileBatch(userId: string, action: string, files: { id: string; name: string }[]) {
  if (!files.length) return
  try {
    await prisma.auditLog.createMany({
      data: files.map(({ id, name }) => ({
        userId, action, entityType: 'file', entityId: id, metadata: JSON.stringify({ name }),
      })),
    })
  } catch {
    // Preserve best-effort logging without exposing file metadata in server logs.
    console.warn('[audit] Failed to log batch', { action, count: files.length })
  }
}
