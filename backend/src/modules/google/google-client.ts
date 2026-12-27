// Loading the top-level googleapis entry point initializes hundreds of unrelated
// clients. Keep the generated SDK entry points in one place for upgrades.
import { drive } from 'googleapis/build/src/apis/drive/index.js'
import { oauth2 } from 'googleapis/build/src/apis/oauth2/index.js'

export type { drive_v3 } from 'googleapis/build/src/apis/drive/index.js'
export const google = { drive, oauth2 }
