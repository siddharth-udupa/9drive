import type { TestContext } from 'node:test'
import type { Request, Response, Router } from 'express'

process.env.DATABASE_URL = 'unused'
process.env.FRONTEND_URL = 'https://dashboard.example'
process.env.JWT_ACCESS_SECRET = 'unused-session-authorization-test-key'
process.env.TOKEN_ENCRYPTION_KEY = 'unused-session-encryption-test-key'

export async function mockDatabase(t: TestContext, overrides: Record<string, unknown>) {
  const { prisma } = await import('../src/config/prisma.js')
  const mocks = {
    userSession: { findUnique: async () => ({ id: 'session', userId: 'user', expiresAt: new Date(Date.now() + 60_000) }) },
    ...overrides,
  }
  const original = Object.fromEntries(Object.keys(mocks).map(key => [key, Reflect.get(prisma, key)]))
  t.after(() => { Object.assign(prisma, original) })
  Object.assign(prisma, mocks)
}

export async function request(router: Router, method: string, url: string, body?: unknown) {
  const { signAccessToken } = await import('../src/utils/jwt.js')
  const query = Object.fromEntries(new URL(url, 'https://app.example').searchParams)
  const req = { method, url, query, body, header: () => 'Bearer ' + signAccessToken({ sub: 'user', sid: 'session' }) } as Request
  return new Promise<{ status: number; data: any }>((resolve, reject) => {
    let status = 200
    const res = {
      status(value: number) { status = value; return this },
      json(data: unknown) { resolve({ status, data }) },
    } as Response
    router(req, res, reject)
  })
}
