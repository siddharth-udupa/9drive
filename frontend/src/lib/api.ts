import { clearAuthSession, getAccessToken, getRefreshToken, setAccessToken } from '@/lib/auth'
import { uploadRequest } from '@/lib/upload-request'

const isProd = import.meta.env.PROD
const rawApiUrl = import.meta.env.VITE_API_URL
export const API_URL = (rawApiUrl && rawApiUrl !== 'http://localhost:4000')
  ? rawApiUrl
  : (isProd ? '/api' : 'http://localhost:4000')


type ApiOptions = RequestInit & {
  skipAuth?: boolean
  retry?: boolean
  onUploadProgress?: (loaded: number) => void
  uploadTimeoutMs?: number
}

export class ApiError extends Error {
  readonly status: number
  readonly code: string | undefined

  constructor(status: number, message: string, code?: string) {
    super(message)
    this.status = status
    this.code = code
  }
}

async function refreshAccessToken(refreshToken: string) {
  const response = await fetch(`${API_URL}/auth/refresh`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ refreshToken }),
  })
  if (response.status === 401) return false
  if (!response.ok) throw await responseError(response)
  const data = await response.json() as { accessToken: string }
  if (getRefreshToken() !== refreshToken) return false
  setAccessToken(data.accessToken)
  return true
}

let pendingRefresh: { token: string; result: Promise<boolean> } | undefined

function refreshOnce(token: string) {
  if (pendingRefresh?.token !== token) {
    const result = refreshAccessToken(token).finally(() => {
      if (pendingRefresh?.result === result) pendingRefresh = undefined
    })
    pendingRefresh = { token, result }
  }
  return pendingRefresh.result
}

async function responseError(response: Response) {
  const error = await response.json().catch(() => null)
  return new ApiError(response.status, error?.message ?? (response.statusText || 'Request failed'), error?.code)
}

export async function apiResponse(path: string, options: ApiOptions = {}): Promise<Response> {
  const { onUploadProgress, uploadTimeoutMs, skipAuth, retry, ...init } = options
  init.signal?.throwIfAborted()
  const headers = new Headers(init.headers)
  const token = getAccessToken()
  const refreshToken = getRefreshToken()
  if (!skipAuth && token) headers.set('Authorization', `Bearer ${token}`)
  if (init.body && !(init.body instanceof FormData) && !headers.has('Content-Type')) headers.set('Content-Type', 'application/json')

  const url = `${API_URL}${path}`
  let response
  if (onUploadProgress && init.method === 'PUT' && init.body instanceof Blob) {
    const xhr = await uploadRequest(url, { headers, body: init.body, signal: init.signal, timeoutMs: uploadTimeoutMs, onProgress: onUploadProgress })
    response = new Response(xhr.responseText || null, { status: xhr.status, statusText: xhr.statusText })
  } else {
    response = await fetch(url, { ...init, headers })
  }
  if (response.ok) return response

  const error = await responseError(response)
  const authFailure = response.status === 401 && ['AUTH_REQUIRED', 'AUTH_INVALID_TOKEN', 'AUTH_SESSION_EXPIRED'].includes(error.code ?? '')
  if (authFailure && !skipAuth && !init.signal?.aborted && getRefreshToken() === refreshToken) {
    if (retry !== false && refreshToken && error.code !== 'AUTH_SESSION_EXPIRED'
      && ((getAccessToken() && token !== getAccessToken()) || await refreshOnce(refreshToken))) {
      return apiResponse(path, { ...options, retry: false })
    }
    if (!init.signal?.aborted && getRefreshToken() === refreshToken && getAccessToken() === token) clearAuthSession()
  }
  if (!skipAuth && error.code === 'GOOGLE_DRIVE_RECONNECT_REQUIRED') {
    window.dispatchEvent(new Event('9drive:storage-changed'))
  }
  throw error
}

export async function apiFetch<T>(path: string, options: ApiOptions = {}): Promise<T> {
  const response = await apiResponse(path, options)
  return response.json() as Promise<T>
}

export function formatBytes(input: string | number | bigint | null | undefined) {
  if (input === null || input === undefined) return '--'
  const bytes = Number(input)
  if (!Number.isFinite(bytes)) return '--'
  if (bytes === 0) return '0 B'
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  const index = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1)
  return `${(bytes / 1024 ** index).toFixed(index === 0 ? 0 : 2)} ${units[index]}`
}

const dateTimeFormatter = new Intl.DateTimeFormat('en', { dateStyle: 'medium', timeStyle: 'short' })

export function formatDate(value: string) {
  return dateTimeFormatter.format(new Date(value))
}
