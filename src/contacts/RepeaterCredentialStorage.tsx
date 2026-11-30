import { useEffect, useRef, useState } from 'react'
import type { FormEvent } from 'react'
import { browserRepeaterCredentialVault, repeaterCredentialKey } from '../radio/repeater-credentials.ts'

type Props = {
  radioKey: string
  contactKey: string
  disabled: boolean
  onUnlock: (passphrase: string) => void
}

function readStatus(radioKey: string, contactKey: string) {
  try { return { saved: browserRepeaterCredentialVault().has(radioKey, contactKey), error: '' } }
  catch (error) {
    return { saved: false, error: error instanceof Error ? error.message : 'Encrypted password storage is unavailable.' }
  }
}

export function RepeaterCredentialStorage({ radioKey, contactKey, disabled, onUnlock }: Props) {
  const [status, setStatus] = useState(() => readStatus(radioKey, contactKey))
  const [pending, setPending] = useState(false)
  const [notice, setNotice] = useState('')
  const password = useRef<HTMLInputElement>(null)
  const passphrase = useRef<HTMLInputElement>(null)
  const confirmation = useRef<HTMLInputElement>(null)
  const unlockPassphrase = useRef<HTMLInputElement>(null)
  const request = useRef<AbortController | null>(null)

  useEffect(() => {
    const key = repeaterCredentialKey(radioKey, contactKey)
    const changed = (event: StorageEvent) => {
      if (event.key === key || event.key === null) setStatus(readStatus(radioKey, contactKey))
    }
    window.addEventListener('storage', changed)
    return () => {
      window.removeEventListener('storage', changed)
      request.current?.abort(new Error('Stopped saving the encrypted password.'))
    }
  }, [radioKey, contactKey])

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (disabled || pending) return
    let vault: ReturnType<typeof browserRepeaterCredentialVault>
    let expected: string | null
    try {
      vault = browserRepeaterCredentialVault()
      expected = vault.snapshot(radioKey, contactKey)
    } catch (error) {
      setStatus((current) => ({ ...current, error: error instanceof Error ? error.message : 'Encrypted password storage is unavailable.' }))
      return
    }
    if (expected !== null && !window.confirm('Replace the encrypted password saved for this radio and repeater?')) return
    const value = password.current?.value ?? ''
    const phrase = passphrase.current?.value ?? ''
    const repeat = confirmation.current?.value ?? ''
    if (password.current) password.current.value = ''
    if (passphrase.current) passphrase.current.value = ''
    if (confirmation.current) confirmation.current.value = ''
    setNotice('')
    if (phrase !== repeat) {
      setStatus((current) => ({ ...current, error: 'The passphrases do not match. Enter them again.' }))
      return
    }
    const controller = new AbortController()
    request.current = controller
    setPending(true)
    try {
      await vault.save(radioKey, contactKey, value, phrase, expected, controller.signal)
      if (!controller.signal.aborted) {
        setStatus({ saved: true, error: '' })
        setNotice('Encrypted password saved. It has not been checked by the repeater.')
      }
    } catch (error) {
      if (!controller.signal.aborted) setStatus((current) => ({
        ...current, error: error instanceof Error ? error.message : 'Could not save the encrypted password.',
      }))
    } finally {
      if (request.current === controller) request.current = null
      setPending(false)
    }
  }

  async function forget() {
    if (disabled || pending) return
    let vault: ReturnType<typeof browserRepeaterCredentialVault>
    let expected: string | null
    try {
      vault = browserRepeaterCredentialVault()
      expected = vault.snapshot(radioKey, contactKey)
    } catch (error) {
      setStatus((current) => ({ ...current, error: error instanceof Error ? error.message : 'Encrypted password storage is unavailable.' }))
      return
    }
    if (expected === null) {
      setStatus({ saved: false, error: '' })
      setNotice('No encrypted password is saved for this radio and repeater.')
      return
    }
    if (!window.confirm('Delete the encrypted password for this radio and repeater? This does not revoke access.')) return
    const controller = new AbortController()
    request.current = controller
    setPending(true)
    setNotice('')
    try {
      await vault.forget(radioKey, contactKey, expected, controller.signal)
      if (!controller.signal.aborted) {
        setStatus({ saved: false, error: '' })
        setNotice('Encrypted password deleted from this browser.')
      }
    } catch (error) {
      if (!controller.signal.aborted) setStatus((current) => ({
        ...current, error: error instanceof Error ? error.message : 'Could not delete the encrypted password.',
      }))
    } finally {
      if (request.current === controller) request.current = null
      setPending(false)
    }
  }

  function unlock(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (disabled || pending) return
    const phrase = unlockPassphrase.current?.value ?? ''
    if (unlockPassphrase.current) unlockPassphrase.current.value = ''
    onUnlock(phrase)
  }

  const saveForm = <form className="repeater-credential-form" onSubmit={(event) => void save(event)}>
      <label>Password to encrypt
        <input ref={password} type="password" autoComplete="off" required disabled={disabled || pending} />
      </label>
      <label>New encryption passphrase (12 or more characters)
        <input ref={passphrase} type="password" autoComplete="off" required disabled={disabled || pending} />
      </label>
      <label>Confirm encryption passphrase
        <input ref={confirmation} type="password" autoComplete="off" required disabled={disabled || pending} />
      </label>
      <button type="submit" disabled={disabled || pending}>Save encrypted password</button>
    </form>

  return <details className="repeater-credentials">
    <summary>Encrypted password in this browser{status.saved && <span>Saved</span>}</summary>
    {status.saved ? <>
      <form className="repeater-credential-form" onSubmit={unlock}>
        <label>Encryption passphrase
          <input ref={unlockPassphrase} type="password" autoComplete="off" required disabled={disabled || pending} />
        </label>
        <button type="submit" className="repeater-primary" disabled={disabled || pending}>Unlock and log in</button>
      </form>
      <details className="repeater-help">
        <summary>Replace or delete saved password</summary>
        {saveForm}
        <button type="button" disabled={disabled || pending} onClick={() => void forget()}>Delete encrypted password</button>
      </details>
    </> : saveForm}
    {pending && <p role="status">Updating encrypted password…</p>}
    {notice && <p role="status">{notice}</p>}
    {status.error && <p role="alert">{status.error}</p>}
    <details className="repeater-help">
      <summary>About encrypted passwords</summary>
      <p>Use a long, unique passphrase. It can’t be recovered. Scripts and extensions with page access can read secrets while you use them.</p>
    </details>
  </details>
}
