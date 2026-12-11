import { contactPublicKey } from './contact-commands.ts'

const prefix = 'packet-pigeon:repeater-credential:v1:'
const iterations = 600_000
const encoder = new TextEncoder()
const decoder = new TextDecoder('utf-8', { fatal: true })

export function repeaterCredentialKey(radioKey: string, contactKey: string) {
  return `${prefix}${contactPublicKey(radioKey)}:${contactPublicKey(contactKey)}`
}

export function hasSavedRepeaterCredential(
  radioKey: string,
  contactKey: string,
  storage?: Pick<Storage, 'getItem'> | null,
) {
  try {
    const store = storage === undefined ? globalThis.localStorage : storage
    return store?.getItem(repeaterCredentialKey(radioKey, contactKey)) != null
  } catch {
    return false
  }
}

function fromHex(value: string) {
  return Uint8Array.from(value.match(/../g)!, (part) => Number.parseInt(part, 16))
}

function passphraseBytes(passphrase: string) {
  const length = [...passphrase].length
  const bytes = encoder.encode(passphrase)
  let valid = false
  try {
    valid = length >= 1 && length <= 1024 && decoder.decode(bytes) === passphrase
  } catch {
    valid = false
  }
  if (!valid) {
    bytes.fill(0)
    throw new Error('Enter the passphrase used to save this password.')
  }
  return bytes
}

type CredentialRecord = { version: 1; salt: string; iv: string; ciphertext: string }

function parseRecord(value: string): CredentialRecord {
  if (value.length > 256) throw new Error('The saved encrypted password is damaged or unsupported.')
  let parsed: unknown
  try { parsed = JSON.parse(value) } catch {
    throw new Error('The saved encrypted password is damaged or unsupported.')
  }
  if (!parsed || typeof parsed !== 'object') throw new Error('The saved encrypted password is damaged or unsupported.')
  const record = parsed as Record<string, unknown>
  if (record.version !== 1 || typeof record.salt !== 'string' || record.salt.length !== 32 || !/^[0-9a-f]{32}$/.test(record.salt) ||
    typeof record.iv !== 'string' || record.iv.length !== 24 || !/^[0-9a-f]{24}$/.test(record.iv) ||
    typeof record.ciphertext !== 'string' || record.ciphertext.length < 34 || record.ciphertext.length > 62 ||
    record.ciphertext.length % 2 !== 0 || !/^(?:[0-9a-f]{2}){17,31}$/.test(record.ciphertext)) {
    throw new Error('The saved encrypted password is damaged or unsupported.')
  }
  return { version: 1, salt: record.salt, iv: record.iv, ciphertext: record.ciphertext }
}

export class RepeaterCredentialVault {
  private readonly storage: Pick<Storage, 'getItem' | 'removeItem'>
  private readonly locks: Pick<LockManager, 'request'>
  private readonly cryptography: Pick<Crypto, 'subtle'> | undefined

  constructor(
    storage: Pick<Storage, 'getItem' | 'removeItem'>,
    locks: Pick<LockManager, 'request'>,
    cryptography?: Pick<Crypto, 'subtle'>,
  ) {
    this.storage = storage
    this.locks = locks
    this.cryptography = cryptography
  }

  snapshot(radioKey: string, contactKey: string) {
    return this.storage.getItem(repeaterCredentialKey(radioKey, contactKey))
  }

  has(radioKey: string, contactKey: string) {
    return this.snapshot(radioKey, contactKey) !== null
  }

  private async derive(passphrase: Uint8Array<ArrayBuffer>, salt: Uint8Array<ArrayBuffer>) {
    if (!this.cryptography?.subtle) {
      throw new Error('Encrypted password recovery requires Web Crypto and browser tab coordination.')
    }
    const material = await this.cryptography.subtle.importKey('raw', passphrase, 'PBKDF2', false, ['deriveKey'])
    return this.cryptography.subtle.deriveKey(
      { name: 'PBKDF2', salt, iterations, hash: 'SHA-256' }, material,
      { name: 'AES-GCM', length: 256 }, false, ['decrypt'],
    )
  }

  async unlock(radioKey: string, contactKey: string, passphrase: string, signal: AbortSignal) {
    if (!this.cryptography?.subtle) {
      throw new Error('Encrypted password recovery requires Web Crypto and browser tab coordination.')
    }
    const subtle = this.cryptography.subtle
    const key = repeaterCredentialKey(radioKey, contactKey)
    const pass = passphraseBytes(passphrase)
    try {
      return await this.locks.request(key, { signal }, async () => {
        signal.throwIfAborted()
        const value = this.storage.getItem(key)
        if (value === null) throw new Error('No encrypted password is saved for this radio and repeater.')
        const record = parseRecord(value)
        const cipherKey = await this.derive(pass, fromHex(record.salt))
        let plain: Uint8Array<ArrayBuffer>
        try {
          plain = new Uint8Array(await subtle.decrypt(
            { name: 'AES-GCM', iv: fromHex(record.iv), additionalData: encoder.encode(key) },
            cipherKey, fromHex(record.ciphertext),
          ))
        } catch (error) {
          if (error instanceof DOMException && error.name === 'OperationError') {
            throw new Error('The passphrase is incorrect or the saved password is damaged.')
          }
          throw error
        }
        try {
          signal.throwIfAborted()
          if (!plain.length || plain.length > 15 || plain.includes(0)) {
            throw new Error('The saved encrypted password is damaged or unsupported.')
          }
          let password: string
          try { password = decoder.decode(plain) } catch {
            throw new Error('The saved encrypted password is damaged or unsupported.')
          }
          return password
        } finally { plain.fill(0) }
      })
    } finally { pass.fill(0) }
  }

  async forget(radioKey: string, contactKey: string, expected: string, signal: AbortSignal) {
    const key = repeaterCredentialKey(radioKey, contactKey)
    await this.locks.request(key, { signal }, () => {
      signal.throwIfAborted()
      if (this.storage.getItem(key) !== expected) {
        throw new Error('The saved password changed in another tab. Review it before trying again.')
      }
      this.storage.removeItem(key)
    })
  }
}

export function browserRepeaterCredentialVault() {
  let storage: Storage | undefined
  try { storage = globalThis.localStorage } catch { storage = undefined }
  let locks: LockManager | undefined
  try { locks = globalThis.navigator?.locks } catch { locks = undefined }
  let cryptography: Crypto | undefined
  try { cryptography = globalThis.crypto } catch { cryptography = undefined }
  if (!storage || !locks) {
    throw new Error('Encrypted password recovery requires site storage and browser tab coordination.')
  }
  return new RepeaterCredentialVault(storage, locks, cryptography)
}
