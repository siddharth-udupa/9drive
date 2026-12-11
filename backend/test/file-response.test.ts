import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Response } from 'express'
import { setFileResponseHeaders } from '../src/modules/files/file-response.js'

function headersFor(mimeType: string, fileName: string) {
  const headers = new Headers()
  const response = { setHeader: headers.set.bind(headers) } as unknown as Response
  setFileResponseHeaders(response, mimeType, fileName, 'inline')
  return headers
}

test('serves active documents as downloads and retains sandboxed SVG previews', () => {
  const html = headersFor('text/html; charset=utf-8', 'notes.html')
  assert.match(html.get('Content-Disposition') ?? '', /^attachment;/)
  assert.equal(html.get('X-Content-Type-Options'), 'nosniff')
  assert.match(html.get('Content-Security-Policy') ?? '', /^sandbox;/)

  const svg = headersFor('image/svg+xml', 'drawing.svg')
  assert.match(svg.get('Content-Disposition') ?? '', /^inline;/)
  assert.match(svg.get('Content-Security-Policy') ?? '', /^sandbox;/)
})

test('preserves PDF previews and encodes Unicode filenames without invalid header bytes', () => {
  const pdf = headersFor('application/pdf', 'résumé.pdf')
  assert.equal(pdf.get('Content-Disposition'), `inline; filename="r_sum_.pdf"; filename*=UTF-8''r%C3%A9sum%C3%A9.pdf`)
  assert.equal(pdf.get('Content-Security-Policy'), null)
  assert.equal(pdf.get('Cache-Control'), 'private, no-store')
})
