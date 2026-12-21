import type { ConnectedAccount } from '@prisma/client'

export const googleReconnectCode = 'GOOGLE_DRIVE_RECONNECT_REQUIRED'

export function needsGoogleReconnect(account: Pick<ConnectedAccount, 'provider' | 'lastError'>) {
  return account.provider === 'google_drive' && account.lastError === googleReconnectCode
}

export class GoogleReconnectError extends Error {
  readonly code = googleReconnectCode

  constructor() {
    super('Google Drive access expired or was revoked. Sign in to Google again from Settings to reconnect your Drive.')
  }
}
