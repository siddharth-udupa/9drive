import { Router, type ErrorRequestHandler, type Request } from 'express'
import { z } from 'zod'
import { requireAuth, type AuthRequest } from '../../middleware/auth.middleware.js'
import { UploadError } from './browser-upload.protocol.js'
import { reconcileBrowserUpload, relayBrowserUpload, resumeBrowserUpload, uploadView } from './browser-upload.service.js'
import { cancelBrowserUpload, renewWriter, startBrowserUpload } from './browser-upload.store.js'

export const browserUploadRouter = Router()

const uuid = z.uuid()
const optionalId = z.string().max(191).nullish().transform((value) => value || null)
const startSchema = z.object({
  requestId: uuid,
  fileName: z.string().min(1).max(255).regex(/^[^\u0000-\u001f\u007f]+$/),
  mimeType: z.string().max(191).default('application/octet-stream').transform((value) => {
    const type = value.split(';')[0].trim().toLowerCase()
    return /^[\w!#$&^.+-]+\/[\w!#$&^.+-]+$/.test(type) && !type.startsWith('application/vnd.google-apps.')
      ? type : 'application/octet-stream'
  }),
  sizeBytes: z.string().regex(/^(0|[1-9]\d{0,15})$/).transform(BigInt),
  folderId: optionalId,
  targetAccountId: optionalId,
})
const resumeSchema = z.object({
  writerId: uuid,
  transport: z.enum(['direct', 'relay']).optional(),
  renew: z.boolean().optional(),
  recoverToRoot: z.boolean().optional(),
})

const key = (req: Request) => ({ userId: (req as AuthRequest).user!.id, sessionId: uuid.parse(req.params.id) })

browserUploadRouter.use((_req, res, next) => {
  res.setHeader('Cache-Control', 'no-store')
  next()
}, requireAuth)

browserUploadRouter.post('/', async (req, res) => {
  const body = startSchema.parse(req.body)
  const session = await startBrowserUpload((req as AuthRequest).user!.id, body)
  return res.json(uploadView(session))
})

browserUploadRouter.post('/:id/resume', async (req, res) => {
  const body = resumeSchema.parse(req.body)
  if (body.renew) return res.json(uploadView(await renewWriter(key(req), body.writerId)))
  return res.json(await resumeBrowserUpload(key(req), body.writerId, body, req.get('Origin')))
})

browserUploadRouter.post('/:id/reconcile', async (req, res) => {
  const { complete } = z.object({ complete: z.boolean().optional() }).parse(req.body ?? {})
  return res.json(await reconcileBrowserUpload(key(req), complete))
})

browserUploadRouter.put('/:id/data', async (req, res) => {
  const controller = new AbortController()
  const abort = () => { if (!res.writableEnded) controller.abort() }
  res.once('close', abort)
  try {
    const writerId = uuid.parse(req.get('X-Upload-Writer'))
    const result = await relayBrowserUpload(key(req), writerId, req, controller)
    if (!controller.signal.aborted || !res.destroyed) return res.json(result)
  } finally {
    res.removeListener('close', abort)
    req.resume()
  }
})

browserUploadRouter.delete('/:id', async (req, res) => {
  const session = await cancelBrowserUpload(key(req))
  if (session.status === 'canceled') {
    // The tombstone wins over late provider responses even if cleanup must be retried.
    return res.json(await reconcileBrowserUpload(key(req)).catch(() => uploadView(session)))
  }
  return res.json(uploadView(session))
})

const uploadErrors: ErrorRequestHandler = (error: unknown, _req, res, next) => {
  if (res.destroyed || res.headersSent) return
  if (error instanceof UploadError) return res.status(error.status).json({ code: error.code, message: error.message })
  return next(error)
}

browserUploadRouter.use(uploadErrors)
