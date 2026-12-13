export type PendingUpload = {
  requestId: string
  userId: string
  fileName: string
  mimeType: string
  size: number
  folderId: string | null
  targetAccountId: string | null
  createdAt: number
  startRequested?: boolean
  sessionId?: string
  hashes: string[]
}

let database: Promise<IDBDatabase> | undefined

function openDatabase() {
  database ??= new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open('9drive-uploads', 1)
    request.onupgradeneeded = () => {
      const store = request.result.createObjectStore('pending', { keyPath: 'requestId' })
      store.createIndex('user', 'userId')
    }
    request.onsuccess = () => {
      request.result.onversionchange = () => { request.result.close(); database = undefined }
      resolve(request.result)
    }
    request.onerror = request.onblocked = () => reject(request.error ?? new Error('Upload storage unavailable.'))
  })
  return database
}

async function read<T>(get: (store: IDBObjectStore) => IDBRequest<T>) {
  const db = await openDatabase()
  return new Promise<T>((resolve, reject) => {
    const request = get(db.transaction('pending').objectStore('pending'))
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  })
}

async function write(change: (store: IDBObjectStore) => void) {
  try {
    const db = await openDatabase()
    await new Promise<void>((resolve, reject) => {
      const transaction = db.transaction('pending', 'readwrite')
      transaction.oncomplete = () => resolve()
      transaction.onabort = () => reject(transaction.error)
      change(transaction.objectStore('pending'))
    })
  } catch {
    // Storage can be blocked. The selected File stays usable for this tab.
  }
}

export async function getPendingUploads(userId: string): Promise<PendingUpload[]> {
  return read((store) => store.index('user').getAll(userId)).catch(() => [])
}

export async function getPendingUpload(id: string): Promise<PendingUpload | undefined> {
  return read((store) => store.get(id)).catch(() => undefined)
}

export function savePendingUpload(upload: PendingUpload) {
  return savePendingUploads([upload])
}

export function savePendingUploads(uploads: PendingUpload[]) {
  return write((store) => {
    for (const upload of uploads) store.put(upload)
  })
}

export function removePendingUpload(id: string) {
  return write((store) => store.delete(id))
}
