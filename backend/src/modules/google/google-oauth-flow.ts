import type { ProviderConfig } from '@prisma/client'
import type { Request, Response } from 'express'
import { CodeChallengeMethod } from 'google-auth-library'
import { google } from './google-client.js'
import { z } from 'zod'
import { env } from '../../config/env.js'
import { prisma } from '../../config/prisma.js'
import { encryptText, hashToken, randomToken } from '../../utils/crypto.js'
import { normalizeEmail } from '../../utils/email.js'
import { createOAuthClient } from './google.service.js'

export const oauthChallengeSchema = z.string().regex(/^[a-f0-9]{64}$/)
const stateSchema = z.string().regex(/^[A-Za-z0-9_-]{43}$/)
const codeSchema = z.string().min(1).max(2048)
const responseSchema = z.object({ state: stateSchema, code: codeSchema })
export const oauthCompletionSchema = responseSchema.extend({ verifier: oauthChallengeSchema })

export async function startGoogleOAuth(config: ProviderConfig, challenge: string, userId?: string, requestRedirectUri?: string) {
  const state = randomToken()
  await prisma.oauthState.create({ data: {
    userId, providerConfigId: config.id, flow: userId ? 'connect' : 'login',
    stateHash: hashToken(`${state}.${challenge}`), expiresAt: new Date(Date.now() + 10 * 60_000),
  } })
  const url = createOAuthClient(config, requestRedirectUri).generateAuthUrl({
    access_type: 'offline', prompt: 'consent', include_granted_scopes: true,
    scope: config.scopes as string[], state,
    code_challenge: Buffer.from(challenge, 'hex').toString('base64url'),
    code_challenge_method: CodeChallengeMethod.S256,
  })
  return { state, url }
}

export function googleOAuthCallback(req: Request, res: Response) {
  const response = responseSchema.safeParse(req.query)
  const target = new URL('/google-auth', env.FRONTEND_URL)
  if (response.success) target.hash = new URLSearchParams(response.data).toString()
  else {
    const state = stateSchema.safeParse(req.query.state)
    if (state.success) target.hash = new URLSearchParams({ state: state.data }).toString()
    target.searchParams.set('status', 'error')
  }
  res.setHeader('Referrer-Policy', 'no-referrer')
  res.setHeader('Cache-Control', 'no-store')
  return res.redirect(target.toString())
}

export async function completeGoogleOAuth(input: z.infer<typeof oauthCompletionSchema>, userId: string | null, requestRedirectUri?: string) {
  const where = {
    stateHash: hashToken(`${input.state}.${hashToken(input.verifier)}`),
    flow: userId ? 'connect' : 'login', userId, usedAt: null, expiresAt: { gt: new Date() },
    providerConfig: { status: 'active' },
  }
  const state = await prisma.oauthState.findFirst({ where, include: { providerConfig: true } })
  if (!state || (await prisma.oauthState.updateMany({ where: { ...where, id: state.id }, data: { usedAt: new Date() } })).count !== 1) return null

  const client = createOAuthClient(state.providerConfig, requestRedirectUri)
  const { tokens } = await client.getToken({ code: input.code, codeVerifier: input.verifier })
  if (!tokens.access_token) return null
  client.setCredentials(tokens)
  const { data: profile } = await google.oauth2({ version: 'v2', auth: client }).userinfo.get()
  if (!profile.id || !profile.email || profile.verified_email !== true) return null

  return {
    providerAccountId: profile.id,
    refreshTokenEncrypted: tokens.refresh_token ? encryptText(tokens.refresh_token) : null,
    connection: {
      providerConfigId: state.providerConfigId,
      email: normalizeEmail(profile.email),
      displayName: profile.name ?? null,
      avatarUrl: profile.picture ?? null,
      accessTokenEncrypted: encryptText(tokens.access_token),
      tokenExpiresAt: new Date(tokens.expiry_date ?? Date.now() + 3600_000),
      scopes: state.providerConfig.scopes as string[],
      status: 'connected',
      lastError: null,
    },
  }
}
