import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { CompanionSession, detectLanBridge, getWebBluetoothSupport, getWebSerialSupport } from './radio/index.ts'
import { transportName } from './radio/transport.ts'
import { SessionCache } from './integration/session-cache.ts'
import { MessageSync } from './integration/message-sync.ts'
import { DirectMessages } from './integration/direct-messages.ts'
import { ChatPanel } from './chats/ChatPanel.tsx'
import { ContactsPanel } from './contacts/ContactsPanel.tsx'
import { OwnTelemetry } from './telemetry/TelemetryPanel.tsx'
import { DiscoveryPanel } from './discovery/DiscoveryPanel.tsx'
import { ChannelsPanel } from './channels/ChannelsPanel.tsx'
import { discoveryEntries, discoveryMapNodes, discoveryPathNodes } from './discovery/model.ts'
import { useRadioDiscoveries } from './discovery/use-radio-discoveries.ts'
import { storedContact } from './integration/contact-record.ts'
import { mapRadioContacts, readSavedMapNodes } from './map/nodes.ts'
import type { Coordinates, MapNode, MapNodeData } from './map/nodes.ts'
import './App.css'
import { WorkspaceHeader } from './WorkspaceHeader.tsx'
import { sections } from './workspace-navigation.ts'
import type { Section } from './workspace-navigation.ts'
import { PreferencesPanel } from './preferences/PreferencesPanel.tsx'
import { useAppPreferences } from './preferences/use-app-preferences.ts'
import { useScreenWakeLock } from './preferences/use-screen-wake-lock.ts'
import { ImportShare, ShareCode } from './sharing/ShareDialogs.tsx'
import { formatCompanionSetup } from './sharing/setupLink.ts'
import { RxInspector } from './diagnostics/RxInspector.tsx'
import { cachedRadioLabel, openRadioStorage, radioKeyFromPublicKey } from './storage/index.ts'
import type { CachedRadio, RadioKey } from './storage/index.ts'
import { conversations, unreadReceipts } from './chats/model.ts'
import { messageAlert, pageFocused, playChime } from './chats/notification.ts'
import { TraceWorkspace } from './paths/TraceWorkspace.tsx'
import type { MapPath } from './paths/model.ts'
import { contactPosition, contactRole } from './contacts/model.ts'

const session = new CompanionSession()
const cache = new SessionCache(session)
const messageSync = new MessageSync(session, undefined, () => {
  const status = cache.getSnapshot()
  return !status.error && status.pending === 0 && !status.saving
})
const directMessages = new DirectMessages(session)
const MapWorkspace = lazy(() => import('./map/MapWorkspace.tsx'))
const DeviceSettingsPanel = lazy(() => import('./preferences/DeviceSettingsPanel.tsx'))
const BackupPanel = lazy(() => import('./backup/BackupPanel.tsx'))
let startupRetention: Promise<number> | undefined

function applyStartupRetention() {
  startupRetention ??= (async () => {
    const storage = await openRadioStorage()
    try { return await storage.pruneChannelMessages(Date.now()) }
    finally { storage.close() }
  })()
  return startupRetention
}

function sectionFromHash(): Section {
  const hash = window.location.hash.slice(1).toLowerCase()
  if (hash === 'tools') return 'Map'
  return sections.find((section) => section.toLowerCase() === hash) ?? 'Chats'
}

function isMapSection(section: Section): section is 'Map' {
  return section === 'Map'
}

type StateMessageProps =
  | { kind: 'empty'; title: string; description: string }
  | { kind: 'loading'; title: string; description: string }
  | { kind: 'error'; title: string; description: string }

function StateMessage({ kind, title, description }: StateMessageProps) {
  return (
    <div
      className={`state-message state-message--${kind}`}
      role={kind === 'error' ? 'alert' : kind === 'loading' ? 'status' : undefined}
    >
      <span className="state-symbol" aria-hidden="true">
        {kind === 'error' ? '!' : kind === 'loading' ? '…' : '—'}
      </span>
      <h2>{title}</h2>
      <p>{description}</p>
    </div>
  )
}

function App() {
  const settings = useAppPreferences()
  const activeChat = useRef<{ key: RadioKey | null; id: string | null }>({ key: null, id: null })
  const [navigationRequest, setNavigationRequest] = useState<{ key: RadioKey; id: string; sequence: number } | null>(null)
  const [radioNavigation, setRadioNavigation] = useState<{
    key: RadioKey; section: 'Contacts' | 'Channels'; sequence: number; contactKey?: string
  } | null>(null)
  const navigationSequence = useRef(0)
  const [notificationPermission, setNotificationPermission] = useState<NotificationPermission | 'unsupported'>(
    () => typeof Notification === 'undefined' ? 'unsupported' : Notification.permission,
  )
  const [notificationError, setNotificationError] = useState('')
  const focusNotifications = useRef(false)
  const [capturing, setCapturing] = useState(false)
  const [diagnostic, setDiagnostic] = useState('Telemetry')
  const fullStorageNotified = useRef(new Set<string>())
  const setActiveChat = useCallback((key: RadioKey | null, id: string | null) => {
    activeChat.current = { key, id }
  }, [])
  const wake = useScreenWakeLock(settings.preferences.keepScreenOn)
  const [retention, setRetention] = useState<{ checking: boolean; removed: number; error: string | null }>({
    checking: true, removed: 0, error: null,
  })
  const [retentionDismissed, setRetentionDismissed] = useState(false)
  const [cachedRadios, setCachedRadios] = useState<CachedRadio[]>([])
  const [offlineChoice, setOfflineChoice] = useState<RadioKey | '' | null>(null)
  const [cacheRevision, setCacheRevision] = useState(0)
  const [terrainRequest, setTerrainRequest] = useState(() => window.location.hash.slice(1).toLowerCase() === 'tools' ? 1 : 0)
  const [{ activeSection, hasOpenedChats, hasOpenedMap, hasOpenedContacts, hasOpenedDiscovery, hasOpenedDiagnostics }, setNavigation] = useState(() => {
    const activeSection = sectionFromHash()
    return {
      activeSection,
      hasOpenedChats: activeSection === 'Chats' || activeSection === 'Channels',
      hasOpenedMap: isMapSection(activeSection), hasOpenedContacts: activeSection === 'Contacts',
      hasOpenedDiscovery: activeSection === 'Discovery',
      hasOpenedDiagnostics: activeSection === 'Diagnostics',
    }
  })
  const [discoveryMapRequest, setDiscoveryMapRequest] = useState(0)
  const [contactFocus, setContactFocus] = useState<{ position: Coordinates; terrain: boolean } | null>(null)
  const [sharePosition, setSharePosition] = useState<Coordinates | null>(null)
  const [displayPath, setDisplayPath] = useState<MapPath | null>(null)
  const [mapData, setMapData] = useState<MapNodeData>(() => ({ local: readSavedMapNodes(), public: [] }))
  const [mapTrace, setMapTrace] = useState<MapNode[]>([])
  const [mapTraceRequest, setMapTraceRequest] = useState(0)
  const [shareDialog, setShareDialog] = useState<{ kind: 'import' } | { kind: 'export'; link: string } | null>(null)
  const [setupError, setSetupError] = useState('')
  const mapVisible = isMapSection(activeSection)
  const snapshot = useSyncExternalStore(session.subscribe, session.getSnapshot)
  const cacheStatus = useSyncExternalStore(cache.subscribe, cache.getSnapshot)
  const messageStatus = useSyncExternalStore(messageSync.subscribe, messageSync.getSnapshot)
  const directStatus = useSyncExternalStore(directMessages.subscribe, directMessages.getSnapshot)
  const connectedKey = snapshot.device?.publicKey.toLowerCase()
  const inboxData = connectedKey && connectedKey !== directStatus.key && ['ready', 'syncing'].includes(snapshot.phase)
    ? (messageStatus.key === connectedKey ? messageStatus.data : null)
    : directStatus.data
  const unreadCount = useMemo(() => {
    if (!inboxData) return 0
    const read = new Set(inboxData.readMessages)
    return conversations(inboxData).reduce((sum, chat) => sum + unreadReceipts(chat.messages, read).length, 0)
  }, [inboxData])
  useEffect(() => {
    document.title = unreadCount ? `(${unreadCount}) Packet Pigeon` : 'Packet Pigeon'
  }, [unreadCount])
  function revealNotifications() {
    focusNotifications.current = false
    const panel = document.getElementById('notifications')
    panel?.focus()
    panel?.scrollIntoView({ block: 'center' })
  }
  useEffect(() => {
    if (focusNotifications.current && activeSection === 'Settings') revealNotifications()
  }, [activeSection])
  const discoveryConnected = snapshot.phase === 'syncing' || snapshot.phase === 'ready'
  const lastSessionKey = snapshot.device ? radioKeyFromPublicKey(snapshot.device.publicKey) : null
  const offlineRadioKey: RadioKey | null = offlineChoice === null ? lastSessionKey : offlineChoice || null
  const discovery = useRadioDiscoveries(snapshot.device?.publicKey, discoveryConnected, offlineRadioKey,
    hasOpenedChats || hasOpenedDiscovery || hasOpenedMap || hasOpenedDiagnostics || hasOpenedContacts, cacheStatus.saving)
  const clearRadioNavigation = useCallback(() => setRadioNavigation(null), [])
  const navigateRadioAlert = useCallback((key: RadioKey, section: 'Chats' | 'Discovery' | 'Contacts' | 'Channels', id?: string) => {
    const current = session.getSnapshot()
    if (['choosing', 'opening', 'handshake', 'reconnecting', 'closing'].includes(current.phase)
      || (['ready', 'syncing'].includes(current.phase) && current.device?.publicKey.toLowerCase() !== key)) {
      setNotificationError('The alert belongs to a different radio or a connection is changing. Disconnect or finish connecting, then open the alert again.')
      window.focus()
      return false
    }
    setNotificationError('')
    const sequence = ++navigationSequence.current
    setOfflineChoice(key)
    if (section === 'Chats' && id) setNavigationRequest({ key, id, sequence })
    if (section === 'Contacts' || section === 'Channels') setRadioNavigation({ key, section, sequence })
    window.location.hash = section.toLowerCase()
    window.focus()
    return true
  }, [])
  const radioContacts = useMemo(() => snapshot.contacts.map(storedContact), [snapshot.contacts])
  const savedContactKeys = useMemo(() => new Set(radioContacts.map(({ publicKey }) => publicKey.toLowerCase())), [radioContacts])
  const adverts = useMemo(() => discoveryEntries(discovery.data,
    discoveryConnected && snapshot.progress?.stage !== 'contacts' ? radioContacts : undefined),
  [discovery.data, discoveryConnected, radioContacts, snapshot.progress?.stage])
  const radioNodes = useMemo(() => [...mapRadioContacts(snapshot.contacts), ...discoveryMapNodes(adverts)],
    [snapshot.contacts, adverts])
  const discoveredHops = useMemo(() => discoveryPathNodes(adverts), [adverts])
  const pathNodes = useMemo(() => [
    ...radioContacts.map(({ publicKey, name, details }) => ({
      publicKey, name, position: contactPosition(details), role: contactRole(details?.type),
    })),
    ...(discovery.key === snapshot.device?.publicKey ? discoveredHops : []),
  ], [discoveredHops, discovery.key, radioContacts, snapshot.device?.publicKey])
  const mapPathNodes = useMemo(() => [...mapData.local, ...mapData.public], [mapData])
  const knownPathNodes = useMemo(() => [...pathNodes, ...mapPathNodes], [pathNodes, mapPathNodes])
  const usbSupport = getWebSerialSupport()
  const bluetoothSupport = getWebBluetoothSupport()
  const [lanAvailable, setLanAvailable] = useState(false)
  const busy = snapshot.phase === 'choosing' || snapshot.phase === 'closing'
  const canDisconnect = ['opening', 'handshake', 'syncing', 'ready', 'reconnecting'].includes(snapshot.phase)
  const controlsDisabled = busy || snapshot.error?.code === 'cleanup-failed'
  const connection = {
    idle: 'Disconnected',
    choosing: 'Choosing device',
    opening: 'Opening connection',
    handshake: 'Identifying radio',
    syncing: 'Connected',
    ready: snapshot.transport === 'lan' ? 'Connected over local network' : 'Connected',
    reconnecting: 'Reconnecting',
    closing: 'Disconnecting',
    error: 'Error',
  }[snapshot.phase]
  const progress = snapshot.progress
  const radioSyncStatus = progress
    ? `${progress.stage}: ${progress.completed}${progress.total === null ? '' : ` / ${progress.total}`}`
    : snapshot.phase === 'syncing' ? 'Syncing' : null
  const receiptSyncStatus = messageStatus.syncing ? `messages: ${messageStatus.receiptsSaved} saved`
    : messageStatus.pending || messageStatus.error ? 'Needs attention' : null
  const syncStatus = [radioSyncStatus, receiptSyncStatus].filter(Boolean).join(' · ')
  const cacheDetail = cacheStatus.error ? 'Cache needs attention' : cacheStatus.pending ? `Saving ${cacheStatus.pending} update(s)` : null
  const chatView = activeSection === 'Chats' || activeSection === 'Channels'

  useEffect(() => messageSync.startAutomaticSync(cache.subscribe), [])
  useEffect(() => { void session.restore() }, [])

  useEffect(() => {
    const flushWhenHidden = () => {
      if (document.visibilityState === 'hidden') directMessages.flushDrafts()
    }
    document.addEventListener('visibilitychange', flushWhenHidden)
    window.addEventListener('pagehide', directMessages.flushDrafts)
    return () => {
      document.removeEventListener('visibilitychange', flushWhenHidden)
      window.removeEventListener('pagehide', directMessages.flushDrafts)
    }
  }, [])

  useEffect(() => messageSync.subscribeToSavedReceipts((key) => {
    if (directMessages.getSnapshot().key === key) void directMessages.load(key)
  }), [])

  useEffect(() => {
    if (!import.meta.env.PROD) return
    const probe = new AbortController()
    void detectLanBridge(probe.signal).then((available) => {
      if (!probe.signal.aborted) setLanAvailable(available)
    })
    return () => probe.abort()
  }, [])

  useEffect(() => {
    const refresh = () => setNotificationPermission(typeof Notification === 'undefined' ? 'unsupported' : Notification.permission)
    window.addEventListener('focus', refresh)
    return () => window.removeEventListener('focus', refresh)
  }, [])

  useEffect(() => messageSync.subscribeToSavedReceipts((key, message, data) => {
    if (!settings.preferences.syncedMessageAlerts || typeof Notification === 'undefined'
      || Notification.permission !== 'granted') return
    const alert = messageAlert(data, message, snapshot.device?.publicKey.toLowerCase() === key ? snapshot.device.name : '')
    if (!alert || (pageFocused()
      && activeChat.current.key === key && activeChat.current.id === alert.conversationId)) return
    try {
      const notification = new Notification(`Packet Pigeon: ${alert.title}`, { body: settings.preferences.notificationPreviews ? message.text : 'New message',
        silent: true, tag: `packet-pigeon:${key}:${message.id}` })
      playChime(settings.preferences.alertVolume)
      notification.onclick = () => {
        if (navigateRadioAlert(key, 'Chats', alert.conversationId)) notification.close()
      }
    } catch (error) {
      setNotificationError(error instanceof Error ? `Could not show browser notification: ${error.message}` : 'Could not show browser notification.')
    }
  }), [settings.preferences.syncedMessageAlerts, settings.preferences.notificationPreviews, settings.preferences.alertVolume, snapshot.device, navigateRadioAlert])

  useEffect(() => cache.subscribeToDiscoveries((key, discovery) => {
    if (!settings.preferences.discoveredContactAlerts || typeof Notification === 'undefined'
      || Notification.permission !== 'granted') return
    try {
      const notification = new Notification('Packet Pigeon: New discovered contact', {
        body: discovery.name || discovery.publicKey.slice(0, 12),
        tag: `packet-pigeon:discovery:${key}:${discovery.publicKey}`,
      })
      notification.onclick = () => {
        if (navigateRadioAlert(key, 'Discovery')) notification.close()
      }
    } catch (error) {
      setNotificationError(error instanceof Error ? `Could not show browser notification: ${error.message}` : 'Could not show browser notification.')
    }
  }), [settings.preferences.discoveredContactAlerts, navigateRadioAlert])

  useEffect(() => {
    if (snapshot.phase !== 'ready' || !snapshot.device) return
    const key = radioKeyFromPublicKey(snapshot.device.publicKey)
    const capacities = [
      ['contacts', snapshot.contacts.length, snapshot.device.capabilities.maxContacts],
      ['channels', snapshot.channels.length, snapshot.device.capabilities.maxChannels],
    ] as const
    for (const [kind, count, limit] of capacities) {
      const id = `${key}:${kind}`
      if (!limit || count < limit) {
        fullStorageNotified.current.delete(id)
      } else if (settings.preferences.fullStorageAlerts && typeof Notification !== 'undefined'
        && Notification.permission === 'granted' && !fullStorageNotified.current.has(id)) {
        try {
          const notification = new Notification(`Packet Pigeon: Radio ${kind} full`, {
            body: `The connected radio reports ${count} of ${limit} ${kind} slots used.`,
            tag: `packet-pigeon:full:${id}`,
          })
          notification.onclick = () => {
            if (navigateRadioAlert(key, kind === 'contacts' ? 'Contacts' : 'Channels')) notification.close()
          }
          fullStorageNotified.current.add(id)
        } catch (error) {
          setNotificationError(error instanceof Error ? `Could not show browser notification: ${error.message}` : 'Could not show browser notification.')
        }
      }
    }
  }, [settings.preferences.fullStorageAlerts, snapshot, navigateRadioAlert])

  function testNotification() {
    try {
      new Notification('Packet Pigeon', { body: 'Test notification', silent: true })
      playChime(settings.preferences.alertVolume)
      setNotificationError('')
    } catch (error) {
      setNotificationError(String(error))
    }
  }

  function requestNotifications() {
    if (typeof Notification === 'undefined') return
    void Notification.requestPermission().then((permission) => {
      setNotificationPermission(permission)
      setNotificationError('')
    }, (error: unknown) => setNotificationError(error instanceof Error ? error.message : 'Could not request notification permission.'))
  }

  useEffect(() => {
    let active = true
    void applyStartupRetention().then(
      (removed) => { if (active) setRetention({ checking: false, removed, error: null }) },
      (error: unknown) => {
        if (active) setRetention({
          checking: false, removed: 0,
          error: error instanceof Error ? error.message : 'Could not apply channel retention.',
        })
      },
    )
    return () => { active = false }
  }, [])

  const activateSection = useCallback((activeSection: Section) => {
    setNavigation((previous) => {
      const hasOpenedChats = previous.hasOpenedChats || activeSection === 'Chats' || activeSection === 'Channels'
      const hasOpenedMap = previous.hasOpenedMap || isMapSection(activeSection)
      const hasOpenedContacts = previous.hasOpenedContacts || activeSection === 'Contacts'
      const hasOpenedDiscovery = previous.hasOpenedDiscovery || activeSection === 'Discovery'
      const hasOpenedDiagnostics = previous.hasOpenedDiagnostics || activeSection === 'Diagnostics'
      if (
        previous.activeSection === activeSection
        && previous.hasOpenedChats === hasOpenedChats
        && previous.hasOpenedMap === hasOpenedMap
        && previous.hasOpenedContacts === hasOpenedContacts
        && previous.hasOpenedDiscovery === hasOpenedDiscovery
        && previous.hasOpenedDiagnostics === hasOpenedDiagnostics
      ) return previous
      return {
        activeSection,
        hasOpenedChats,
        hasOpenedMap,
        hasOpenedContacts,
        hasOpenedDiscovery,
        hasOpenedDiagnostics,
      }
    })
  }, [])

  useEffect(() => {
    const updateSection = () => {
      const hash = window.location.hash.slice(1).toLowerCase()
      const activeSection = sectionFromHash()
      setShareDialog(null)
      setSetupError('')
      if (activeSection !== 'Map' || hash === 'tools') setDisplayPath(null)
      if (hash === 'tools') setTerrainRequest((value) => value + 1)
      activateSection(activeSection)
    }
    window.addEventListener('hashchange', updateSection)
    return () => window.removeEventListener('hashchange', updateSection)
  }, [activateSection])

  useEffect(() => {
    if (snapshot.device?.publicKey) void messageSync.load(snapshot.device.publicKey)
  }, [snapshot.device?.publicKey])

  useEffect(() => {
    let active = true
    async function loadRadios() {
      try {
        const storage = await openRadioStorage()
        try {
          const saved = await storage.listRadios()
          if (active) setCachedRadios(saved)
        } finally {
          storage.close()
        }
      } catch {
        // Individual panels surface storage read errors when opened.
      }
    }
    void loadRadios()
    return () => { active = false }
  }, [activeSection, snapshot.phase, cacheStatus.saving, messageStatus.syncing, cacheRevision])

  useEffect(() => {
    let listening = false
    const warn = (event: BeforeUnloadEvent) => {
      event.preventDefault()
    }
    const updateWarning = () => {
      const { syncing, pending: pendingSync } = messageSync.getSnapshot()
      const { activeId, pending } = directMessages.getSnapshot()
      const needed = syncing || pendingSync || activeId !== null || pending > 0
      if (needed === listening) return
      if (needed) window.addEventListener('beforeunload', warn)
      else window.removeEventListener('beforeunload', warn)
      listening = needed
    }
    const unsubscribeSync = messageSync.subscribe(updateWarning)
    const unsubscribeDirect = directMessages.subscribe(updateWarning)
    updateWarning()
    return () => {
      unsubscribeSync()
      unsubscribeDirect()
      window.removeEventListener('beforeunload', warn)
    }
  }, [])

  function showPathOnMap(path: MapPath) {
    setShareDialog(null)
    setSetupError('')
    setContactFocus(null)
    setDisplayPath({
      ...path,
      points: path.points.map((entry) => ({
        ...entry,
        position: entry.position ? { ...entry.position } : null,
      })),
    })
    activateSection('Map')
    window.location.hash = 'map'
  }

  if (retention.checking) return <div role="status">Applying channel retention…</div>

  const selectedOfflineRadio = offlineChoice
    ? cachedRadios.find(({ key }) => key === offlineChoice)
    : undefined

  return (
    <div className={`app-shell${chatView ? ' app-shell--chats' : activeSection === 'Contacts' ? ' app-shell--contacts' : ''}`}>
      <a
        className="skip-link"
        href="#main-content"
        onClick={(event) => {
          event.preventDefault()
          document.getElementById('main-content')?.focus()
        }}
      >
        Skip to content
      </a>

      <WorkspaceHeader unread={unreadCount} capturing={capturing}
        alertsEnabled={settings.preferences.syncedMessageAlerts && notificationPermission === 'granted'}
        onNotifications={() => {
          if (activeSection === 'Settings') revealNotifications()
          else focusNotifications.current = true
          settings.update('alertPromptDismissed', true)
          window.location.hash = 'settings'
        }}
        section={activeSection} connection={connection} connected={snapshot.phase === 'ready'}
        onSelectSection={() => setDisplayPath(null)}
        deviceLabel={canDisconnect && snapshot.device && snapshot.transport
          ? `${snapshot.device.name || 'Radio'} · ${transportName(snapshot.transport)}`
          : canDisconnect ? connection
            : selectedOfflineRadio ? `${cachedRadioLabel(selectedOfflineRadio)} · Offline` : 'Connect radio'}
        controls={<>
          <button type="button" disabled={controlsDisabled || (!canDisconnect && !usbSupport.supported)}
            onClick={() => void (canDisconnect ? session.disconnect() : session.connect())}>
            {canDisconnect ? 'Disconnect' : 'Connect USB'}
          </button>
          {!canDisconnect && <button type="button" disabled={controlsDisabled || !bluetoothSupport.supported}
            onClick={() => void session.connectBluetooth()}>Connect Bluetooth</button>}
          {!canDisconnect && lanAvailable && <button type="button" disabled={controlsDisabled}
            onClick={() => void session.connectLan()}>Connect local network</button>}
          {(snapshot.phase === 'ready' || messageStatus.pending) && <button type="button"
            disabled={messageStatus.syncing || (snapshot.phase !== 'ready' && !messageStatus.pending)}
            onClick={() => void messageSync.sync()}>
            {messageStatus.syncing ? 'Syncing messages…' : messageStatus.pending
              ? snapshot.phase === 'ready' ? 'Retry saving and sync' : 'Retry saving' : 'Sync messages'}
          </button>}
          {!canDisconnect && cachedRadios.length > 0 && <label>Cached radio
            <select value={offlineRadioKey ?? ''} onChange={(event) => {
              const key = cachedRadios.find(({ key }) => key === event.currentTarget.value)?.key
              setOfflineChoice(key ?? '')
              const menu = event.currentTarget.closest('details')
              if (menu) menu.open = false
            }}>
              <option value="">Select a saved radio</option>
              {cachedRadios.map((radio) => <option key={radio.key} value={radio.key}>{cachedRadioLabel(radio)}</option>)}
            </select>
          </label>}
          {!canDisconnect && !usbSupport.supported && <p role="status">{usbSupport.error.message}</p>}
          {!canDisconnect && !bluetoothSupport.supported && <p role="status">{bluetoothSupport.error.message}</p>}
        </>} />

      <main className="main-content" id="main-content" tabIndex={-1}>
        {snapshot.phase === 'ready' && !settings.preferences.alertPromptDismissed && !settings.preferences.syncedMessageAlerts
          && (notificationPermission === 'default' || notificationPermission === 'granted') &&
          <aside className="alert-invite">
            Get desktop alerts for new messages while Packet Pigeon is open?
            <button type="button" onClick={() => {
              settings.update('syncedMessageAlerts', true)
              if (notificationPermission === 'default') requestNotifications()
            }}>Enable alerts</button>
            <button type="button" onClick={() => settings.update('alertPromptDismissed', true)}>Not now</button>
          </aside>}
        {(snapshot.error || retention.error || (retention.removed > 0 && !retentionDismissed)
          || cacheStatus.error || messageStatus.error || messageStatus.saveFailed || directStatus.error
          || directStatus.cacheLoad.state === 'error' || notificationError) && (
          <div className="notices">
            {retention.error && <p role="alert">Channel retention could not finish: {retention.error} Check the radio cache and channel settings, then reload to retry.</p>}
            {retention.removed > 0 && !retentionDismissed && <div className="notice-dismissible" role="status">
              <p>Channel retention removed {retention.removed} cached message{retention.removed === 1 ? '' : 's'}.</p>
              <button type="button" onClick={() => setRetentionDismissed(true)}>Dismiss</button>
            </div>}
            {snapshot.error && <p role="alert">{snapshot.error.message}</p>}
            {messageStatus.error && <p role="alert">Message sync: {messageStatus.error}</p>}
            {notificationError && <p role="alert">{notificationError}</p>}
            {directStatus.error && (
              <div role="alert">
                <p>Messages: {directStatus.error}</p>
                {directStatus.pending > 0 && (
                  <button type="button" onClick={() => void directMessages.retrySaving()}>Retry saving message changes</button>
                )}
              </div>
            )}
            {directStatus.cacheLoad.state === 'error' && (
              <div role="alert">
                <p>Chats cache: {directStatus.cacheLoad.message}</p>
                {directStatus.key && <button type="button" onClick={() => {
                  if (directStatus.key) void directMessages.load(directStatus.key)
                }}>Retry chat cache</button>}
              </div>
            )}
            {messageStatus.saveFailed && (
              <div role="alert">
                <p>A received message is not saved. Keep this page open and retry saving. Radio ownership stays reserved until the receipt is saved.</p>
                <button type="button" disabled={messageStatus.syncing} onClick={() => void messageSync.sync()}>Retry saving</button>
              </div>
            )}
            {cacheStatus.error && (
              <div role="alert">
                <p>Cache error: {cacheStatus.error}</p>
                {cacheStatus.pending > 0 && (
                  <>
                    <p>{cacheStatus.pending} unsaved update(s) remain in memory. Keep this page open and retry.</p>
                    <button type="button" onClick={cache.retry}>Retry saving</button>
                  </>
                )}
              </div>
            )}
          </div>
        )}
        <div className="chat-slot" hidden={activeSection !== 'Chats'}>
          <ChatPanel snapshot={snapshot} offlineRadioKey={offlineRadioKey} messageSync={messageSync} messageStatus={messageStatus} nodeSession={session}
            direct={directMessages} status={directStatus} cacheSaving={cacheStatus.saving}
            active={activeSection === 'Chats'} preferences={settings.preferences} locale={settings.locale}
            mapPosition={sharePosition}
            observationSource={session}
            onContact={(key, contactKey) => {
              setRadioNavigation({ key, section: 'Contacts', contactKey, sequence: ++navigationSequence.current })
              window.location.hash = 'contacts'
            }}
            alertsEnabled={notificationPermission === 'granted' && settings.preferences.syncedMessageAlerts}
            navigationRequest={navigationRequest} onActiveConversation={setActiveChat}
            pathNodes={knownPathNodes} mapPathNodes={mapPathNodes} onPathMap={showPathOnMap}
            readChannelKey={(key, channel) => session.readChannelShareKey(key, channel.index, channel.name)} />
        </div>
        {hasOpenedDiagnostics && <div hidden={activeSection !== 'Diagnostics'}>
          <div className="section-pane">
            <div className="pane-heading"><h1>Diagnostics</h1></div>
            <nav className="diagnostic-nav" aria-label="Diagnostic tools">
              {['Telemetry', 'Path trace', 'Packet capture'].map((tool) =>
                <button type="button" key={tool} aria-pressed={diagnostic === tool} onClick={() => setDiagnostic(tool)}>
                  {tool}{tool === 'Packet capture' && capturing ? ' · Live' : ''}
                </button>)}
            </nav>
            <div hidden={diagnostic !== 'Telemetry'}>
              <OwnTelemetry active={activeSection === 'Diagnostics' && diagnostic === 'Telemetry'} snapshot={snapshot} session={session}
                radioBusy={messageStatus.syncing || directStatus.activeId !== null} />
            </div>
            <div hidden={diagnostic !== 'Path trace'}>
              <TraceWorkspace active={activeSection === 'Diagnostics' && diagnostic === 'Path trace'} snapshot={snapshot} session={session}
                nodes={knownPathNodes} mapSelection={mapTrace} mapRequest={mapTraceRequest} onMap={showPathOnMap} />
            </div>
            <div hidden={diagnostic !== 'Packet capture'}>
              <RxInspector onCapture={setCapturing} snapshot={snapshot} session={session} prefs={settings.preferences} locale={settings.locale}
                pathNodes={knownPathNodes} mapPathNodes={mapPathNodes} onMap={showPathOnMap} />
            </div>
          </div>
        </div>}
        {activeSection === 'Settings' && (
          <div className="section-pane">
            <div className="pane-heading"><h1>Settings</h1></div>
            <PreferencesPanel preferences={settings.preferences} saveFailed={settings.saveFailed} update={settings.update} wake={wake}
              notifications={{ permission: notificationPermission, error: notificationError, request: requestNotifications, test: testNotification }} />
            <Suspense fallback={null}>
              <DeviceSettingsPanel snapshot={snapshot} session={session}
                radioBusy={messageStatus.syncing || directStatus.activeId !== null} />
              <BackupPanel snapshot={snapshot} offlineRadioKey={offlineRadioKey} session={session} syncMessages={messageSync.syncForMaintenance}
                radioBusy={messageStatus.syncing || directStatus.activeId !== null}
                canPurge={!cacheStatus.saving && cacheStatus.pending === 0 && directStatus.pending === 0 && !messageStatus.pending}
                onCacheChanged={(key, purged) => {
                  if (purged) directMessages.forgetSessionDrafts(key)
                  if (directMessages.getSnapshot().key === key) void directMessages.load(key)
                  setCacheRevision((value) => value + 1)
                  discovery.refresh()
                }} />
            </Suspense>
            <section className="preferences" aria-label="Companion setup links">
              <h2>Companion setup links</h2>
              <div className="share-actions">
                <button type="button" onClick={() => setShareDialog({ kind: 'import' })}>Import link or QR code</button>
                <button type="button" disabled={snapshot.phase !== 'ready' || !snapshot.device?.radioParameters}
                  onClick={() => {
                    const device = snapshot.device
                    if (!device?.radioParameters) return
                    try {
                      setSetupError('')
                      const mode = device.capabilities.pathHashMode
                      setShareDialog({ kind: 'export', link: formatCompanionSetup(
                        'MeshCore companion radio preset', device.radioParameters, mode === null ? undefined : mode + 1,
                      ) })
                    } catch (error) {
                      setSetupError(error instanceof Error ? error.message : 'The radio preset could not be shared.')
                    }
                  }}>Share current radio preset</button>
              </div>
              {setupError && <p role="alert">{setupError}</p>}
            </section>
          </div>
        )}
        {activeSection === 'Channels' && (
          <div className="section-pane channels-section">
            <div className="pane-heading"><h1>Channels</h1></div>
            <ChannelsPanel snapshot={snapshot} offlineRadioKey={offlineRadioKey} session={session} cache={cache} cacheSaving={cacheStatus.saving} messageSyncing={messageStatus.syncing}
              conversation={{
                snapshot, messageSync, messageStatus, direct: directMessages, status: directStatus,
                cacheSaving: cacheStatus.saving, nodeSession: session, preferences: settings.preferences,
                locale: settings.locale, mapPosition: sharePosition, observationSource: session,
                pathNodes: knownPathNodes, mapPathNodes, onPathMap: showPathOnMap,
                onActiveConversation: setActiveChat,
                readChannelKey: (key, channel) => session.readChannelShareKey(key, channel.index, channel.name),
              }}
              radioNavigation={radioNavigation?.section === 'Channels' ? radioNavigation : null} onRadioNavigationHandled={clearRadioNavigation}
              onImport={() => setShareDialog({ kind: 'import' })}
              onBlockedSendersChanged={(key) => {
                if (directMessages.getSnapshot().key === key) void directMessages.load(key)
              }} />
          </div>
        )}
        {hasOpenedContacts && (
          <div className="contacts-slot" hidden={activeSection !== 'Contacts'}>
            <ContactsPanel onMessage={(key, contactKey) => navigateRadioAlert(key, 'Chats', 'direct:' + contactKey.toLowerCase())} snapshot={snapshot} offlineRadioKey={offlineRadioKey} session={session} messageSync={messageSync} cacheSaving={cacheStatus.saving}
              active={activeSection === 'Contacts'} messageStatus={directStatus}
              radioNavigation={radioNavigation?.section === 'Contacts' ? radioNavigation : null} onRadioNavigationHandled={clearRadioNavigation}
              messageSyncing={messageStatus.syncing} messageSending={directStatus.activeId !== null}
              onImport={() => setShareDialog({ kind: 'import' })}
              onShare={(link) => setShareDialog({ kind: 'export', link })}
              mapPathNodes={mapPathNodes} onPathMap={showPathOnMap}
              discoveredHops={discovery.data ? discoveredHops : undefined} discoveredRadio={discovery.key}
              onMap={(position, terrain) => {
                setShareDialog(null)
                setSetupError('')
                setDisplayPath(null)
                setContactFocus({ position: { ...position }, terrain })
                activateSection('Map')
                window.location.hash = 'map'
              }} />
          </div>
        )}
        {hasOpenedDiscovery && (
          <div hidden={activeSection !== 'Discovery'}>
            <div className="section-pane">
              <div className="pane-heading"><h1>Discovery</h1></div>
              <DiscoveryPanel view={discovery} entries={adverts} radioContacts={radioContacts}
                connected={discoveryConnected} ready={snapshot.phase === 'ready'}
                active={activeSection === 'Discovery'} firmware={snapshot.device?.capabilities.firmwareProtocolVersion ?? 0}
                mapPathNodes={mapPathNodes} onPathMap={showPathOnMap}
                pending={cacheStatus.pending}
                session={session} openMap={() => {
                  setShareDialog(null)
                  setSetupError('')
                  setDisplayPath(null)
                  setDiscoveryMapRequest((value) => value + 1)
                  activateSection('Map')
                  window.location.hash = 'map'
                }} />
            </div>
          </div>
        )}
        {hasOpenedMap && (
          <div hidden={!mapVisible}>
            <div className="section-pane">
              <div className="pane-heading">
                <h1>Map</h1>
              </div>
              <Suspense fallback={<StateMessage kind="loading" title="Loading map" description="Opening the map and terrain tools." />}>
                <MapWorkspace radioNodes={radioNodes} terrainRequest={terrainRequest}
                  mapData={mapData} setMapData={setMapData}
                  savedContactKeys={savedContactKeys}
                  onOpenContact={(contactKey) => {
                    if (!snapshot.device || !savedContactKeys.has(contactKey)) return
                    setRadioNavigation({ key: radioKeyFromPublicKey(snapshot.device.publicKey), contactKey,
                      section: 'Contacts', sequence: ++navigationSequence.current })
                    window.location.hash = 'contacts'
                  }}
                  contactFocus={contactFocus} discoveryRequest={discoveryMapRequest}
                  displayPath={displayPath} clearPath={() => setDisplayPath(null)}
                  traceSelection={mapTrace} changeTraceSelection={setMapTrace}
                  reviewTrace={() => {
                    setDiagnostic('Path trace')
                    setMapTraceRequest((value) => value + 1)
                    window.location.hash = 'diagnostics'
                  }}
                  onSharePosition={mapVisible ? (position) => {
                    setSharePosition(position)
                    window.location.hash = 'chats'
                  } : undefined} />
              </Suspense>
            </div>
          </div>
        )}
      </main>
      {shareDialog?.kind === 'import' && <ImportShare snapshot={snapshot} session={session} close={() => setShareDialog(null)} />}
      {shareDialog?.kind === 'export' && <ShareCode link={shareDialog.link} close={() => setShareDialog(null)} />}

      {(syncStatus || cacheDetail) && <footer className="status-bar" aria-label="Workspace status">
        {syncStatus && <strong role="status" aria-label="Sync status">{syncStatus}</strong>}
        {cacheDetail && <p>{cacheDetail}</p>}
      </footer>}
    </div>
  )
}

export default App
