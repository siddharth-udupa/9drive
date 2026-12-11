import { apiFetch } from '@/lib/api'

type Flow = 'login' | 'connect'

function hex(bytes: Uint8Array) {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('')
}

export async function openGoogleOAuth(flow: Flow, target: Window = window) {
  if (!crypto.subtle) throw new Error('Google sign-in requires HTTPS or localhost.')
  const verifier = hex(crypto.getRandomValues(new Uint8Array(32)))
  const challenge = hex(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier))))
  const path = flow === 'login' ? '/auth/google/url' : '/connected-accounts/google/connect-url'
  const data = await apiFetch<{ url: string; state: string }>(`${path}?challenge=${challenge}`, { skipAuth: flow === 'login' })
  target.sessionStorage.setItem(`9drive:google:${data.state}`, `${flow}:${verifier}`)
  target.location.href = data.url
}

export function readGoogleOAuth(state: string | null) {
  if (!state) return null
  const key = `9drive:google:${state}`
  const saved = sessionStorage.getItem(key)
  sessionStorage.removeItem(key)
  if (!saved) return null
  const [flow, verifier] = saved.split(':')
  if ((flow !== 'login' && flow !== 'connect') || !verifier) return null
  return { flow, verifier }
}
