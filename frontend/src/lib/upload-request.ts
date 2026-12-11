export function uploadRequest(url: string, options: {
  headers: Headers
  body: Blob
  signal?: AbortSignal | null
  timeoutMs?: number
  onProgress?: (loaded: number) => void
}) {
  return new Promise<XMLHttpRequest>((resolve, reject) => {
    const { signal } = options
    if (signal?.aborted) return reject(signal.reason)

    const xhr = new XMLHttpRequest()
    const abort = () => xhr.abort()
    xhr.open('PUT', url)
    xhr.timeout = options.timeoutMs ?? 0
    xhr.withCredentials = false
    options.headers.forEach((value, header) => xhr.setRequestHeader(header, value))
    xhr.upload.onprogress = (event) => options.onProgress?.(event.loaded)
    xhr.onload = () => resolve(xhr)
    xhr.onerror = () => reject(new Error('The upload connection was interrupted.'))
    xhr.ontimeout = () => reject(new Error('The upload connection timed out.'))
    xhr.onabort = () => reject(signal?.reason ?? new DOMException('Upload stopped.', 'AbortError'))
    xhr.onloadend = () => signal?.removeEventListener('abort', abort)
    signal?.addEventListener('abort', abort, { once: true })
    xhr.send(options.body)
  })
}
