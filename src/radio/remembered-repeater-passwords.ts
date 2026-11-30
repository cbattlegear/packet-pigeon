import { contactPublicKey } from './contact-commands.ts'

const databaseName = 'packet-pigeon-repeater-passwords'
const storeName = 'passwords'
const encoder = new TextEncoder()
const decoder = new TextDecoder('utf-8', { fatal: true })

type SavedPassword = { key: CryptoKey; iv: Uint8Array<ArrayBuffer>; ciphertext: ArrayBuffer }
type PasswordRecord = { revision: string; saved?: SavedPassword }

function scope(radioKey: string, contactKey: string) {
  return `${contactPublicKey(radioKey)}:${contactPublicKey(contactKey)}`
}

export class RememberedRepeaterPasswords {
  private readonly factory?: IDBFactory

  constructor(factory?: IDBFactory) {
    this.factory = factory
  }

  private async access(id: string, update?: (current: PasswordRecord | undefined) => PasswordRecord) {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = (this.factory ?? globalThis.indexedDB).open(databaseName, 1)
      request.onupgradeneeded = () => request.result.createObjectStore(storeName)
      request.onerror = () => reject(request.error)
      request.onsuccess = () => resolve(request.result)
    })
    try {
      return await new Promise<PasswordRecord | undefined>((resolve, reject) => {
        const transaction = db.transaction(storeName, update ? 'readwrite' : 'readonly')
        const store = transaction.objectStore(storeName)
        const request = store.get(id)
        transaction.onabort = () => reject(transaction.error ?? new Error('Could not access saved passwords.'))
        transaction.oncomplete = () => resolve(request.result)
        if (update) {
          request.onsuccess = () => {
            try { store.put(update(request.result), id) }
            catch (error) { reject(error); transaction.abort() }
          }
        }
      })
    } finally { db.close() }
  }

  async has(radioKey: string, contactKey: string) {
    return !!(await this.access(scope(radioKey, contactKey)))?.saved
  }

  async revision(radioKey: string, contactKey: string) {
    return (await this.access(scope(radioKey, contactKey)))?.revision
  }

  async save(radioKey: string, contactKey: string, password: string, expected: string | undefined, signal: AbortSignal) {
    const id = scope(radioKey, contactKey)
    signal.throwIfAborted()
    const key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt'])
    const iv = crypto.getRandomValues(new Uint8Array(12))
    const plain = encoder.encode(password)
    try {
      const ciphertext = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: encoder.encode(id) }, key, plain)
      await this.access(id, (current) => {
        signal.throwIfAborted()
        if (current?.revision !== expected) throw new Error('The remembered password changed while logging in.')
        return { revision: crypto.randomUUID(), saved: { key, iv, ciphertext } }
      })
    } finally { plain.fill(0) }
  }

  async forget(radioKey: string, contactKey: string) {
    // Keep a revision so a login already in flight cannot restore the deleted password.
    await this.access(scope(radioKey, contactKey), () => ({ revision: crypto.randomUUID() }))
  }

  async read(radioKey: string, contactKey: string, signal: AbortSignal) {
    const id = scope(radioKey, contactKey)
    signal.throwIfAborted()
    const saved = (await this.access(id))?.saved
    if (!saved) throw new Error('No repeater password is remembered in this browser.')
    const plain = new Uint8Array(await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: saved.iv, additionalData: encoder.encode(id) }, saved.key, saved.ciphertext,
    ))
    try {
      signal.throwIfAborted()
      return decoder.decode(plain)
    } finally { plain.fill(0) }
  }
}
