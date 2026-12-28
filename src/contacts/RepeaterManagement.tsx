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
  open: boolean
  directoryHidden?: boolean
  toggleDirectory?: () => void
  onBack: () => void
  onMap?: (path: MapPath) => void
}

const neighborOrderLabels: Record<RepeaterNeighborOrder, string> = {
  newest: 'Newest heard first',
  oldest: 'Oldest heard first',
  strongest: 'Highest reported SNR first',
  weakest: 'Lowest reported SNR first',
}

const views = ['Overview', 'Neighbors', 'Access', 'Admin tools', 'CLI'] as const
type View = (typeof views)[number]

function duration(seconds: number) {
  const days = Math.floor(seconds / 86400)
  const hours = Math.floor(seconds / 3600) % 24
  const minutes = Math.floor(seconds / 60) % 60
  const rest = seconds % 60
  return [days && `${days}d`, hours && `${hours}h`, minutes && `${minutes}m`, rest && `${rest}s`]
    .filter(Boolean).join(' ') || '0s'
}

function batteryLabel(mv: number) {
  if (!mv) return 'Unavailable'
  const percent = Math.min(100, Math.max(0, Math.round((mv - 3000) / 1200 * 100)))
  return `${(mv / 1000).toFixed(3)} V (est. ${percent}%)`
}

export function RepeaterManagement({ directoryHidden, toggleDirectory, session, messageSync, contact, radioKey, ready, busy, contacts, active, open, onBack, onMap }: Props) {
  const [editingLogin, setEditingLogin] = useState(false)
  const [view, setView] = useState<View>('Overview')
  const [login, setLogin] = useState<RepeaterLogin | null>(null)
  const [refreshedAt, setRefreshedAt] = useState(0)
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
    if (!active || !open || !showLogin) return
    const check = new AbortController()
    void refreshRemembered(check.signal)
    return () => check.abort()
  }, [active, open, showLogin, refreshRemembered])

  useLayoutEffect(() => {
    if (!open || !active) return
    const focusTarget = showLogin && !password.current?.disabled ? password.current : heading.current
    focusTarget?.focus()
    if (body.current) body.current.scrollTop = 0
  }, [open, active, showLogin])

  function goBack() {
    setEditingLogin(false)
    setRememberPassword(false)
    onBack()
  }

  function selectView(next: View) {
    setView(next)
    if (body.current) body.current.scrollTop = 0
  }

  async function run(operation: 'login' | 'vault' | 'resume' | 'status', secret = '', remember = false) {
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
            await browserRepeaterCredentialVault().unlock(radioKey, contact.publicKey, secret, controller.signal), controller.signal, false)
          : await session.manageRepeater(radioKey, contact.publicKey, currentRoute, operation, secret, controller.signal, remember)
      if (operation !== 'status' && 'role' in result) {
        if ('rememberError' in result && result.rememberError) setError(result.rememberError)
        setEditingLogin(false)
        setRememberPassword(false)
        setLogin(result)
      }
      if (operation === 'status' && 'batteryMv' in result) {
        setStatus(result)
        setRefreshedAt(Date.now())
      }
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

  return <section className="repeater-pane" hidden={!open} aria-label="Repeater management"
    onKeyDown={(event) => {
      if (event.key === 'Escape' && !event.defaultPrevented) goBack()
    }}>
      <header className="repeater-panel-heading">
        <div>
          <h2 id={titleId} ref={heading} tabIndex={-1}>{showLogin ? `Log in to ${contact.displayName}` : contact.displayName}</h2>
          <p className="repeater-panel-meta"><span>{route}</span>
            {!showLogin && login && <span role="status">Login reported {login.role === 'guest-or-legacy' ? 'guest or legacy' : login.role} access</span>}
          </p>
        </div>
        <div className="repeater-navigation">
          {toggleDirectory && <button type="button" className="directory-toggle" onClick={toggleDirectory}
            aria-expanded={!directoryHidden}>{directoryHidden ? 'Show contacts' : 'Hide contacts'}</button>}
          <button type="button" className="repeater-close" onClick={goBack}>Contact details</button>
        </div>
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
        {active && open && showLogin && <div className="repeater-signin">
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
          <RepeaterCredentialStorage
            key={`${radioKey}:${contact.publicKey}`}
            radioKey={radioKey}
            contactKey={contact.publicKey}
            unlockDisabled={blocked || forgetting}
            deleteDisabled={pending || cliPending || forgetting}
            onUnlock={(phrase) => { if (password.current) password.current.value = ''; void run('vault', phrase) }}
          />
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
            {!status && <p className="repeater-empty">Request status to check battery, uptime, signal and packet counts.</p>}
            {status && <>
              <p>Last reply <time dateTime={new Date(refreshedAt).toISOString()}>{new Date(refreshedAt).toLocaleString()}</time></p>
              <dl className="repeater-status-grid">
                <div><dt>Battery</dt><dd title="Estimated from 3.0 V empty to 4.2 V full">{batteryLabel(status.batteryMv)}</dd></div>
                <div><dt>Uptime</dt><dd>{duration(status.uptime)}</dd></div>
                <div><dt>Outbound queue</dt><dd>{status.queue}</dd></div>
                <div><dt>Noise floor / last RSSI / last SNR</dt><dd>{status.noiseFloor} / {status.rssi} dBm / {status.snr} dB</dd></div>
                <div><dt>Packets received / sent</dt><dd>{status.received} / {status.sent}</dd></div>
                <div><dt>Transmit airtime</dt><dd>{duration(status.txAir)}</dd></div>
              </dl>
              <details>
                <summary>Detailed packet statistics</summary>
                <dl>
                  <dt>Flood packets received / sent</dt><dd>{status.floodReceived} / {status.floodSent}</dd>
                  <dt>Direct packets received / sent</dt><dd>{status.directReceived} / {status.directSent}</dd>
                  <dt>Duplicate direct / flood packets</dt><dd>{status.directDuplicates} / {status.floodDuplicates}</dd>
                  <dt>Error/event field</dt><dd>0x{status.errorEvents.toString(16).padStart(4, '0')}</dd>
                  <dt>Receive airtime</dt><dd>{status.rxAir === null ? '—' : duration(status.rxAir)}</dd>
                  <dt>Receive errors</dt><dd>{status.receiveErrors ?? '—'}</dd>
                </dl>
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
                onClick={() => void readNeighbors(0, neighborOrder)}>{neighbors ? 'Refresh neighbors' : 'Load neighbors'}</button>
              {neighbors && neighbors.previousOffsets.length > 0 && <button type="button"
                disabled={blocked}
                onClick={() => void readNeighbors(neighbors.previousOffsets.at(-1)!, neighbors.order, neighbors.previousOffsets.slice(0, -1))}>
                Previous page</button>}
              {neighbors && neighbors.page.entries.length > 0 &&
                neighbors.offset + neighbors.page.entries.length < neighbors.page.total &&
                <button type="button" disabled={blocked}
                  onClick={() => void readNeighbors(neighbors.offset + neighbors.page.entries.length, neighbors.order,
                    [...neighbors.previousOffsets, neighbors.offset])}>Next page</button>}
            </div>
            {neighbors && <div>
              <p>Reply received <time dateTime={new Date(neighbors.receivedAt).toISOString()}>
                {new Date(neighbors.receivedAt).toLocaleString()}
              </time> · {neighborOrderLabels[neighbors.order]} · Showing {neighbors.page.entries.length
                ? `${neighbors.offset + 1}–${neighbors.offset + neighbors.page.entries.length}` : '0'} of {neighbors.page.total}</p>
              {neighbors.page.entries.length ? <div className="neighbor-scroll">
                <table aria-label="Reported neighbors">
                  <thead><tr><th>Neighbor</th><th>Last heard at reply</th><th>Signal (SNR)</th><th>Identity</th></tr></thead>
                  <tbody>{resolvedNeighbors.map((entry, index) => <tr key={`${entry.publicKey}:${index}`}>
                    <td>{entry.matches.length === 1 ? entry.matches[0].name : 'Unknown neighbor'}
                      {entry.matches.length === 1 && !mapPosition(entry.matches[0].position) && <small>Position unavailable</small>}
                    </td>
                    <td>{entry.secondsAgo}s ago</td><td>{entry.snrDb} dB</td>
                    <td><details><summary>{entry.publicKey.slice(0, 8)}…</summary>
                      <code>{entry.publicKey}</code>
                      <small>{entry.matches.length === 1 ? 'Saved contact' : 'Not in saved contacts'}</small>
                    </details></td>
                  </tr>)}</tbody>
                </table>
                <p>Times are relative to the repeater’s reply, which may be delayed. A matching key does not prove identity.</p>
              </div> : <p>No entries were returned on this page.</p>}
              {onMap && neighbors.page.entries.length > 0 && <button type="button" disabled={!mappableNeighbors.length} onClick={() => onMap({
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
          {admin && <div className="repeater-view" hidden={view !== 'Admin tools' && view !== 'CLI'}>
            <RepeaterCli session={session} messageSync={messageSync} radioKey={radioKey} contactKey={contact.publicKey} name={contact.displayName}
              view={open && active && (view === 'Admin tools' || view === 'CLI') ? view : null}
              route={{ pathLength: details.pathLength, pathHex: details.pathHex }}
              ready={ready} busy={busy || pending} neighborNodes={neighborNodes} repeaterPosition={contactPosition(details)}
              onMap={onMap} onPending={setCliPending}
              onAccessChange={() => setClients(null)}
              onNeighborChange={() => setNeighbors(null)}
              onStatsReset={() => { setStatus(null); setStatsResetSent(true) }}
              onBatteryCalibration={() => { setStatus(null); setBatteryCalibrationSent(true) }}
              onReboot={(notice) => { setLogin(null); setStatus(null); setClients(null); setNeighbors(null); setRebootNotice(notice) }} />
          </div>}
        </div>}
      </div>
      {!showLogin && <footer className="repeater-panel-footer">
        <button type="button" disabled={blocked} onClick={() => { setError(''); setEditingLogin(true) }}>Switch access</button>
        <button type="button" disabled={blocked} onClick={endAccess} title="Clear access in this app without changing the repeater">End local session</button>
      </footer>}
  </section>
}
