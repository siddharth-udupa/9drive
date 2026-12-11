import type { Response } from 'express'
import { MIMEType, toUSVString } from 'node:util'

type Disposition = 'inline' | 'attachment'

const passivePreviewTypes = new Set([
  'application/pdf', 'text/plain', 'image/jpeg', 'image/png', 'image/gif', 'image/webp',
  'image/avif', 'image/bmp', 'image/x-icon', 'video/mp4', 'video/webm', 'video/ogg',
  'video/mpeg', 'video/quicktime', 'audio/mpeg', 'audio/mp4', 'audio/ogg', 'audio/webm',
  'audio/aac', 'audio/flac', 'audio/wav', 'audio/x-wav',
])

export function setFileResponseHeaders(res: Response, mimeType: string, fileName: string, disposition: Disposition = 'attachment') {
  let type = 'application/octet-stream'
  try {
    type = new MIMEType(mimeType).essence
  } catch {
    // Older uploads can have malformed MIME metadata.
  }
  if (!passivePreviewTypes.has(type)) {
    res.setHeader('Content-Security-Policy', "sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data:")
    if (type !== 'image/svg+xml') disposition = 'attachment'
  }

  const name = toUSVString(fileName).replace(/[\u0000-\u001f\u007f/\\]/g, '_') || 'file'
  const fallback = name.replace(/[^\x20-\x7e]|["%]/g, '_')
  const encoded = encodeURIComponent(name).replace(/['()*]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`)
  res.setHeader('Content-Disposition', `${disposition}; filename="${fallback}"; filename*=UTF-8''${encoded}`)
  res.setHeader('Content-Type', type)
  res.setHeader('X-Content-Type-Options', 'nosniff')
  res.setHeader('Cache-Control', 'private, no-store')
  res.setHeader('Referrer-Policy', 'no-referrer')
}
