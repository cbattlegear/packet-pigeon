import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  RepeaterCredentialVault,
  browserRepeaterCredentialVault,
  hasSavedRepeaterCredential,
  repeaterCredentialKey,
} from './repeater-credentials.ts'

const radioA = 'ab'.repeat(32)
const radioB = 'cd'.repeat(32)
const repeaterA = '11'.repeat(32)
const repeaterB = '22'.repeat(32)
const encoder = new TextEncoder()

class MemoryStorage {
  values = new Map()
  get length() { return this.values.size }
  clear() { this.values.clear() }
  getItem(key) { return this.values.has(key) ? this.values.get(key) : null }
  key(index) { return Array.from(this.values.keys())[index] ?? null }
  removeItem(key) { this.values.delete(key) }
  setItem(key, value) { this.values.set(key, String(value)) }
}

class MemoryLocks {
  tail = new Map()

  request(name, optionsOrCallback, maybeCallback) {
    const options = typeof optionsOrCallback === 'function' ? {} : optionsOrCallback
    const callback = typeof optionsOrCallback === 'function' ? optionsOrCallback : maybeCallback
    const previous = this.tail.get(name) ?? Promise.resolve()
    const run = previous.catch(() => {}).then(async () => {
      options.signal?.throwIfAborted()
      return await callback({ name, mode: 'exclusive' })
    })
    const settled = run.then(() => {}, () => {})
    this.tail.set(name, settled.finally(() => {
      if (this.tail.get(name) === settled) this.tail.delete(name)
    }))
    return run
  }
}

function hex(bytes) {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('')
}

async function seedLegacyRecord(storage, radioKey, contactKey, password, passphrase) {
  const key = repeaterCredentialKey(radioKey, contactKey)
  const salt = globalThis.crypto.getRandomValues(new Uint8Array(16))
  const iv = globalThis.crypto.getRandomValues(new Uint8Array(12))
  const material = await globalThis.crypto.subtle.importKey(
    'raw', encoder.encode(passphrase), 'PBKDF2', false, ['deriveKey'],
  )
  const cipherKey = await globalThis.crypto.subtle.deriveKey(
    { name: 'PBKDF2', salt, iterations: 600_000, hash: 'SHA-256' }, material,
    { name: 'AES-GCM', length: 256 }, false, ['encrypt'],
  )
  const ciphertext = new Uint8Array(await globalThis.crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: encoder.encode(key) }, cipherKey, encoder.encode(password),
  ))
  const raw = JSON.stringify({ version: 1, salt: hex(salt), iv: hex(iv), ciphertext: hex(ciphertext) })
  storage.setItem(key, raw)
  return raw
}

describe('legacy repeater credential vault', () => {
  it('checks existence safely without Web Crypto and unlocks scoped v1 records', async () => {
    const storage = new MemoryStorage()
    const vault = new RepeaterCredentialVault(storage, new MemoryLocks(), globalThis.crypto)
    const signal = new AbortController().signal

    assert.equal(hasSavedRepeaterCredential(radioA, repeaterA, storage), false)
    assert.equal(hasSavedRepeaterCredential(radioA, repeaterA, {
      getItem() { throw new Error('Site storage is blocked') },
    }), false)
    const originalLocalStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      get() { throw new DOMException('Site storage is blocked', 'SecurityError') },
    })
    try {
      assert.equal(hasSavedRepeaterCredential(radioA, repeaterA), false)
      assert.throws(() => browserRepeaterCredentialVault(), /requires site storage and browser tab coordination/)
    } finally {
      if (originalLocalStorage) Object.defineProperty(globalThis, 'localStorage', originalLocalStorage)
      else delete globalThis.localStorage
    }
    assert.equal('save' in vault, false)

    const raw = await seedLegacyRecord(storage, radioA, repeaterA, 'admin-secret', 'correct horse battery')
    assert.equal(hasSavedRepeaterCredential(radioA.toUpperCase(), repeaterA.toUpperCase(), storage), true)
    assert.equal(raw.includes('admin-secret'), false)
    assert.equal(vault.has(radioA, repeaterA), true)
    assert.equal(vault.has(radioB, repeaterA), false)
    assert.equal(vault.has(radioA, repeaterB), false)

    assert.equal(await vault.unlock(radioA.toUpperCase(), repeaterA.toUpperCase(), 'correct horse battery', signal), 'admin-secret')
    await assert.rejects(() => vault.unlock(radioA, repeaterA, 'wrong passphrase!', signal), /passphrase is incorrect/)
    await assert.rejects(() => vault.unlock(radioB, repeaterA, 'correct horse battery', signal), /No encrypted password/)

    storage.setItem(repeaterCredentialKey(radioB, repeaterA), raw)
    await assert.rejects(() => vault.unlock(radioB, repeaterA, 'correct horse battery', signal), /passphrase is incorrect|damaged/)
  })

  it('rejects malformed or tampered legacy records and coordinates deletion across tabs', async () => {
    const storage = new MemoryStorage()
    const locks = new MemoryLocks()
    const vault = new RepeaterCredentialVault(storage, locks, globalThis.crypto)
    const signal = new AbortController().signal
    const key = repeaterCredentialKey(radioA, repeaterA)

    const original = await seedLegacyRecord(storage, radioA, repeaterA, 'guest1', 'first valid passphrase')
    const replacement = await seedLegacyRecord(storage, radioA, repeaterA, 'guest2', 'second valid passphrase')
    await assert.rejects(() => vault.forget(radioA, repeaterA, original, signal), /changed in another tab/)
    assert.equal(storage.getItem(key), replacement)

    const parsed = JSON.parse(replacement)
    const flipped = (Number.parseInt(parsed.ciphertext.slice(0, 2), 16) ^ 0xff).toString(16).padStart(2, '0')
    storage.setItem(key, JSON.stringify({ ...parsed, ciphertext: flipped + parsed.ciphertext.slice(2) }))
    await assert.rejects(() => vault.unlock(radioA, repeaterA, 'second valid passphrase', signal), /passphrase is incorrect|damaged/)

    storage.setItem(key, '{"version":2}')
    await assert.rejects(() => vault.unlock(radioA, repeaterA, 'second valid passphrase', signal), /damaged or unsupported/)

    const withoutCrypto = new RepeaterCredentialVault(storage, locks, undefined)
    await assert.rejects(() => withoutCrypto.unlock(radioA, repeaterA, 'second valid passphrase', signal), /requires Web Crypto/)
    await withoutCrypto.forget(radioA, repeaterA, '{"version":2}', signal)
    assert.equal(vault.has(radioA, repeaterA), false)
  })
})
