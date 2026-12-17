import { lazy, Suspense, useEffect, useMemo, useRef, useState } from 'react'
import type { FormEvent, ReactNode, Ref } from 'react'
import { storedContact } from '../integration/contact-record.ts'
import { mapPosition, roles } from '../map/nodes.ts'
import type { Coordinates, NodeRole } from '../map/nodes.ts'
import { distanceBetween } from '../map/terrain.ts'
import type { CompanionSnapshot } from '../radio/index.ts'
import { cachedRadioLabel, openRadioStorage, radioKeyFromPublicKey } from '../storage/index.ts'
import type { CachedRadio, ContactPreferenceEdit, RadioData, RadioKey, StoredContact } from '../storage/index.ts'
import { contactEntries, contactPosition, contactRole, contactRoute, roleLabel, visibleContacts } from './model.ts'
import type { ContactEntry, ContactSort } from './model.ts'
import { contactShareLink } from '../sharing/meshcoreLinks.ts'
import { ContactRadioActions } from './ContactRadioActions.tsx'
import type { ContactRadioSession } from './ContactRadioActions.tsx'
import type { RemoteNodeSession } from './RemoteNodePanel.tsx'
import { ContactTelemetry } from '../telemetry/TelemetryPanel.tsx'
import type { TelemetrySession } from '../telemetry/TelemetryPanel.tsx'
import type { MapPath, PathNode } from '../paths/model.ts'
import { discoveryEntries, discoveryPathNodes } from '../discovery/model.ts'
import { conversations, unreadReceipts } from '../chats/model.ts'
import type { DirectStatus } from '../integration/direct-messages.ts'
import type { RepeaterMessageSync } from './RepeaterCli.tsx'
import { RepeaterManagement } from './RepeaterManagement.tsx'
import { ContactPopup } from './ContactPopup.tsx'
import './contacts.css'

type ContactsProps = {
  snapshot: CompanionSnapshot
  session: ContactRadioSession & TelemetrySession & RemoteNodeSession
  messageSync: RepeaterMessageSync
  cacheSaving: boolean
  messageSyncing: boolean
  messageSending: boolean
  messageStatus: DirectStatus
  active: boolean
  onMap: (position: Coordinates, terrain: boolean) => void
  onImport?: () => void
  onShare?: (link: string) => void
  onMessage?: (key: RadioKey, contactKey: string) => void
  radioNavigation?: { key: RadioKey; sequence: number; contactKey?: string } | null
  onRadioNavigationHandled?: () => void
  onPathMap?: (path: MapPath) => void
  mapPathNodes?: readonly PathNode[]
  discoveredHops?: readonly PathNode[]
  discoveredRadio?: RadioKey | null
}

type CacheView = { keys: CachedRadio[]; key: RadioKey | null; data: RadioData | null; error: string | null }
const emptyCache: CacheView = { keys: [], key: null, data: null, error: null }
const noContacts: StoredContact[] = []
const dates = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' })
const relativeTime = new Intl.RelativeTimeFormat(undefined, { numeric: 'auto' })
const RemoteNodePanel = lazy(async () => ({ default: (await import('./RemoteNodePanel.tsx')).RemoteNodePanel }))

function advertAge(timestamp: number | undefined) {
  if (!timestamp) return 'Never heard'
  const seconds = timestamp - Date.now() / 1_000
  if (Math.abs(seconds) < 60) return relativeTime.format(Math.round(seconds), 'second')
  if (Math.abs(seconds) < 3_600) return relativeTime.format(Math.round(seconds / 60), 'minute')
  if (Math.abs(seconds) < 86_400) return relativeTime.format(Math.round(seconds / 3_600), 'hour')
  return relativeTime.format(Math.round(seconds / 86_400), 'day')
}

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : 'The contact action failed.'
}

function exportContacts(contacts: readonly ContactEntry[]) {
  const nodes = contacts.map((contact) => ({
    publicKey: contact.publicKey, name: contact.displayName,
    role: contactRole(contact.details?.type),
    favorite: contact.favorite,
    position: contactPosition(contact.details),
  }))
  const file = new Blob([JSON.stringify({ nodes }, null, 2)], { type: 'application/json' })
  const url = URL.createObjectURL(file)
  const link = document.createElement('a')
  link.href = url
  link.download = 'packet-pigeon-contacts.json'
  link.click()
  setTimeout(() => URL.revokeObjectURL(url), 1_000)
}

export function ContactsPanel({ onMessage, snapshot, session, messageSync, cacheSaving, messageSyncing, messageSending, onMap, onImport, onShare,
  radioNavigation, onRadioNavigationHandled, onPathMap, mapPathNodes, discoveredHops, discoveredRadio,
  messageStatus, active }: ContactsProps) {
  const live = snapshot.phase === 'ready' || snapshot.phase === 'syncing' ? snapshot.device : null
  const liveKey = live ? radioKeyFromPublicKey(live.publicKey) : null
  const [offlineChoice, setOfflineChoice] = useState<RadioKey | '' | null>(null)
  const [cache, setCache] = useState(emptyCache)
  const [refresh, setRefresh] = useState(0)
  const lastSessionKey = snapshot.device ? radioKeyFromPublicKey(snapshot.device.publicKey) : null
  const offlineKey = offlineChoice === null ? lastSessionKey : offlineChoice || null
  const radioKey = liveKey ?? offlineKey
  const data = cache.key === radioKey ? cache.data : null
  const syncContacts = liveKey !== null && snapshot.progress?.stage !== 'contacts'
  const liveContacts = useMemo(() => snapshot.contacts.map(storedContact), [snapshot.contacts])
  const contacts = syncContacts ? liveContacts : data?.contacts ?? noContacts
  const entries = useMemo(() => contactEntries(
    contacts, data?.contactPreferences ?? [], data?.messages ?? [],
  ), [contacts, data])
  const unreadByContact = useMemo(() => {
    const messages = messageStatus.key === radioKey ? messageStatus.data : data
    if (!messages) return new Map<string, number>()
    const read = new Set(messages.readMessages)
    return new Map(conversations({ ...messages, contacts }).flatMap((conversation) =>
      conversation.recipient ? [[conversation.recipient.toLowerCase(), unreadReceipts(conversation.messages, read).length] as const] : []))
  }, [contacts, data, messageStatus, radioKey])
  const additionalPathNodes = useMemo(() => [
    ...(radioKey && discoveredRadio === radioKey && discoveredHops
      ? discoveredHops : discoveryPathNodes(discoveryEntries(data))),
    ...(mapPathNodes ?? []),
  ], [data, discoveredHops, discoveredRadio, mapPathNodes, radioKey])
  const [contactTarget, setContactTarget] = useState<ContactsProps['radioNavigation']>(null)

  useEffect(() => {
    if (!radioNavigation) return
    setOfflineChoice(radioNavigation.key)
    if (radioNavigation.contactKey) setContactTarget(radioNavigation)
    onRadioNavigationHandled?.()
  }, [radioNavigation, onRadioNavigationHandled])

  useEffect(() => {
    let active = true
    async function read() {
      try {
        const storage = await openRadioStorage()
        try {
          const [keys, data] = await Promise.all([
            storage.listRadios(), radioKey ? storage.read(radioKey) : null,
          ])
          if (active) setCache({ keys, key: radioKey, data, error: null })
        } finally {
          storage.close()
        }
      } catch (error) {
        if (active) setCache((current) => ({ ...current, error: errorMessage(error) }))
      }
    }
    void read()
    return () => { active = false }
  }, [radioKey, cacheSaving, messageSyncing, messageSending, refresh, active])

  async function savePreference(key: RadioKey, change: ContactPreferenceEdit) {
    const storage = await openRadioStorage()
    try {
      await storage.update(key, { contactPreference: change })
    } finally {
      storage.close()
    }
    setRefresh((value) => value + 1)
  }

  const radioContext = live ? <p className="contact-meta" title={live.name || 'Connected radio'}>{live.capabilities.maxContacts
        ? `${contacts.length} of ${live.capabilities.maxContacts} contact slots` : `${contacts.length} contacts`}</p>
        : cache.keys.length > 0 && <label className="contact-radio">Cached radio
          <select value={offlineKey ?? ''} onChange={(event) => {
            const key = cache.keys.find(({ key }) => key === event.currentTarget.value)?.key
            setOfflineChoice(key ?? '')
          }}>
            <option value="">Select a saved radio</option>
            {cache.keys.map((radio) => <option key={radio.key} value={radio.key}>{cachedRadioLabel(radio)}</option>)}
          </select>
        </label>
  return (
        <ContactBrowser
          key={`${radioKey}:${contactTarget?.key === radioKey ? contactTarget.sequence : ''}`}
          onMessage={onMessage}
          initialContactKey={contactTarget?.key === radioKey ? contactTarget.contactKey : undefined}
          radioKey={radioKey}
          radioContext={radioContext}
          cacheError={cache.error}
          retryCache={() => setRefresh((value) => value + 1)}
          onImport={onImport}
          entries={entries}
          unreadByContact={unreadByContact}
          session={session}
          messageSync={messageSync}
          canWrite={liveKey === radioKey && snapshot.phase === 'ready'}
          firmware={lastSessionKey === radioKey ? snapshot.device?.capabilities.firmwareProtocolVersion ?? 0 : 0}
          radioBusy={messageSyncing || messageSending}
          active={active}
          savePreference={savePreference}
          onMap={onMap}
          onShare={onShare}
          onPathMap={onPathMap}
          additionalPathNodes={additionalPathNodes}
        />
  )
}

type BrowserProps = {
  radioKey: RadioKey | null
  radioContext: ReactNode
  cacheError: string | null
  retryCache: () => void
  onImport?: () => void
  onMessage?: ContactsProps['onMessage']
  initialContactKey?: string
  entries: ContactEntry[]
  unreadByContact: ReadonlyMap<string, number>
  session: ContactsProps['session']
  messageSync: RepeaterMessageSync
  canWrite: boolean
  firmware: number
  radioBusy: boolean
  active: boolean
  savePreference: (radioKey: RadioKey, change: ContactPreferenceEdit) => Promise<void>
  onMap: ContactsProps['onMap']
  onShare?: ContactsProps['onShare']
  onPathMap?: ContactsProps['onPathMap']
  additionalPathNodes: readonly PathNode[]
}

function ContactBrowser({ onMessage, radioKey, radioContext, cacheError, retryCache, onImport, initialContactKey, entries, unreadByContact, session, messageSync, canWrite, firmware, radioBusy, active, savePreference, onMap, onShare,
  onPathMap, additionalPathNodes }: BrowserProps) {
  const [search, setSearch] = useState('')
  const [role, setRole] = useState<NodeRole | 'all'>('all')
  const [sort, setSort] = useState<ContactSort>('name')
  const [favorites, setFavorites] = useState(false)
  const [selected, setSelected] = useState(() => new Set<string>())
  const [detailKey, setDetailKey] = useState(initialContactKey ?? '')
  const [pane, setPane] = useState<'directory' | 'details' | 'repeater'>(initialContactKey ? 'details' : 'directory')
  const [selecting, setSelecting] = useState(false)
  const [adding, setAdding] = useState(false)
  const detailsHeading = useRef<HTMLHeadingElement>(null)
  const manageTrigger = useRef<HTMLButtonElement>(null)
  const searchField = useRef<HTMLInputElement>(null)
  const [busy, setBusy] = useState(false)
  const [status, setStatus] = useState('')
  const [location, setLocation] = useState<Coordinates | null>(null)
  const visited = visibleContacts(entries, { search, role, sort, favorites })
  const picked = entries.filter((contact) => selected.has(contact.publicKey))
  const detail = entries.find((contact) => contact.publicKey === detailKey)
  const repeater = detail?.details?.type === 2 ? detail : null
  const [directoryHidden, setDirectoryHidden] = useState(false)
  const managing = pane === 'repeater' && !!repeater
  const showDetail = pane !== 'directory' && !!detail
  const filtered = role !== 'all' || sort !== 'name' || favorites

  function toggle(key: string) {
    setSelected((previous) => {
      const next = new Set(previous)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })
  }

  async function add(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (busy || !canWrite || !radioKey) return
    const form = event.currentTarget
    const values = new FormData(form)
    const type = contactRole(Number(values.get('role')))
    if (!type) return
    setBusy(true)
    setStatus('')
    try {
      await session.addContact(radioKey, {
        publicKey: String(values.get('publicKey')), name: String(values.get('name')), type,
      })
      form.reset()
      setAdding(false)
      setStatus('Contact added to the radio.')
    } catch (error) {
      setStatus(errorMessage(error))
    } finally {
      setBusy(false)
    }
  }

  async function remove(contacts: readonly ContactEntry[]) {
    if (busy || !canWrite || !radioKey || contacts.length === 0) return
    const label = contacts.length === 1 ? contactLabel(contacts[0]) : `${contacts.length} contacts`
    if (!window.confirm(`Remove ${label} from the connected radio?`)) return
    setBusy(true)
    setStatus('')
    let confirmed = 0
    try {
      for (const { publicKey } of contacts) {
        await session.removeContact(radioKey, publicKey)
        confirmed++
        setSelected((previous) => new Set([...previous].filter((key) => key !== publicKey)))
      }
      setStatus(`${confirmed} ${confirmed === 1 ? 'contact' : 'contacts'} removed.`)
    } catch (error) {
      setStatus(`Removed ${confirmed} of ${contacts.length}. ${errorMessage(error)}`)
    } finally {
      setBusy(false)
    }
  }

  async function edit(change: ContactPreferenceEdit, success: string) {
    if (busy || !radioKey) return
    setBusy(true)
    setStatus('')
    try {
      await savePreference(radioKey, change)
      setStatus(success)
      return true
    } catch (error) {
      setStatus(errorMessage(error))
    } finally {
      setBusy(false)
    }
  }

  function locate() {
    if (!navigator.geolocation) {
      setStatus('Browser location is unavailable.')
      return
    }
    navigator.geolocation.getCurrentPosition(({ coords }) => {
      setLocation({ lat: coords.latitude, lon: coords.longitude })
      setStatus('')
    }, () => setStatus('Your browser could not share your location.'), { timeout: 10_000 })
  }

  async function copyKey(key: string) {
    try {
      await navigator.clipboard.writeText(key)
      setStatus('Public key copied.')
    } catch {
      setStatus('Clipboard access failed. Select and copy the public key from the details.')
    }
  }

  function openContact(key: string) {
    if (managing && key === detailKey) return
    setDetailKey(key)
    setPane('details')
    if (window.matchMedia('(max-width: 720px)').matches) {
      requestAnimationFrame(() => detailsHeading.current?.focus({ preventScroll: true }))
    }
  }

  function backToDirectory() {
    setPane('directory')
    requestAnimationFrame(() => searchField.current?.focus({ preventScroll: true }))
  }

  return <div className="contact-workspace contact-workspace--split" data-detail={showDetail} data-hide-directory={managing && directoryHidden}>
    <aside className="contact-directory" aria-label="Contact directory">
      <header className="contact-directory-heading">
        <h1>Contacts</h1>
        {(canWrite || onImport) && <ContactPopup label="Add or import contacts" icon="add">
          {canWrite && <button type="button" role="menuitem" onClick={() => {
            setAdding(true)
            setStatus('')
          }}>Add contact</button>}
          {onImport && <button type="button" role="menuitem" onClick={onImport}>Import link or QR code</button>}
        </ContactPopup>}
      </header>
      {status && !showDetail && <p className="contact-feedback" role="status">{status}</p>}
      <div className="contact-directory-controls">
        {radioContext}
        {cacheError && <div role="alert" className="contact-cache-error">
          <p>{cacheError}</p>
          <button type="button" onClick={retryCache}>Retry loading contacts</button>
        </div>}
        {adding && canWrite && <form className="contact-new" onSubmit={(event) => void add(event)}>
          <label>Public key<input name="publicKey" required autoComplete="off" autoFocus /></label>
          <label>Radio contact name<input name="name" required /></label>
          <label>Node role
            <select name="role" defaultValue="1">
              {Object.entries(roles).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
            </select>
          </label>
          <div className="contact-actions">
            <button type="submit" className="repeater-primary" disabled={busy}>Add to radio</button>
            <button type="button" onClick={() => setAdding(false)}>Cancel</button>
          </div>
        </form>}
        {radioKey && <>
          <input className="contact-search" ref={searchField} type="search" aria-label="Search contacts"
            placeholder="Search contacts" value={search} onChange={(event) => setSearch(event.currentTarget.value)} />
          <div className="contact-directory-tools">
            {selecting ? <>
              <button type="button" className="contact-tool" onClick={() => { setSelecting(false); setSelected(new Set()) }}>Done</button>
              <span className="contact-meta">{picked.length} selected</span>
              <ContactPopup label="Selection actions" icon="dots">
                <button type="button" role="menuitem" disabled={!visited.length}
                  onClick={() => setSelected((previous) => new Set([...previous, ...visited.map((contact) => contact.publicKey)]))}>Select filtered</button>
                <button type="button" role="menuitem" disabled={!picked.length} onClick={() => setSelected(new Set())}>Clear selection</button>
                <button type="button" role="menuitem" disabled={!picked.length} onClick={() => exportContacts(picked)}>Export selected</button>
                <button type="button" role="menuitem" disabled={!picked.length || busy || !canWrite}
                  onClick={() => void remove(picked)}>Remove selected</button>
              </ContactPopup>
            </> : <>
              <ContactPopup label={filtered ? 'Filters (active)' : 'Filters'} menu={false}>
                <label>Role
                  <select aria-label="Contact role" value={role} onChange={(event) => {
                    setRole(contactRole(Number(event.currentTarget.value)) ?? 'all')
                  }}>
                    <option value="all">All roles</option>
                    {Object.entries(roles).map(([value, name]) => <option key={value} value={value}>{name}</option>)}
                  </select>
                </label>
                <label>Sort by
                  <select aria-label="Sort contacts" value={sort} onChange={(event) => setSort(event.currentTarget.value as ContactSort)}>
                    <option value="name">Name</option>
                    <option value="heard">Last heard</option>
                    <option value="message">Latest message</option>
                  </select>
                </label>
                <label className="contact-checkbox"><input type="checkbox" checked={favorites}
                  onChange={(event) => setFavorites(event.currentTarget.checked)} /> Favorites only</label>
              </ContactPopup>
              {!!entries.length && <button type="button" className="contact-tool" onClick={() => setSelecting(true)}>Select</button>}
            </>}
          </div>
        </>}
      </div>
      {visited.length > 0 ? <ul className="contact-list" aria-label="Matching contacts">
        {visited.map((contact) => (
          <li key={contact.publicKey} data-selecting={selecting}>
            {selecting && <input type="checkbox" aria-label={`Select ${contactLabel(contact)}`}
              checked={selected.has(contact.publicKey)} onChange={() => toggle(contact.publicKey)} />}
            <button type="button" aria-pressed={selecting ? selected.has(contact.publicKey) : detailKey === contact.publicKey}
              onClick={() => selecting ? toggle(contact.publicKey) : openContact(contact.publicKey)}>
              <strong>{contact.displayName}</strong>
              <span className="contact-meta">{roleLabel(contact.details?.type)}
                {contact.details?.lastAdvertisedAt ? ` · ${advertAge(contact.details.lastAdvertisedAt)}` : ''}
                {contact.favorite ? ' · Favorite' : ''}</span>
              {(unreadByContact.get(contact.publicKey.toLowerCase()) ?? 0) > 0 &&
                <span>{unreadByContact.get(contact.publicKey.toLowerCase())} unread</span>}
            </button>
          </li>
        ))}
      </ul> : <p className="contact-note">{radioKey ? (entries.length ? 'No contacts match.' : 'No saved contacts.') :
        (radioContext ? 'Select a saved radio to browse its contacts.' : 'Connect a radio to sync its contacts.')}</p>}
      <footer className="contact-directory-footer"><a href="#discovery">Browse discovered adverts</a></footer>
    </aside>

    <div className="contact-content">
      {status && showDetail && <p className="contact-feedback" role="status">{status}</p>}
      {radioKey && detail && <>
        <div hidden={!showDetail || managing}>
          <ContactDetails key={detail.publicKey} contact={detail} busy={busy} canWrite={canWrite} location={location} locate={locate}
            onMap={onMap} onShare={onShare} copyKey={copyKey} edit={edit} remove={() => void remove([detail])}
            onBack={backToDirectory} headingRef={detailsHeading}
            primaryAction={repeater ? <button type="button" className="repeater-primary" ref={manageTrigger}
              onClick={() => setPane('repeater')}>Manage repeater</button>
              : onMessage && (detail.details?.type === 1 || detail.details?.type === 3) && detail.publicKey !== radioKey &&
                <button type="button" className="repeater-primary"
                  onClick={() => onMessage(radioKey, detail.publicKey)}>
                  {detail.details.type === 3 ? 'Open room chat' : 'Message'}
                </button>}
            radioControls={<>
              {(detail.details?.type === 3 || detail.details?.type === 4) && detail.publicKey !== radioKey &&
                <Suspense fallback={null}>
                  <RemoteNodePanel key={`node:${detail.publicKey}`} session={session} messageSync={messageSync} radioKey={radioKey} nodeKey={detail.publicKey}
                    name={detail.displayName} type={detail.details.type} active={active && showDetail && !managing} ready={canWrite} busy={busy || radioBusy} />
                </Suspense>}
              {detail.publicKey !== radioKey && <ContactTelemetry key={`telemetry:${detail.publicKey}`} active={active && showDetail && !managing} session={session}
                radioKey={radioKey} contactKey={detail.publicKey} ready={canWrite} firmware={firmware} radioBusy={busy || radioBusy}
                label={detail.details?.type === 4 ? 'Sensor telemetry' : undefined} />}
              {detail.details && <ContactRadioActions key={detail.publicKey} session={session}
                contact={detail} contacts={entries} radioKey={radioKey} ready={canWrite}
                firmware={firmware} busy={busy || radioBusy} onMap={onPathMap} additionalPathNodes={additionalPathNodes} />}
            </>} />
        </div>
        {repeater && <RepeaterManagement
          key={`${radioKey}:${repeater.publicKey}:${canWrite}:${repeater.details?.pathLength}:${repeater.details?.pathHex}`}
          directoryHidden={directoryHidden} toggleDirectory={() => setDirectoryHidden(!directoryHidden)}
          active={active} open={managing} onBack={() => {
            setPane('details')
            requestAnimationFrame(() => manageTrigger.current?.focus({ preventScroll: true }))
          }} session={session} messageSync={messageSync} contact={repeater} radioKey={radioKey}
          ready={canWrite} busy={busy || radioBusy} contacts={entries} onMap={onPathMap} />}
      </>}
      {!showDetail && <div className="contact-empty" aria-label="Contact details">
        <h2>Contact details</h2>
        <p>Select a contact to see details.</p>
      </div>}
    </div>
  </div>
}

function contactLabel(contact: ContactEntry) {
  return `${contact.displayName} (${contact.publicKey.slice(0, 8)})`
}

function ContactDetails({
  contact, busy, canWrite, location, locate, onMap, onShare, copyKey, edit, remove, primaryAction, radioControls, onBack, headingRef,
}: {
  contact: ContactEntry; busy: boolean; canWrite: boolean; location: Coordinates | null
  locate: () => void; onMap: ContactsProps['onMap']; copyKey: (key: string) => Promise<void>
  onShare?: ContactsProps['onShare']
  edit: (change: ContactPreferenceEdit, success: string) => Promise<boolean | undefined>; remove: () => void
  onBack: () => void
  headingRef: Ref<HTMLHeadingElement>
  primaryAction?: ReactNode
  radioControls: ReactNode
}) {
  const position = contactPosition(contact.details)
  const shareLink = contactShareLink(contact.name, contact.publicKey, contact.details?.type)
  const lastHeard = contact.details?.lastAdvertisedAt
  const [renaming, setRenaming] = useState(false)
  const [toolsOpen, setToolsOpen] = useState(false)
  const menuTrigger = useRef<HTMLButtonElement>(null)
  return (
    <section className="contact-details" aria-labelledby="contact-detail-heading">
      <header className="contact-detail-header" onContextMenu={(event) => {
        if ((event.target as Element).closest('button, input') || window.getSelection()?.isCollapsed === false) return
        event.preventDefault()
        if (menuTrigger.current?.getAttribute('aria-expanded') === 'true') return
        menuTrigger.current?.focus({ preventScroll: true })
        menuTrigger.current?.click()
      }}>
        <button type="button" className="contact-back contact-tool" onClick={onBack}>Back to contacts</button>
        <div className="contact-detail-title">
          <h2 id="contact-detail-heading" tabIndex={-1} ref={headingRef}>{contact.displayName}</h2>
          <p className="contact-meta">{roleLabel(contact.details?.type)} · {advertAge(lastHeard)}{contact.favorite && ' · Favorite'}</p>
        </div>
        <div className="contact-detail-actions">
          {primaryAction}
          <ContactPopup label="Contact actions" icon="dots" buttonRef={menuTrigger}>
            <button type="button" role="menuitem" onClick={() => setRenaming(true)}>Edit local name</button>
            <button type="button" role="menuitem" disabled={busy} onClick={() => void edit({
              publicKey: contact.publicKey, favorite: !contact.favorite,
            }, 'Favorite updated.')}>{contact.favorite ? 'Remove favorite' : 'Add favorite'}</button>
            <button type="button" role="menuitem" onClick={() => void copyKey(contact.publicKey)}>Copy public key</button>
            {shareLink && onShare && <button type="button" role="menuitem" onClick={() => onShare(shareLink)}>Share contact link or QR code</button>}
            <button type="button" role="menuitem" onClick={() => exportContacts([contact])}>Export contact</button>
            {mapPosition(position) && <>
              <button type="button" role="menuitem" onClick={() => onMap(position, false)}>Show on map</button>
              {contact.details?.type === 2 && <button type="button" role="menuitem" onClick={() => onMap(position, true)}>Use in terrain tools</button>}
            </>}
            {position && <button type="button" role="menuitem" onClick={locate}>Show distance</button>}
            {canWrite && <button type="button" role="menuitem" className="contact-destructive" disabled={busy} onClick={remove}>Remove contact</button>}
          </ContactPopup>
        </div>
      </header>
      <div className="contact-details-body">
        {renaming && <form className="contact-actions" onSubmit={(event) => {
          event.preventDefault()
          const customName = String(new FormData(event.currentTarget).get('customName')).trim()
          void edit({ publicKey: contact.publicKey, customName: customName || null }, 'Local name saved.')
            .then((saved) => { if (saved) setRenaming(false) })
        }}>
          <label>Local name<input name="customName" defaultValue={contact.customName ?? ''} maxLength={120} autoFocus /></label>
          <button type="submit" disabled={busy}>Save name</button>
          <button type="button" onClick={() => setRenaming(false)}>Cancel</button>
        </form>}
        <dl>
          <dt>Route</dt><dd>{contactRoute(contact.details)}</dd>
          {contact.latestMessage !== null && <><dt>Latest message</dt><dd>{dates.format(contact.latestMessage)}</dd></>}
          {position && location && <><dt>Distance</dt><dd>{(distanceBetween(location, position) / 1_000).toFixed(1)} km from my location</dd></>}
        </dl>
        <details className="contact-disclosure">
          <summary>Contact information</summary>
          <dl>
            <dt>Public key</dt><dd><code>{contact.publicKey}</code></dd>
            <dt>Last advert</dt><dd>{lastHeard ? dates.format(lastHeard * 1_000) : 'Never heard'}</dd>
            <dt>Position</dt><dd>{position ? `${position.lat.toFixed(5)}, ${position.lon.toFixed(5)}` : 'Unavailable'}</dd>
          </dl>
        </details>
        <details className="contact-disclosure" onToggle={(event) => setToolsOpen(event.currentTarget.open)}>
          <summary>Radio tools</summary>
          {toolsOpen && radioControls}
        </details>
      </div>
    </section>
  )
}
