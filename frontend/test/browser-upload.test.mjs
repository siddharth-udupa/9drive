import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { createServer } from 'vite'

// Load the actual client with its Vite aliases. No HTTP listener or Drive credentials.
const vite = await createServer({
  configFile: false, envFile: false,
  optimizeDeps: { noDiscovery: true },
  resolve: { alias: { '@': fileURLToPath(new URL('../src', import.meta.url)) } },
  server: { middlewareMode: true, hmr: false, watch: null, ws: false },
})
const { createUploadQueue, DirectChunkSizer, transferBrowserUpload } = await vite.ssrLoadModule('/src/lib/browser-upload.ts')
await vite.close()

const mib = 1024 * 1024
const ready = {
  sessionId: 'session', status: 'ready', offset: '0', provider: 'google_drive',
  transport: 'direct', writerLeaseMs: 150000,
  uploadUrl: 'https://www.googleapis.com/upload/drive/v3/files?upload_id=fixture',
}
const completed = size => ({ ...ready, status: 'completed', offset: String(size) })
Object.defineProperty(globalThis, 'localStorage', { value: { getItem: () => null }, configurable: true })
globalThis.window = { setTimeout: (fn) => setTimeout(fn, 0), clearTimeout }

function transfer(file, signal = new AbortController().signal) {
  return transferBrowserUpload({
    file, signal, writerId: 'writer', originalFile: true, onProgress() {},
    record: { requestId: file.name, fileName: file.name, size: file.size, hashes: [] },
  })
}

function mockDrive(respond) {
  const requests = []
  globalThis.XMLHttpRequest = class {
    upload = {}
    headers = new Headers()
    open() {}
    setRequestHeader(name, value) { this.headers.set(name, value) }
    getAllResponseHeaders() { return this.range ?? '' }
    send(body) {
      requests.push({ bytes: body.size, range: this.headers.get('Content-Range'), auth: this.headers.has('Authorization') })
      const result = respond(requests.length)
      if (result === 'timeout') this.ontimeout()
      else {
        Object.assign(this, result)
        this.onload()
      }
      this.onloadend()
    }
  }
  return requests
}

test('112 photos share two slots and each 10 MiB photo needs just one direct PUT', async () => {
  const enqueue = createUploadQueue()
  const bytes = new Blob([new Uint8Array(10 * mib)])
  const requests = mockDrive(() => ({ status: 200 }))
  let active = 0, peak = 0, finalHints = 0
  globalThis.fetch = async (url, init) => {
    if (url.endsWith('/reconcile')) {
      if (JSON.parse(init.body).complete) finalHints++
      return Response.json(completed(bytes.size))
    }
    return Response.json(ready)
  }
  await Promise.all(Array.from({ length: 112 }, (_, i) => enqueue(async () => {
    peak = Math.max(peak, ++active)
    const result = await transfer(new File([bytes], i + '.jpg'))
    active--
    assert.equal(result.status, 'completed')
  })))
  assert.equal(peak, 2)
  assert.equal(finalHints, 112)
  assert.equal(requests.length, 112)
  for (const request of requests) {
    assert.deepEqual(request, { bytes: bytes.size, range: 'bytes 0-10485759/10485760', auth: false })
  }
})

test('retries setup and final verification with the same identifiers without resending data', async () => {
  const requests = mockDrive(() => ({ status: 201 }))
  const calls = new Map()
  globalThis.fetch = async (url, init) => {
    if (!calls.has(url)) {
      calls.set(url, [init.body])
      return Response.json({ code: 'UPLOAD_PROVIDER_UNAVAILABLE' }, { status: 502 })
    }
    calls.get(url).push(init.body)
    return Response.json(url.endsWith('/reconcile') ? completed(4) : ready)
  }
  assert.equal((await transfer(new File(['data'], 'photo.jpg'))).status, 'completed')
  assert.equal(calls.size, 3)
  for (const bodies of calls.values()) assert.deepEqual(bodies, [bodies[0], bodies[0]])
  assert.equal(requests.length, 1)
})

test('a timeout resumes at the confirmed offset and reduces the next chunk', async () => {
  const requests = mockDrive(n => n === 1 ? 'timeout' : n === 2
    ? { status: 308, range: 'Range: bytes=0-6291455\r\n' } : { status: 200 })
  globalThis.fetch = async (url, init) => {
    if (!url.endsWith('/reconcile')) return Response.json(ready)
    return Response.json(init.body ? completed(9 * mib) : { ...ready, offset: String(2 * mib) })
  }
  assert.equal((await transfer(new File([new Uint8Array(9 * mib)], 'photo.jpg'))).status, 'completed')
  assert.deepEqual(requests.map(r => r.range), [
    'bytes 0-9437183/9437184', 'bytes 2097152-6291455/9437184', 'bytes 6291456-9437183/9437184',
  ])
})

test('a hidden Range and a lost final response both use Drive confirmation without duplicate bytes', async () => {
  const requests = mockDrive(n => n === 1 ? { status: 308 } : 'timeout')
  let checks = 0
  globalThis.fetch = async url => {
    if (!url.endsWith('/reconcile')) return Response.json(ready)
    checks++
    return Response.json(checks === 1 ? { ...ready, offset: String(16 * mib) } : completed(18 * mib))
  }
  const result = await transfer(new File([new Uint8Array(18 * mib)], 'photo.jpg'))
  assert.equal(result.status, 'completed')
  assert.equal(checks, 2)
  assert.deepEqual(requests.map(r => r.range), ['bytes 0-16777215/18874368', 'bytes 16777216-18874367/18874368'])
})

test('slow PUTs reduce the batch limit once, while fast chunks restore it', () => {
  const chunks = new DirectChunkSizer()
  const initial = chunks.size
  chunks.observe(initial, 10 * mib, 10 * mib, 70_000)
  chunks.observe(initial, 10 * mib, 10 * mib, 75_000)
  assert.equal(chunks.size, 8 * mib)
  chunks.observe(chunks.size, 8 * mib, 8 * mib, 4_000)
  assert.equal(chunks.size, initial)
})

test('permanent errors, exhausted retries and cancellation stop setup', async () => {
  const file = new File(['data'], 'photo.jpg')
  let attempts = 0
  globalThis.fetch = async () => {
    attempts++
    return Response.json({}, { status: 403 })
  }
  await assert.rejects(transfer(file), { status: 403 })
  assert.equal(attempts, 1)
  attempts = 0
  globalThis.fetch = async () => { attempts++; throw new TypeError('Offline') }
  await assert.rejects(transfer(file), /Offline/)
  assert.equal(attempts, 4)
  const controller = new AbortController()
  globalThis.fetch = async () => { attempts++; controller.abort(); throw new TypeError('Offline') }
  await assert.rejects(transfer(file, controller.signal), { name: 'AbortError' })
  assert.equal(attempts, 5)
})
