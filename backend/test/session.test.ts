import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Request, Response } from 'express'

test('session lookup failures pass through to the error handler while an expired session returns 401', async (t) => {
  process.env.DATABASE_URL = 'unused'
  process.env.FRONTEND_URL = 'https://dashboard.example'
  process.env.JWT_ACCESS_SECRET = 'unused-session-authorization-test-key'
  process.env.TOKEN_ENCRYPTION_KEY = 'unused-session-encryption-test-key'
  const { prisma } = await import('../src/config/prisma.js')
  const { requireAuth } = await import('../src/middleware/auth.middleware.js')
  const { signAccessToken } = await import('../src/utils/jwt.js')
  const original = prisma.userSession
  t.after(() => { Object.assign(prisma, { userSession: original }) })
  const failure = new Error('Database unavailable')
  const req = { header: () => 'Bearer ' + signAccessToken({ sub: 'user', sid: 'session' }) } as Request
  let code: string | undefined
  const res = {
    status(status: number) {
      assert.equal(status, 401)
      return { json: (body: { code: string }) => { code = body.code } }
    },
  } as unknown as Response
  Object.assign(prisma, { userSession: { findUnique: async () => { throw failure } } })
  let forwarded: unknown
  await requireAuth(req, res, (error) => { forwarded = error })
  assert.equal(forwarded, failure)

  Object.assign(prisma, { userSession: { findUnique: async () => ({ userId: 'user', expiresAt: new Date(0) }) } })
  await requireAuth(req, res, () => assert.fail('Expired session passed authentication'))
  assert.equal(code, 'AUTH_SESSION_EXPIRED')
})
