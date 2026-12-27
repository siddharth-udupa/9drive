import { Router } from 'express'
import { z } from 'zod'
import { prisma } from '../../config/prisma.js'
import { env } from '../../config/env.js'
import { requireAuth, type AuthRequest } from '../../middleware/auth.middleware.js'
import { hashPassword, verifyPassword } from '../../utils/password.js'
import { hashToken, randomToken } from '../../utils/crypto.js'
import { normalizeEmail } from '../../utils/email.js'
import { signAccessToken } from '../../utils/jwt.js'
import { googleRedirectUriFromRequest, syncGoogleQuota } from '../google/google.service.js'
import { needsGoogleReconnect } from '../google/google-reconnect.js'
import { completeGoogleOAuth, googleOAuthCallback, oauthChallengeSchema, oauthCompletionSchema, startGoogleOAuth } from '../google/google-oauth-flow.js'

export const authRouter = Router()

const registerSchema = z.object({ name: z.string().min(2), email: z.string().email(), password: z.string().min(8), captchaToken: z.string().optional() })
const loginSchema = z.object({ email: z.string().email(), password: z.string().min(1) })
const refreshSchema = z.object({ refreshToken: z.string().min(1) })
const googleExchangeSchema = z.object({ token: z.string().min(1) })

async function createSession(userId: string, req: AuthRequest) {
  const refreshToken = randomToken()
  const expiresAt = new Date(Date.now() + env.REFRESH_TOKEN_TTL_DAYS * 24 * 60 * 60 * 1000)
  const session = await prisma.userSession.create({
    data: {
      userId,
      refreshTokenHash: hashToken(refreshToken),
      userAgent: req.header('User-Agent'),
      ipAddress: req.ip,
      expiresAt,
    },
  })
  return { accessToken: signAccessToken({ sub: userId, sid: session.id }), refreshToken }
}

async function verifyCaptcha(token: string | undefined) {
  if (!env.RECAPTCHA_SECRET_KEY) return true
  if (!token) return false
  const form = new URLSearchParams({ secret: env.RECAPTCHA_SECRET_KEY, response: token })
  const response = await fetch('https://www.google.com/recaptcha/api/siteverify', { method: 'POST', body: form })
  const data = await response.json() as { success?: boolean }
  return Boolean(data.success)
}

authRouter.post('/register', async (req, res, next) => {
  try {
    const body = registerSchema.parse(req.body)
    if (!(await verifyCaptcha(body.captchaToken))) return res.status(400).json({ code: 'CAPTCHA_FAILED', message: 'Captcha verification failed.' })
    const email = normalizeEmail(body.email)
    const existing = await prisma.user.findUnique({ where: { email } })
    if (existing) return res.status(409).json({ code: 'AUTH_EMAIL_TAKEN', message: 'Email already registered.' })
    const user = await prisma.user.create({ data: { name: body.name, email, passwordHash: await hashPassword(body.password) } })
    const tokens = await createSession(user.id, req)
    return res.status(201).json({ ...tokens, user: { id: user.id, name: user.name, email: user.email } })
  } catch (error) {
    return next(error)
  }
})

authRouter.post('/login', async (req, res, next) => {
  try {
    const body = loginSchema.parse(req.body)
    const user = await prisma.user.findUnique({ where: { email: normalizeEmail(body.email) } })
    if (!user || !(await verifyPassword(user.passwordHash, body.password))) return res.status(401).json({ code: 'AUTH_INVALID_CREDENTIALS', message: 'Invalid email or password.' })
    const tokens = await createSession(user.id, req)
    return res.json({ ...tokens, user: { id: user.id, name: user.name, email: user.email } })
  } catch (error) {
    return next(error)
  }
})

authRouter.get('/google/url', async (req, res, next) => {
  try {
    const challenge = oauthChallengeSchema.parse(req.query.challenge)
    const config = await prisma.providerConfig.findFirstOrThrow({ where: { userId: null, provider: 'google_drive', status: 'active' }, orderBy: { createdAt: 'desc' } })
    res.setHeader('Cache-Control', 'no-store')
    return res.json(await startGoogleOAuth(config, challenge, undefined, googleRedirectUriFromRequest(req)))
  } catch (error) {
    return next(error)
  }
})

authRouter.get('/google/callback', googleOAuthCallback)

authRouter.post('/google/complete', async (req, res, next) => {
  try {
    const input = oauthCompletionSchema.parse(req.body)
    const google = await completeGoogleOAuth(input, null, googleRedirectUriFromRequest(req)).catch(() => null)
    if (!google) return res.status(400).json({ code: 'GOOGLE_LOGIN_FAILED', message: 'Google sign-in expired or failed. Start again.' })
    const { connection, providerAccountId } = google
    const accountFilter = { provider: 'google_drive', providerAccountId }
    const handoffToken = randomToken()
    const result = await prisma.$transaction(async (db) => {
      const existingUser = await db.user.findUnique({ where: { email: connection.email } })
      const linked = existingUser ? await db.connectedAccount.findFirst({ where: { ...accountFilter, userId: existingUser.id } }) : null
      if (existingUser && !linked) return { error: 'link_required' } as const
      const refreshTokenEncrypted = google.refreshTokenEncrypted ?? (linked && !needsGoogleReconnect(linked) ? linked.refreshTokenEncrypted : null)
      if (!refreshTokenEncrypted) return { error: 'consent_required' } as const
      const verified = { emailVerifiedAt: new Date() }
      const name = connection.displayName || connection.email.split('@')[0] || 'Google User'
      const user = existingUser
        ? await db.user.update({ where: { id: existingUser.id }, data: verified })
        : await db.user.create({ data: { email: connection.email, name, passwordHash: await hashPassword(randomToken()), ...verified } })
      const data = { ...connection, refreshTokenEncrypted }
      const account = linked
        ? await db.connectedAccount.update({ where: { id: linked.id }, data })
        : await db.connectedAccount.create({ data: { ...accountFilter, ...data, userId: user.id } })
      await db.authHandoff.create({ data: { userId: user.id, tokenHash: hashToken(handoffToken), expiresAt: new Date(Date.now() + 5 * 60_000) } })
      return { accountId: account.id } as const
    })
    if (result.error === 'link_required') {
      return res.status(409).json({ code: 'GOOGLE_LINK_REQUIRED', message: 'Sign in to your existing 9Drive account first, then connect this Google account in Settings.' })
    }
    if (result.error === 'consent_required') {
      return res.status(400).json({ code: 'GOOGLE_LOGIN_FAILED', message: 'Google did not grant offline access. Start sign-in again.' })
    }
    void syncGoogleQuota(result.accountId).catch(() => undefined)
    res.setHeader('Cache-Control', 'no-store')
    return res.json({ token: handoffToken })
  } catch (error) {
    return next(error)
  }
})

authRouter.post('/google/exchange', async (req, res, next) => {
  try {
    const body = googleExchangeSchema.parse(req.body)
    const handoff = await prisma.authHandoff.findFirst({ where: { tokenHash: hashToken(body.token), usedAt: null, expiresAt: { gt: new Date() } }, include: { user: true } })
    if (!handoff) return res.status(401).json({ code: 'AUTH_GOOGLE_HANDOFF_INVALID', message: 'Google login session expired.' })
    const claimed = await prisma.authHandoff.updateMany({
      where: { id: handoff.id, usedAt: null, expiresAt: { gt: new Date() } }, data: { usedAt: new Date() },
    })
    if (!claimed.count) return res.status(401).json({ code: 'AUTH_GOOGLE_HANDOFF_INVALID', message: 'Google login session expired.' })
    res.setHeader('Cache-Control', 'no-store')
    const tokens = await createSession(handoff.userId, req)
    return res.json({ ...tokens, user: { id: handoff.user.id, name: handoff.user.name, email: handoff.user.email } })
  } catch (error) {
    return next(error)
  }
})

authRouter.post('/refresh', async (req, res, next) => {
  try {
    const body = refreshSchema.parse(req.body)
    const session = await prisma.userSession.findFirst({ where: { refreshTokenHash: hashToken(body.refreshToken), revokedAt: null, expiresAt: { gt: new Date() } } })
    if (!session) return res.status(401).json({ code: 'AUTH_SESSION_EXPIRED', message: 'Refresh token expired.' })
    return res.json({ accessToken: signAccessToken({ sub: session.userId, sid: session.id }) })
  } catch (error) {
    return next(error)
  }
})

authRouter.post('/logout', requireAuth, async (req: AuthRequest, res, next) => {
  try {
    await prisma.userSession.update({ where: { id: req.user!.sessionId }, data: { revokedAt: new Date() } })
    return res.json({ status: 'ok' })
  } catch (error) {
    return next(error)
  }
})

authRouter.get('/me', requireAuth, async (req: AuthRequest, res, next) => {
  try {
    const user = await prisma.user.findUniqueOrThrow({ where: { id: req.user!.id }, select: { id: true, name: true, email: true, status: true } })
    return res.json({ user })
  } catch (error) {
    return next(error)
  }
})
