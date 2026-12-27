import { setTimeout as delay } from 'node:timers/promises'
import { transientDatabaseCode } from '../../utils/database-errors.js'

export const transactionOptions = { maxWait: 5_000, timeout: 15_000 }

// Only for operations guarded by a request ID, completion status or lease ID.
// A lost acknowledgement can mean the previous attempt already committed.
export async function retryUploadWrite<T>(stage: string, write: () => Promise<T>): Promise<T> {
  try {
    return await write()
  } catch (error) {
    const code = transientDatabaseCode(error)
    if (!code) throw error
    console.warn('[upload] Retrying database operation', { stage, code })
    await delay(100 + Math.random() * 200)
    return write()
  }
}
