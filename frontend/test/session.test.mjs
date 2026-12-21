import assert from 'node:assert/strict'
import { beforeEach, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { createServer } from 'vite'

const vite = await createServer({
  configFile: false, envFile: false, optimizeDeps: { noDiscovery: true },
  resolve: { alias: { '@': fileURLToPath(new URL('../src', import.meta.url)) } },
  server: { middlewareMode: true, hmr: false, watch: null, ws: false },
})
const auth = await vite.ssrLoadModule('/src/lib/auth.ts')
const { apiFetch, apiResponse } = await vite.ssrLoadModule('/src/lib/api.ts')
await vite.close()

beforeEach(() => {
  const storage = new Map()
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
    getItem: key => storage.get(key) ?? null,
    setItem: (key, value) => storage.set(key, value),
    removeItem: key => storage.delete(key),
  } })
  globalThis.window = new EventTarget()
  auth.setAuthSession('old', 'refresh', { id: 'user' })
})

const failure = (code, status = 401) => Response.json({ code }, { status })

test('an expired session or rejected refresh clears the session and notifies the route guard', async () => {
  for (const code of ['AUTH_SESSION_EXPIRED', 'AUTH_INVALID_TOKEN']) {
    auth.setAuthSession('old', 'refresh', { id: 'user' })
    let cleared = 0
    const unsubscribe = auth.subscribeToSession(() => cleared++)
    globalThis.fetch = async url => url.endsWith('/auth/refresh') ? failure('AUTH_SESSION_EXPIRED') : failure(code)
    await assert.rejects(apiFetch('/auth/me'), { status: 401 })
    assert.equal(cleared, 1)
    assert.equal(auth.getAccessToken(), null)
    assert.equal(auth.getRefreshToken(), null)
    assert.equal(auth.getStoredUser(), null)
    unsubscribe()
  }
})

test('concurrent dashboard and download requests share a refresh and retry with the new token', async () => {
  let refreshes = 0
  globalThis.fetch = async (url, init) => {
    if (url.endsWith('/auth/refresh')) {
      refreshes++
      return Response.json({ accessToken: 'fresh' })
    }
    if (init.headers.get('Authorization') !== 'Bearer fresh') return failure('AUTH_INVALID_TOKEN')
    return url.endsWith('/download') ? new Response('bytes') : Response.json({ ok: true })
  }
  const [data, download] = await Promise.all([apiFetch('/files'), apiResponse('/files/1/download')])
  assert.equal(data.ok, true)
  assert.equal(await download.text(), 'bytes')
  assert.equal(refreshes, 1)
})

test('provider failures, login errors and temporary refresh failures preserve the session', async () => {
  let changed = 0
  window.addEventListener('9drive:storage-changed', () => changed++)
  globalThis.fetch = async () => failure('GOOGLE_DRIVE_RECONNECT_REQUIRED', 409)
  await assert.rejects(apiFetch('/files/sync-google'), { code: 'GOOGLE_DRIVE_RECONNECT_REQUIRED' })
  assert.equal(changed, 1)
  globalThis.fetch = async () => failure('GOOGLE_FILE_STREAM_FAILED')
  await assert.rejects(apiResponse('/files/1/download'), { code: 'GOOGLE_FILE_STREAM_FAILED' })
  globalThis.fetch = async () => failure('AUTH_INVALID_CREDENTIALS')
  await assert.rejects(apiFetch('/auth/login', { skipAuth: true }), { status: 401 })
  globalThis.fetch = async url => url.endsWith('/auth/refresh') ? failure('DATABASE_UNAVAILABLE', 503) : failure('AUTH_INVALID_TOKEN')
  await assert.rejects(apiFetch('/files'), { status: 503 })
  assert.equal(auth.getRefreshToken(), 'refresh')
})

test('late failures cannot clear a replacement session', async () => {
  globalThis.fetch = async () => {
    auth.setAuthSession('replacement', 'other', { id: 'other' })
    return failure('AUTH_SESSION_EXPIRED')
  }
  await assert.rejects(apiFetch('/files'), { status: 401 })
  assert.equal(auth.getAccessToken(), 'replacement')
})
