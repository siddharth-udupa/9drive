import { Router } from 'express'
import { z } from 'zod'
import { prisma } from '../../config/prisma.js'
import { requireAuth, type AuthRequest } from '../../middleware/auth.middleware.js'
import { encryptText } from '../../utils/crypto.js'

export const providerConfigRouter = Router()
providerConfigRouter.use(requireAuth)

const schema = z.object({
  clientId: z.string().min(1),
  clientSecret: z.string().min(1),
  redirectUri: z.string().url(),
  scopes: z.array(z.string()).min(1),
})

providerConfigRouter.post('/google', async (req: AuthRequest, res, next) => {
  try {
    const body = schema.parse(req.body)
    const config = await prisma.providerConfig.create({
      data: {
        userId: req.user!.id,
        provider: 'google_drive',
        clientIdEncrypted: encryptText(body.clientId),
        clientSecretEncrypted: encryptText(body.clientSecret),
        redirectUri: body.redirectUri,
        scopes: body.scopes,
      },
    })
    return res.status(201).json({ id: config.id, provider: config.provider, redirectUri: config.redirectUri, scopes: config.scopes, status: config.status })
  } catch (error) {
    return next(error)
  }
})

providerConfigRouter.get('/', async (req: AuthRequest, res, next) => {
  try {
    const configs = await prisma.providerConfig.findMany({ where: { userId: req.user!.id }, select: { id: true, provider: true, redirectUri: true, scopes: true, status: true, createdAt: true } })
    return res.json({ configs })
  } catch (error) {
    return next(error)
  }
})

providerConfigRouter.delete('/:id', async (req: AuthRequest, res, next) => {
  try {
    const id = String(req.params.id)
    const userId = req.user!.id
    const inUse = await prisma.$transaction(async (db) => {
      // The foreign key cascades to accounts and files. Block new references until deletion.
      const [owned] = await db.$queryRaw<{ id: string }[]>`
        SELECT id FROM provider_configs WHERE id = ${id} AND user_id = ${userId} FOR UPDATE
      `
      if (!owned) return false
      const linked = await db.connectedAccount.findFirst({
        where: { providerConfigId: id, provider: { not: 's3' } }, select: { id: true },
      })
      if (linked) return true

      // Older releases attached S3 accounts to the latest Google config across all users.
      await db.connectedAccount.updateMany({
        where: { providerConfigId: id, provider: 's3' }, data: { providerConfigId: null },
      })
      await db.providerConfig.delete({ where: { id, userId } })
      return false
    })
    if (inUse) return res.status(409).json({ code: 'PROVIDER_CONFIG_IN_USE', message: 'A storage account still uses this OAuth configuration.' })
    return res.json({ status: 'ok' })
  } catch (error) {
    return next(error)
  }
})
