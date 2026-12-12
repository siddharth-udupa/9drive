import { timingSafeEqual } from 'node:crypto'
import { Router, type Request } from 'express'
import { z } from 'zod'
import { env } from '../../config/env.js'
import { hashToken } from '../../utils/crypto.js'
import { UploadError } from '../uploads/browser-upload.protocol.js'
import { listPhotos, putPhoto } from './webdav.service.js'

const id = z.string().regex(/^[\w-]+$/)
export const davConfig = z.object({
  username: id, passwordHash: z.string().regex(/^[0-9a-f]{64}$/),
  userId: id, accountId: id, folderId: id, providerFolderId: id, rootId: id,
  name: z.string().min(1).max(255),
})
export type DavConfig = z.infer<typeof davConfig>

const path = '/dav/camera/'
const methods = 'OPTIONS, PROPFIND, HEAD, PUT'
const imageTypes = new Map(Object.entries({
  jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp',
  heic: 'image/heic', heif: 'image/heif', avif: 'image/avif', dng: 'image/x-adobe-dng',
}))

function authorized(req: Request, config: DavConfig) {
  const basic = /^Basic ([\w+/]+=*)$/i.exec(req.get('Authorization') ?? '')
  if (!basic) return false
  const credentials = Buffer.from(basic[1], 'base64').toString('utf8')
  const prefix = config.username + ':'
  return credentials.startsWith(prefix) && timingSafeEqual(
    Buffer.from(hashToken(credentials.slice(prefix.length))), Buffer.from(config.passwordHash),
  )
}

function photoType(name: string) {
  if (!name || name.length > 255 || name.startsWith('.') || /[\/\\\x00-\x1f\x7f\ufffe\uffff]/.test(name)) return
  const extension = /\.([a-z]+)$/i.exec(name)?.[1]
  return extension && imageTypes.get(extension.toLowerCase())
}

function xml(value: string) {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
}

type Photo = Awaited<ReturnType<typeof listPhotos>>[number]

function properties(photo?: Photo) {
  const href = photo ? path + encodeURIComponent(photo.name) : path
  const extra = photo ? '<D:resourcetype/>' +
    '<D:getcontentlength>' + photo.sizeBytes + '</D:getcontentlength>' +
    '<D:getcontenttype>' + xml(photo.mimeType) + '</D:getcontenttype>' +
    '<D:getlastmodified>' + photo.updatedAt.toUTCString() + '</D:getlastmodified>' +
    '<D:creationdate>' + photo.createdAt.toISOString() + '</D:creationdate>' +
    '<D:getetag>"' + photo.id + '-' + photo.updatedAt.getTime() + '"</D:getetag>'
    : '<D:resourcetype><D:collection/></D:resourcetype>'
  return '<D:response><D:href>' + xml(href) + '</D:href><D:propstat><D:prop>' +
    '<D:displayname>' + xml(photo?.name ?? 'camera') + '</D:displayname>' + extra +
    '</D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>'
}

export function webdavRouter(config: DavConfig, hosted: boolean) {
  const router = Router()
  const limit = hosted ? Math.min(4 * 1024 * 1024, env.MAX_UPLOAD_BYTES) : env.MAX_UPLOAD_BYTES
  router.use(async (req, res) => {
    res.set('Cache-Control', 'no-store')
    try {
      const pathname = req.originalUrl.split('?')[0]
      if (pathname !== path.slice(0, -1) && !pathname.startsWith(path)) return res.sendStatus(404)
      if (!authorized(req, config)) {
        res.set('WWW-Authenticate', 'Basic realm="9Drive Camera", charset="UTF-8"')
        return res.sendStatus(401)
      }
      const name = decodeURIComponent(pathname.slice(path.length))
      const mimeType = photoType(name)
      if (name && !mimeType) return res.sendStatus(403)
      res.set({ Allow: methods, DAV: '1' })
      if (req.method === 'OPTIONS') return res.status(200).end()
      if (req.method === 'PUT') {
        if (!name || !mimeType) return res.sendStatus(405)
        if (req.get('Content-Range') || req.get('Content-Encoding')) return res.sendStatus(400)
        const length = req.get('Content-Length')
        if (!length) return res.sendStatus(411)
        if (BigInt(length) > BigInt(limit)) return res.sendStatus(413)
        if (!Number(length)) return res.sendStatus(400)
        const created = await putPhoto(config, name, mimeType, BigInt(length), req)
        return res.status(created ? 201 : 204).end()
      }
      if (req.method !== 'PROPFIND' && req.method !== 'HEAD') return res.sendStatus(405)
      const depth = req.get('Depth') ?? '1'
      if (req.method === 'PROPFIND' && !['0', '1'].includes(depth)) return res.sendStatus(403)
      const children = req.method === 'PROPFIND' && depth === '1'
      const files = await listPhotos(config, name, children)
      const photo = files[0]
      if (name && !photo) return res.sendStatus(404)
      if (req.method === 'HEAD') {
        if (photo) res.set({
          'Content-Length': String(photo.sizeBytes), 'Content-Type': photo.mimeType,
          'Last-Modified': photo.updatedAt.toUTCString(), ETag: '"' + photo.id + '-' + photo.updatedAt.getTime() + '"',
        })
        return res.status(200).end()
      }
      const body = (name ? '' : properties()) + files.filter(file => photoType(file.name)).map(properties).join('')
      return res.status(207).type('application/xml').send(
        '<?xml version="1.0" encoding="utf-8"?><D:multistatus xmlns:D="DAV:">' + body + '</D:multistatus>',
      )
    } catch (error) {
      if (res.destroyed || res.headersSent) return
      if (error instanceof URIError) return res.sendStatus(400)
      if (error instanceof UploadError) return res.sendStatus(error.code === 'UPLOAD_PROVIDER_QUOTA' ? 507 : error.status)
      return res.sendStatus(503)
    } finally {
      req.resume()
    }
  })
  return router
}
