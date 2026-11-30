import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { FormEvent } from 'react'
import type { CompanionSession } from '../radio/companion-session.ts'
import { repeaterNeighborOrders } from '../radio/repeater-management.ts'
import type { RepeaterLogin, RepeaterNeighborOrder, RepeaterStatus } from '../radio/repeater-management.ts'
import { decodeContactPath, pathUnknown } from '../radio/contact-path.ts'
import type { ContactEntry } from './model.ts'
import { contactPosition } from './model.ts'
import { RepeaterCli } from './RepeaterCli.tsx'
import { RepeaterCredentialStorage } from './RepeaterCredentialStorage.tsx'
import { browserRepeaterCredentialVault } from '../radio/repeater-credentials.ts'
import type { RepeaterMessageSync } from './RepeaterCli.tsx'
import { mapPosition } from '../map/nodes.ts'
import { resolvePath } from '../paths/model.ts'
import type { MapPath, PathNode } from '../paths/model.ts'

type Props = {
  session: Pick<CompanionSession, 'manageRepeater' | 'readRepeaterAccessList' | 'readRepeaterNeighbors' | 'sendRepeaterCommand' |
    'hasRememberedRepeaterPassword' | 'forgetRepeaterPassword' | 'resumeRepeater' | 'clearRepeaterAccess'>
  messageSync: RepeaterMessageSync
  contact: ContactEntry
  radioKey: string
  ready: boolean
  busy: boolean
  contacts: readonly ContactEntry[]
  active: boolean
  onMap?: (path: MapPath) => void
}

const neighborOrderLabels: Record<RepeaterNeighborOrder, string> = {
  newest: 'Newest heard first',
  oldest: 'Oldest heard first',
  strongest: 'Highest reported SNR first',
  weakest: 'Lowest reported SNR first',
}

const views = ['Overview', 'Neighbors', 'Access', 'Admin tools'] as const
type View = (typeof views)[number]

export function RepeaterManagement({ session, messageSync, contact, radioKey, ready, busy, contacts, active, onMap }: Props) {
  const [open, setOpen] = useState(false)
  const [editingLogin, setEditingLogin] = useState(false)
  const [view, setView] = useState<View>('Overview')
  const [login, setLogin] = useState<RepeaterLogin | null>(null)
  const [status, setStatus] = useState<RepeaterStatus | null>(null)
  const [statsResetSent, setStatsResetSent] = useState(false)
  const [batteryCalibrationSent, setBatteryCalibrationSent] = useState(false)
  const [clients, setClients] = useState<{
    entries: Awaited<ReturnType<CompanionSession['readRepeaterAccessList']>>
    receivedAt: number
  } | null>(null)
  const [neighborOrder, setNeighborOrder] = useState<RepeaterNeighborOrder>('newest')
  const [neighbors, setNeighbors] = useState<{
    page: Awaited<ReturnType<CompanionSession['readRepeaterNeighbors']>>
    offset: number
    order: RepeaterNeighborOrder
    previousOffsets: number[]
    receivedAt: number
  } | null>(null)
  const [pending, setPending] = useState(false)
  const [cliPending, setCliPending] = useState(false)
  const [error, setError] = useState('')
  const [rebootNotice, setRebootNotice] = useState('')
  const [rememberPassword, setRememberPassword] = useState(false)
  const [remembered, setRemembered] = useState(false)
  const [rememberLookupFailed, setRememberLookupFailed] = useState(false)
  const [forgetting, setForgetting] = useState(false)
  const password = useRef<HTMLInputElement>(null)
  const dialog = useRef<HTMLDialogElement>(null)
  const heading = useRef<HTMLHeadingElement>(null)
  const body = useRef<HTMLDivElement>(null)
  const titleId = useId()
  const request = useRef<AbortController | null>(null)
  const details = contact.details!
  const path = decodeContactPath(details.pathLength, details.pathHex)
  const route = path ? (path.hops.length ? `${path.hops.length} saved hops` : 'Direct, zero hops')
    : details.pathLength === pathUnknown ? 'Flood (no saved route)' : 'Invalid saved route'
  const noRoute = !path && details.pathLength !== pathUnknown
  const blocked = !ready || busy || pending || cliPending || noRoute
  const showLogin = !login || editingLogin
  const admin = login?.role === 'admin'
  const neighborNodes: PathNode[] = useMemo(() => contacts.map((entry) => ({
    publicKey: entry.publicKey, name: entry.displayName, position: contactPosition(entry.details),
  })), [contacts])
  const resolvedNeighbors = (neighbors?.page.entries ?? []).map((entry) => ({
    ...entry,
    matches: resolvePath([entry.publicKey], neighborNodes)[0].matches
      .filter((node) => node.publicKey.toLowerCase() === entry.publicKey),
  }))
  const mappableNeighbors = resolvedNeighbors.filter(({ matches }) => matches.length === 1 && mapPosition(matches[0].position))

  useEffect(() => () => request.current?.abort(new Error('Stopped waiting for the repeater.')), [])

  const refreshRemembered = useCallback(async (signal?: AbortSignal) => {
    try {
      const saved = await session.hasRememberedRepeaterPassword(radioKey, contact.publicKey)
      if (!signal?.aborted) {
        setRemembered(saved)
        setRememberLookupFailed(false)
      }
      return true
    } catch {
      if (!signal?.aborted) setRememberLookupFailed(true)
      return false
    }
  }, [session, radioKey, contact.publicKey])

  useEffect(() => {
    if (!open || !showLogin) return
    const check = new AbortController()
    void refreshRemembered(check.signal)
    return () => check.abort()
  }, [open, showLogin, refreshRemembered])

  useLayoutEffect(() => {
    const panel = dialog.current
    if (!panel) return
    if (!open || !active) {
      if (panel.open) panel.close()
      return
    }
    if (!panel.open) panel.showModal()
    const focusTarget = showLogin && !password.current?.disabled ? password.current : heading.current
    focusTarget?.focus()
    if (body.current) body.current.scrollTop = 0
  }, [open, active, showLogin])

  function closePanel() {
    setOpen(false)
    setEditingLogin(false)
    setRememberPassword(false)
  }

  function selectView(next: View) {
    setView(next)
    if (body.current) body.current.scrollTop = 0
  }

  function showMap(path: MapPath) {
    dialog.current?.close()
    onMap?.(path)
  }

  async function run(operation: 'login' | 'resume' | 'vault' | 'status', secret = '', remember = false) {
    if (blocked) return
    const controller = new AbortController()
    request.current = controller
    setPending(true)
    setError('')
    if (operation !== 'status') {
      setLogin(null)
      setStatus(null)
      setClients(null)
      setNeighbors(null)
      setStatsResetSent(false)
      setBatteryCalibrationSent(false)
      setRebootNotice('')
      setView('Overview')
    }
    try {
      const currentRoute = { pathLength: details.pathLength, pathHex: details.pathHex }
      const result = operation === 'resume'
        ? await session.resumeRepeater(radioKey, contact.publicKey, currentRoute, controller.signal)
        : operation === 'vault'
          ? await session.manageRepeater(radioKey, contact.publicKey, currentRoute, 'login',
            await browserRepeaterCredentialVault().unlock(radioKey, contact.publicKey, secret, controller.signal), controller.signal)
          : await session.manageRepeater(radioKey, contact.publicKey, currentRoute, operation, secret, controller.signal, remember)
      if (operation !== 'status' && 'role' in result) {
        if ('rememberError' in result && result.rememberError) setError(result.rememberError)
        setEditingLogin(false)
        setRememberPassword(false)
        setLogin(result)
      }
      if (operation === 'status' && 'batteryMv' in result) setStatus(result)
    } catch (reason) {
      if (operation !== 'resume' || controller.signal.aborted || await refreshRemembered(controller.signal)) {
        setError(reason instanceof Error ? reason.message : 'The repeater request failed.')
      }
    } finally {
      if (request.current === controller) request.current = null
      setPending(false)
    }
  }

  async function forgetPassword() {
    setForgetting(true)
    setError('')
    try {
      await session.forgetRepeaterPassword(radioKey, contact.publicKey)
      setRemembered(false)
      setRememberLookupFailed(false)
    } catch {
      setError('This browser could not remove the remembered password.')
    } finally {
      setForgetting(false)
    }
  }

  async function readAccessList() {
    if (blocked) return
    const controller = new AbortController()
    request.current = controller
    setPending(true)
    setError('')
    setClients(null)
    try {
      const entries = await session.readRepeaterAccessList(radioKey, contact.publicKey,
        { pathLength: details.pathLength, pathHex: details.pathHex }, controller.signal)
      setClients({ entries, receivedAt: Date.now() })
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'The repeater access-list request failed.')
    } finally {
      if (request.current === controller) request.current = null
      setPending(false)
    }
  }

  async function readNeighbors(offset: number, order: RepeaterNeighborOrder, previousOffsets: number[] = []) {
    if (blocked) return
    const controller = new AbortController()
    request.current = controller
    setPending(true)
    setError('')
    setNeighbors(null)
    try {
      const page = await session.readRepeaterNeighbors(radioKey, contact.publicKey,
        { pathLength: details.pathLength, pathHex: details.pathHex }, offset, order, controller.signal)
      setNeighbors({ page, offset, order, previousOffsets, receivedAt: Date.now() })
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'The repeater neighbor request failed.')
    } finally {
      if (request.current === controller) request.current = null
      setPending(false)
    }
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (blocked) return
    const value = password.current?.value ?? ''
    if (password.current) password.current.value = ''
    if (rememberPassword && !value) {
      setError('Enter a nonempty password to remember it, or uncheck the remember option.')
      return
    }
    void run('login', value, rememberPassword)
  }

  function endAccess() {
    try {
      session.clearRepeaterAccess(radioKey, contact.publicKey)
      setLogin(null)
      setStatus(null)
      setClients(null)
      setNeighbors(null)
      setStatsResetSent(false)
      setBatteryCalibrationSent(false)
      setError('')
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Could not end local repeater access.')
    }
  }

  return <>
    <button type="button" className="repeater-primary" aria-haspopup="dialog" onClick={() => setOpen(true)}>
      Manage repeater
    </button>
    <dialog ref={dialog} className="repeater-dialog" data-mode={showLogin ? 'login' : 'management'}
      aria-labelledby={titleId} onClose={closePanel}>
      <header className="repeater-panel-heading">
        <div>
          <h2 id={titleId} ref={heading} tabIndex={-1}>{showLogin ? `Log in to ${contact.displayName}` : contact.displayName}</h2>
          <p className="repeater-panel-meta">{route}
            {!showLogin && login && <span role="status"> · Login reported {login.role === 'guest-or-legacy' ? 'guest or legacy' : login.role} access</span>}
          </p>
        </div>
        <button type="button" className="repeater-close" onClick={() => dialog.current?.close()}>Close</button>
      </header>
      {!showLogin && <nav className="repeater-view-nav" aria-label="Repeater management">
        {views.slice(0, admin ? views.length : 2).map((item) =>
          <button key={item} type="button" aria-pressed={view === item} onClick={() => selectView(item)}>{item}</button>)}
      </nav>}
      {(pending || error || rebootNotice || (!showLogin && (statsResetSent || batteryCalibrationSent))) && <div className="repeater-feedback">
        {pending && <div className="repeater-wait">
          <p role="status">Waiting for the repeater…</p>
          <button type="button" onClick={() => request.current?.abort(new Error('Stopped waiting. A sent request cannot be recalled.'))}>Stop waiting</button>
        </div>}
        {error && <p role="alert">{error}</p>}
        {rebootNotice && <p role="status">{rebootNotice}</p>}
        {!showLogin && statsResetSent && <p role="status">A statistics reset was sent or may have been sent. Earlier status was cleared;
          the reset may still arrive after a new status request.</p>}
        {!showLogin && batteryCalibrationSent && <p role="status">A battery calibration change was sent or may have been sent. Earlier status was cleared;
          the change may still arrive after a new status request.</p>}
      </div>}
      <div className="repeater-panel-body" ref={body}>
        {open && showLogin && <div className="repeater-signin">
          {!ready && <p role="status">Connect your radio to log in.</p>}
          {noRoute && <p role="status">Fix the saved route before logging in.</p>}
          <form className="repeater-login-form" onSubmit={submit}>
            <label>Repeater password
              <input ref={password} type="password" autoComplete="off" disabled={blocked} />
            </label>
            <label className="contact-checkbox repeater-remember">
              <input type="checkbox" checked={rememberPassword} disabled={blocked}
                onChange={(event) => setRememberPassword(event.currentTarget.checked)} />
              Remember password
            </label>
            <button type="submit" className="repeater-primary" disabled={blocked}>{pending ? 'Logging in…' : 'Log in'}</button>
          </form>
          {rememberLookupFailed && <div>
            <p role="alert">Can’t check for a remembered password. Allow site storage and try again, or enter the repeater password.</p>
            <button type="button" onClick={() => void refreshRemembered()}>Check saved password again</button>
          </div>}
          {remembered && <div className="repeater-remembered">
            <button type="button" disabled={blocked || forgetting}
              onClick={() => { if (password.current) password.current.value = ''; void run('resume') }}>Log in with remembered password</button>
            <button type="button" disabled={forgetting} onClick={() => void forgetPassword()}>Forget remembered password</button>
          </div>}
          <RepeaterCredentialStorage radioKey={radioKey} contactKey={contact.publicKey} disabled={blocked}
            onUnlock={(phrase) => { if (password.current) password.current.value = ''; void run('vault', phrase) }} />
          <details className="repeater-help">
            <summary>Sign-in help</summary>
            <p>Leave the password blank to try existing access or passwordless guest access. A remembered password is saved in this browser.</p>
          </details>
          {login && <button type="button" onClick={() => setEditingLogin(false)}>Back to management</button>}
        </div>}
        {login && <div hidden={showLogin}>
          <section className="repeater-view" aria-labelledby={`${titleId}-status`} hidden={view !== 'Overview'}>
            <div className="repeater-section-heading">
              <h3 id={`${titleId}-status`}>Status</h3>
              <button type="button" className="repeater-primary" disabled={blocked} onClick={() => void run('status')}>Request status</button>
            </div>
            {!status && <p className="repeater-empty">No status snapshot.</p>}
            {status && <>
              <dl className="repeater-status-grid">
                <div><dt>Battery</dt><dd>{status.batteryMv} mV</dd></div>
                <div><dt>Uptime</dt><dd>{status.uptime} seconds</dd></div>
                <div><dt>Outbound queue</dt><dd>{status.queue}</dd></div>
                <div><dt>Noise floor / last RSSI / last SNR</dt><dd>{status.noiseFloor} / {status.rssi} dBm / {status.snr} dB</dd></div>
                <div><dt>Packets received / sent</dt><dd>{status.received} / {status.sent}</dd></div>
                <div><dt>Transmit airtime</dt><dd>{status.txAir} seconds</dd></div>
              </dl>
              <details>
                <summary>Detailed packet statistics</summary>
                <p>Reported counters may reset or wrap. Field meanings vary by firmware.</p>
                <dl>
                  <dt>Flood packets received / sent</dt><dd>{status.floodReceived} / {status.floodSent}</dd>
                  <dt>Direct packets received / sent</dt><dd>{status.directReceived} / {status.directSent}</dd>
                  <dt>Duplicate direct / flood packets</dt><dd>{status.directDuplicates} / {status.floodDuplicates}</dd>
                  <dt>Error/event field</dt><dd>0x{status.errorEvents.toString(16).padStart(4, '0')}</dd>
                  <dt>Receive airtime</dt><dd>{status.rxAir === null ? 'Not included or incomplete' : `${status.rxAir} seconds`}</dd>
                  <dt>Receive errors</dt><dd>{status.receiveErrors === null ? 'Not included or incomplete' : status.receiveErrors}</dd>
                </dl>
                <p>In repeater v1.14.1 the error/event field is a bitmask; older firmware may report a different value.
                  Receive errors depend on the radio driver. Zero does not prove that no errors occurred.</p>
              </details>
            </>}
          </section>
          <section className="repeater-view" aria-labelledby={`${titleId}-neighbors`} hidden={view !== 'Neighbors'}>
            <h3 id={`${titleId}-neighbors`}>Neighbors</h3>
            <div className="contact-actions">
              <label>Neighbor order
                <select value={neighborOrder} disabled={blocked}
                  onChange={(event) => {
                    const order = repeaterNeighborOrders.find((value) => value === event.currentTarget.value)
                    if (!order) { setError('Choose a valid neighbor order.'); return }
                    setNeighborOrder(order)
                    setNeighbors(null)
                  }}>
                  {repeaterNeighborOrders.map((order) => <option key={order} value={order}>{neighborOrderLabels[order]}</option>)}
                </select>
              </label>
              <button type="button" disabled={blocked}
                onClick={() => void readNeighbors(0, neighborOrder)}>Request first neighbor page</button>
              {neighbors && neighbors.previousOffsets.length > 0 && <button type="button"
                disabled={blocked}
                onClick={() => void readNeighbors(neighbors.previousOffsets.at(-1)!, neighbors.order, neighbors.previousOffsets.slice(0, -1))}>
                Request previous page</button>}
              {neighbors && neighbors.page.entries.length > 0 &&
                neighbors.offset + neighbors.page.entries.length < neighbors.page.total &&
                <button type="button" disabled={blocked}
                  onClick={() => void readNeighbors(neighbors.offset + neighbors.page.entries.length, neighbors.order,
                    [...neighbors.previousOffsets, neighbors.offset])}>Request next page</button>}
            </div>
            {neighbors && <div>
              <p>Reply received <time dateTime={new Date(neighbors.receivedAt).toISOString()}>
                {new Date(neighbors.receivedAt).toLocaleString()}
              </time>. Requested order: {neighborOrderLabels[neighbors.order]}. Reported total: {neighbors.page.total}; page offset: {neighbors.offset}.
                Ages are seconds since heard when the repeater generated the reply; the reply may have been delayed.</p>
              {neighbors.page.entries.length ? <ul className="repeater-neighbor-keys" aria-label="Reported nearby repeater keys">
                {resolvedNeighbors.map((entry, index) => <li key={`${entry.publicKey}:${index}`}>
                  <code>{entry.publicKey}</code> · {entry.secondsAgo}s · {entry.snrDb} dB
                  {entry.matches.length === 1 ? ` · Saved contact: ${entry.matches[0].name}` : ' · Not in saved contacts'}
                  {entry.matches.length === 1 && !mapPosition(entry.matches[0].position) ? ' · Position unavailable' : ''}
                </li>)}
              </ul> : <p>No entries were returned on this page.</p>}
              {onMap && neighbors.page.entries.length > 0 && <button type="button" disabled={!mappableNeighbors.length} onClick={() => showMap({
                title: `Reported neighbors of ${contact.displayName} (page offset ${neighbors.offset})`,
                description: `Reply received ${new Date(neighbors.receivedAt).toLocaleString()} (browser time). Ages are at reply and may be delayed. ` +
                  `Requested order: ${neighborOrderLabels[neighbors.order]}. ` +
                  'Request tags can repeat after a radio restart. Discovery responses are unauthenticated; a full-key match does not prove identity. ' +
                  'Positions are saved contact positions and may be stale. ' +
                  'Pages can change; points do not imply a route.',
                connect: false,
                points: mappableNeighbors.map(({ publicKey, secondsAgo, snrDb, matches }) => ({
                  label: `${matches[0].name} (${publicKey}) · reported age ${secondsAgo}s at reply · SNR ${snrDb} dB`,
                  position: matches[0].position,
                })),
              })}>Show this page on map</button>}
              {neighbors.page.entries.length > 0 && !mappableNeighbors.length &&
                <p>No entries on this page have mappable saved contact positions.</p>}
            </div>}
            <details className="repeater-help">
              <summary>About neighbor reports</summary>
              <p>Discovery responses are unauthenticated, so even a full key does not prove identity. Pages can change between requests.
                SNR is from the last qualifying packet. Mapped positions come from saved contacts.</p>
            </details>
          </section>
          {admin && <section className="repeater-view" aria-labelledby={`${titleId}-access`} hidden={view !== 'Access'}>
            <div className="repeater-section-heading">
              <h3 id={`${titleId}-access`}>Access list</h3>
              <button type="button" className="repeater-primary" disabled={blocked} onClick={() => void readAccessList()}>Request access list</button>
            </div>
            {!clients && <p className="repeater-empty">No access list requested yet.</p>}
            {clients && <div>
              <p>Reply received <time dateTime={new Date(clients.receivedAt).toISOString()}>
                {new Date(clients.receivedAt).toLocaleString()}
              </time>. It may have been delayed, and this snapshot can become stale.</p>
              {clients.entries.length ? <ul aria-label="Reported access entries">{clients.entries.map((client, index) =>
                <li key={`${client.prefix}:${index}`}><code>{client.prefix}</code> · {client.role}
                  {' · '}permissions 0x{client.permissions.toString(16).padStart(2, '0')}</li>)}</ul>
                : <p>No entries were returned; this does not prove the list is complete.</p>}
            </div>}
            <details className="repeater-help">
              <summary>About access reports</summary>
              <p>Short key prefixes can collide. Guest entries can be omitted and the list can be truncated. Some companion firmware does not surface an empty reply.
                Request tags can repeat after a radio restart.</p>
            </details>
          </section>}
          {admin && <section className="repeater-view" aria-label="Admin tools" hidden={view !== 'Admin tools'}>
            <RepeaterCli session={session} messageSync={messageSync} radioKey={radioKey} contactKey={contact.publicKey} name={contact.displayName}
              route={{ pathLength: details.pathLength, pathHex: details.pathHex }}
              ready={ready} busy={busy || pending} neighborNodes={neighborNodes} repeaterPosition={contactPosition(details)}
              onMap={onMap && showMap} onPending={setCliPending}
              onAccessChange={() => setClients(null)}
              onNeighborChange={() => setNeighbors(null)}
              onStatsReset={() => { setStatus(null); setStatsResetSent(true) }}
              onBatteryCalibration={() => { setStatus(null); setBatteryCalibrationSent(true) }}
              onReboot={(notice) => { setLogin(null); setStatus(null); setClients(null); setNeighbors(null); setRebootNotice(notice) }} />
          </section>}
        </div>}
      </div>
      {!showLogin && <footer className="repeater-panel-footer">
        <button type="button" disabled={blocked} onClick={() => { setError(''); setEditingLogin(true) }}>Switch access</button>
        <button type="button" disabled={blocked} onClick={endAccess}>End local repeater access</button>
      </footer>}
    </dialog>
  </>
}
