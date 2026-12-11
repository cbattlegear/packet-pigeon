import { useEffect, useRef, useState } from 'react'
import type { FormEvent } from 'react'
import { browserRepeaterCredentialVault, hasSavedRepeaterCredential, repeaterCredentialKey } from '../radio/repeater-credentials.ts'

type Props = {
  radioKey: string
  contactKey: string
  unlockDisabled: boolean
  deleteDisabled?: boolean
  onUnlock: (passphrase: string) => void
}

export function RepeaterCredentialStorage({ radioKey, contactKey, unlockDisabled, deleteDisabled = false, onUnlock }: Props) {
  const [saved, setSaved] = useState(() => hasSavedRepeaterCredential(radioKey, contactKey))
  const [pending, setPending] = useState(false)
  const [notice, setNotice] = useState('')
  const [error, setError] = useState('')
  const unlockPassphrase = useRef<HTMLInputElement>(null)
  const active = useRef<AbortController | null>(null)

  useEffect(() => () => active.current?.abort(), [])

  useEffect(() => {
    let key: string
    try { key = repeaterCredentialKey(radioKey, contactKey) } catch { return }
    function changed(event: StorageEvent) {
      let local: Storage | null = null
      try { local = window.localStorage } catch { return }
      if (!local || event.storageArea !== local) return
      if (event.key !== null && event.key !== key) return
      setSaved(hasSavedRepeaterCredential(radioKey, contactKey))
      setNotice('')
      setError('')
    }
    window.addEventListener('storage', changed)
    return () => window.removeEventListener('storage', changed)
  }, [radioKey, contactKey])

  if (!saved && !notice && !error) return null

  function unlock(event: FormEvent) {
    event.preventDefault()
    const phrase = unlockPassphrase.current?.value ?? ''
    if (unlockPassphrase.current) unlockPassphrase.current.value = ''
    setNotice('')
    setError('')
    onUnlock(phrase)
  }

  async function forget() {
    if (!window.confirm('Delete the encrypted password for this radio and repeater? This does not revoke access.')) return
    const controller = new AbortController()
    active.current?.abort()
    active.current = controller
    setPending(true)
    setNotice('')
    setError('')
    try {
      const vault = browserRepeaterCredentialVault()
      const expected = vault.snapshot(radioKey, contactKey)
      if (expected === null) {
        setSaved(false)
        setNotice('No encrypted password was saved.')
        return
      }
      await vault.forget(radioKey, contactKey, expected, controller.signal)
      setSaved(false)
      setNotice('Encrypted password deleted from this browser.')
    } catch (reason) {
      if (!controller.signal.aborted) {
        setSaved(hasSavedRepeaterCredential(radioKey, contactKey))
        setError(reason instanceof Error ? reason.message : 'Could not delete the encrypted password.')
      }
    } finally {
      if (active.current === controller) active.current = null
      setPending(false)
    }
  }

  return (
    <>
      {saved && <details className="repeater-credentials">
        <summary>Encrypted password in this browser<span>Saved</span></summary>
        {notice && <p role="status">{notice}</p>}
        {error && <p role="alert">{error}</p>}
        <form className="repeater-credential-form" onSubmit={unlock}>
          <label>Encryption passphrase
            <input ref={unlockPassphrase} type="password" autoComplete="off" required disabled={unlockDisabled || pending} />
          </label>
          <button type="submit" className="repeater-primary" disabled={unlockDisabled || pending}>Unlock and log in</button>
        </form>
        <button type="button" disabled={deleteDisabled || pending} onClick={() => void forget()}>Delete encrypted password</button>
      </details>}
      {!saved && notice && <p role="status">{notice}</p>}
      {!saved && error && <p role="alert">{error}</p>}
    </>
  )
}
