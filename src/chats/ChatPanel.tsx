import { Fragment, lazy, Suspense, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import type { FormEvent, ReactNode } from 'react'
import { createPortal } from 'react-dom'
import type { DirectMessages, DirectStatus } from '../integration/direct-messages.ts'
import type { MessageSync } from '../integration/message-sync.ts'
import { ChannelObservations } from '../integration/channel-observations.ts'
import type { CapturedChannelObservation, ChannelObservationSource } from '../integration/channel-observations.ts'
import { clockFormatter } from '../preferences/appPreferences.ts'
import type { AppPreferences } from '../preferences/appPreferences.ts'
import type { CompanionSnapshot } from '../radio/companion-session.ts'
import { directTextBytes, maxDirectTextBytes } from '../radio/direct-message.ts'
import { channelTextBytes, channelTextLimit } from '../radio/channel-message.ts'
import { routeLabel } from '../radio/rx-packet.ts'
import { channelSender } from '../channels/senders.ts'
import { cachedRadioLabel, openRadioStorage, radioKeyFromPublicKey, validChannelScopeSettings } from '../storage/index.ts'
import type { CachedRadio, DirectSendOptions, RadioData, RadioKey, StoredChannel, StoredContact, StoredDiscovery, StoredMessage, StoredOutgoing } from '../storage/index.ts'
import type { Coordinates } from '../map/nodes.ts'
import { discoveryEntries, discoveryPathNodes } from '../discovery/model.ts'
import { ComposerTools } from '../sharing/ComposerTools.tsx'
import { ShareModal } from '../sharing/ShareDialogs.tsx'
import { contactShareLink } from '../sharing/meshcoreLinks.ts'
import { pageFocused } from './notification.ts'
import { conversations, correlateChannelObservations, matchingChannelReceipts, messageDay, messageTimelineTime, messageVisibility, nodeMessageSender, oldestUnreadReceipt, receiptHopCount, receiptPathDescription, searchMessages, unreadReceipts } from './model.ts'
import type { Conversation } from './model.ts'
import { ChatSearch } from './ChatSearch.tsx'
import type { NamedRegion } from '../radio/channel-scope.ts'
import { channelMentionNames, channelMentionQuery, channelMessageBody, channelReply, channelTextParts, insertChannelMention, isSelfMention, mentionableName } from './mentions.ts'
import type { ChannelTextPart } from './mentions.ts'
import { PathDetails } from '../paths/PathDetails.tsx'
import type { MapPath, PathNode } from '../paths/model.ts'
import { contactPosition } from '../contacts/model.ts'
import type { RemoteNodeLoginSession } from '../contacts/RemoteNodePanel.tsx'
import { canPostToRoom, maxRoomTextBytes } from '../radio/node-access.ts'
import { imageLinkParts } from './image-links.ts'
import type { ImageLinkPart } from './image-links.ts'
import { canReactTo } from './reactions.ts'
import { reactionEmojiSupport } from '../radio/reactions.ts'
import { ReactionControls, ReactionIcon, ReactionPicker } from './ReactionPicker.tsx'
import './chats.css'

const defaultOptions: DirectSendOptions = { directAttempts: 4, floodAttempts: 4 }
const RemoteNodeLogin = lazy(async () => ({ default: (await import('../contacts/RemoteNodePanel.tsx')).RemoteNodeLogin }))

type SearchTarget = { id: string }

type MessageContext = { id: string; trigger: HTMLElement; point?: { x: number; y: number }; channel: boolean }
type ReactionAnchor = { id: string; trigger: HTMLElement }
type MentionCaret = { value: string; start: number; end: number; highlighted?: string; dismissed?: boolean }

type Props = {
  snapshot: CompanionSnapshot
  messageSync: MessageSync
  messageStatus: ReturnType<MessageSync['getSnapshot']>
  direct: DirectMessages
  status: DirectStatus
  cacheSaving: boolean
  nodeSession: RemoteNodeLoginSession
  active: boolean
  preferences: AppPreferences
  locale: string
  readChannelKey?: (radioKey: RadioKey, channel: StoredChannel) => Promise<string>
  observationSource?: ChannelObservationSource
  pathNodes?: readonly PathNode[]
  mapPathNodes?: readonly PathNode[]
  onPathMap?: (path: MapPath) => void
  mapPosition?: Coordinates | null
  onContact?: (key: RadioKey, contactKey: string) => void
  alertsEnabled?: boolean
  navigationRequest?: { key: RadioKey; id: string; sequence: number } | null
  onActiveConversation?: (key: RadioKey | null, id: string | null) => void
}

function openRadioMenu() {
  const summary = document.querySelector<HTMLElement>('.connection-area summary')
  summary?.focus()
  summary?.click()
}

type ChatDisplay = {
  onContact?: Props['onContact']
  alertsEnabled?: boolean
  focusRequest?: number
  active: boolean
  preferences: AppPreferences
  read: ReadonlySet<string>
  formatTime: (date: Date) => string
  formatClock: (date: Date) => string
  formatDate: (date: Date) => string
  ownContact: string | null
  contacts: readonly StoredContact[]
  channels: readonly StoredChannel[]
  readChannelKey?: (channel: StoredChannel) => Promise<string>
  observationSource?: ChannelObservationSource
  canObserve: boolean
  nodeSession: RemoteNodeLoginSession
  nodeReady: boolean
  nodeBusy: boolean
  regionNames: NamedRegion[] | null
  pathNodes: readonly PathNode[]
  onPathMap?: (path: MapPath) => void
  mapPosition?: Coordinates | null
}

function radioDataPathNodes(data: RadioData | null | undefined): PathNode[] {
  if (!data) return []
  const customNames = new Map((data.contactPreferences ?? []).map((entry) => [entry.publicKey.toLowerCase(), entry.customName]))
  return [
    ...data.contacts.filter(({ details }) => details?.type === 2).map(({ publicKey, name, details }) => ({
      publicKey,
      name: customNames.get(publicKey.toLowerCase()) || name,
      position: contactPosition(details),
      role: 2 as const,
    })),
    ...discoveryPathNodes(discoveryEntries(data, data.contacts).filter((entry) => entry.role === 2)),
  ]
}

export function mergedChatPathNodes(
  data: RadioData,
  messageData: RadioData | null | undefined,
  live: RadioKey | null,
  radioKey: RadioKey,
  pathNodes: readonly PathNode[] | undefined,
  mapPathNodes: readonly PathNode[],
): PathNode[] {
  const repeaters = (nodes: readonly PathNode[]) => nodes.filter(({ role }) => role === 2)
  return [
    ...radioDataPathNodes(data),
    ...(live === radioKey && pathNodes ? repeaters(pathNodes) : []),
    ...(messageData && messageData !== data ? radioDataPathNodes(messageData) : []),
    ...repeaters(mapPathNodes),
  ]
}

function errorText(error: unknown) {
  return error instanceof Error ? error.message : 'The message action failed.'
}

function MessageContextActions({ context, onClose, children }: {
  context: MessageContext
  onClose: () => void
  children: ReactNode
}) {
  const menu = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const element = menu.current
    if (!element) return
    const place = () => {
      const bounds = element.getBoundingClientRect()
      const anchor = context.trigger.getBoundingClientRect()
      const padX = Math.min(8, Math.max(0, Math.floor((window.innerWidth - bounds.width) / 2)))
      const padY = Math.min(8, Math.max(0, Math.floor((window.innerHeight - bounds.height) / 2)))
      const x = context.point?.x ?? anchor.right - bounds.width
      let y = context.point?.y ?? anchor.bottom + 4
      if (!context.point && y + bounds.height > window.innerHeight - padY && anchor.top - bounds.height - 4 >= padY) {
        y = anchor.top - bounds.height - 4
      }
      element.style.left = `${Math.max(padX, Math.min(x, window.innerWidth - bounds.width - padX))}px`
      element.style.top = `${Math.max(padY, Math.min(y, window.innerHeight - bounds.height - padY))}px`
    }
    place()
    ;(element.querySelector<HTMLElement>('button:not(:disabled)') ?? element).focus({ preventScroll: true })
    const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(place) : null
    observer?.observe(element)
    if (context.point) return () => observer?.disconnect()
    window.addEventListener('scroll', place, true)
    return () => {
      observer?.disconnect()
      window.removeEventListener('scroll', place, true)
    }
  }, [context])
  useEffect(() => {
    function dismiss(event: PointerEvent) {
      if (!context.point && context.trigger.contains(event.target as Node)) return
      if (!menu.current?.contains(event.target as Node)) onClose()
    }
    function keydown(event: KeyboardEvent) {
      if (event.key === 'Escape') {
        event.preventDefault()
        if (context.trigger.isConnected) context.trigger.focus({ preventScroll: true })
        onClose()
      }
    }
    function scroll(event: Event) {
      if (context.point && !menu.current?.contains(event.target as Node)) onClose()
    }
    document.addEventListener('pointerdown', dismiss)
    document.addEventListener('keydown', keydown)
    window.addEventListener('resize', onClose)
    window.addEventListener('scroll', scroll, true)
    return () => {
      document.removeEventListener('pointerdown', dismiss)
      document.removeEventListener('keydown', keydown)
      window.removeEventListener('resize', onClose)
      window.removeEventListener('scroll', scroll, true)
    }
  }, [context, onClose])
  return createPortal(<div ref={menu} className="chat-context-actions" role="group" tabIndex={-1}
    aria-label={context.channel ? 'Channel message context actions' : 'Message actions'}
    onBlur={(event) => {
      const next = event.relatedTarget as Node | null
      if (next && !event.currentTarget.contains(next) && (context.point || next !== context.trigger)) onClose()
    }}>
    {children}
  </div>, document.body)
}

export function ChatPanel({ snapshot, messageSync, messageStatus, direct, status, cacheSaving, nodeSession,
  active, preferences, locale, readChannelKey, observationSource, mapPosition, navigationRequest, onActiveConversation, onContact, alertsEnabled,
  pathNodes, mapPathNodes = [], onPathMap }: Props) {
  const live = (snapshot.phase === 'ready' || snapshot.phase === 'syncing') && snapshot.device
    ? radioKeyFromPublicKey(snapshot.device.publicKey) : null
  const last = snapshot.device ? radioKeyFromPublicKey(snapshot.device.publicKey) : null
  const [offlineChoice, setOfflineChoice] = useState<RadioKey | '' | null>(null)
  const [keys, setKeys] = useState<CachedRadio[]>([])
  const [loadError, setLoadError] = useState('')
  const [selection, setSelection] = useState<{ key: RadioKey; id: string; searchTarget?: SearchTarget } | null>(null)
  const [unreadOnly, setUnreadOnly] = useState(false)
  const [inboxCollapsed, setInboxCollapsed] = useState(false)
  const radioKey = live ?? (offlineChoice === null ? last : offlineChoice || null)
  const data = status.key === radioKey ? status.data : null
  const cacheLoad = status.key === radioKey ? status.cacheLoad : null
  const canSync = snapshot.phase === 'ready'
  const items = useMemo(() => data && status.key ? conversations(data, direct.inMemoryDraftIds(status.key)) : [],
    [data, direct, status])
  const read = useMemo(() => new Set(data?.readMessages), [data?.readMessages])
  const formatTime = useMemo(() => clockFormatter(locale, preferences.clock).format, [locale, preferences.clock])
  const formatClock = useMemo(() => clockFormatter(locale, preferences.clock, false).format, [locale, preferences.clock])
  const formatDate = useMemo(() => new Intl.DateTimeFormat(locale, { dateStyle: 'medium' }).format, [locale])
  const listDate = useMemo(() => new Intl.DateTimeFormat(locale, { month: 'short', day: 'numeric' }).format, [locale])
  const inbox = items.filter((item) => item.messages.length || (radioKey && direct.draft(radioKey, item.id)))
  const radioSelection = selection?.key === radioKey ? selection : null
  const savedId = data?.preferences?.selectedConversationId
  const selected = (radioSelection ? items.find((item) => item.id === radioSelection.id) : undefined)
    ?? (savedId ? items.find((item) => item.id === savedId) : undefined)
    ?? inbox[0] ?? (items.length === 1 ? items[0] : undefined)
  const searchTarget = radioSelection?.id === selected?.id ? radioSelection?.searchTarget : undefined
  const regionNames: NamedRegion[] | null = data?.channelScopes !== undefined && !validChannelScopeSettings(data.channelScopes)
    ? null : [
      ...(data?.channelScopes ?? []).flatMap((setting) => !setting.paused && setting.scope.mode === 'region' ? [setting.scope] : []),
      ...(data?.regionTransportKeys ?? []).map(({ name, key }) => ({ mode: 'region' as const, name, key })),
    ]
  const ownContact = snapshot.device && last === radioKey
    ? contactShareLink(snapshot.device.name, snapshot.device.publicKey, snapshot.device.type) : null
  const chooseConversation = (id: string, messageId?: string) => {
    if (!radioKey) return
    setSelection({ key: radioKey, id, searchTarget: messageId ? { id: messageId } : undefined })
    setInboxCollapsed(true)
  }
  const syncControl = <button className="chat-sync" type="button" onClick={() => void messageSync.sync()}
    title="Messages sync automatically while connected. Select to recheck."
    disabled={messageStatus.syncing || (!canSync && !messageStatus.pending)}>
    {messageStatus.syncing ? 'Syncing messages…' : messageStatus.pending
      ? canSync ? 'Retry saving and sync' : 'Retry saving' : 'Sync messages'}
  </button>

  useEffect(() => {
    if (!navigationRequest) return
    setUnreadOnly(false)
    setInboxCollapsed(true)
    setOfflineChoice(navigationRequest.key)
    setSelection({ key: navigationRequest.key, id: navigationRequest.id })
  }, [navigationRequest])

  useLayoutEffect(() => {
    onActiveConversation?.(active ? radioKey : null, active ? selected?.id ?? null : null)
    return () => onActiveConversation?.(null, null)
  }, [active, radioKey, selected?.id, onActiveConversation])

  useEffect(() => {
    let active = true
    async function readKeys() {
      try {
        const storage = await openRadioStorage()
        try {
          const saved = await storage.listRadios()
          if (active) {
            setKeys(saved)
            setLoadError('')
          }
        } finally {
          storage.close()
        }
      } catch (error) {
        if (active) setLoadError(errorText(error))
      }
    }
    void readKeys()
    return () => { active = false }
  }, [active, live, cacheSaving, messageStatus.syncing])

  useEffect(() => {
    if (active && radioKey) void direct.load(radioKey)
  }, [active, radioKey, direct, cacheSaving, messageStatus.syncing])

  return (
    <div className="chats-layout chat-workspace">
      <section className="conversation-list" aria-labelledby="chats-heading" data-collapsed={Boolean(selected) && inboxCollapsed}>
        <div className="pane-heading">
          <h1 id="chats-heading">Chats</h1>
          {selected && <button className="chat-inbox-toggle" type="button" aria-expanded={!inboxCollapsed}
            aria-controls="chat-inbox" onClick={() => setInboxCollapsed(!inboxCollapsed)}>
            {inboxCollapsed ? 'Show chats' : 'Hide chats'}
          </button>}
          {radioKey && data && <NewChat items={items} onChoose={(id) => {
            setUnreadOnly(false)
            chooseConversation(id)
          }} />}
        </div>
        <div id="chat-inbox">
          {(!live || !selected || loadError) && <div className="message-controls">
            {!live && (
              <label className="chat-radio">Cached radio
                <select value={radioKey ?? ''} onChange={(event) => {
                  setOfflineChoice(keys.find(({ key }) => key === event.currentTarget.value)?.key ?? '')
                }}>
                  <option value="">Select a saved radio</option>
                  {keys.map((radio) => <option key={radio.key} value={radio.key}>{cachedRadioLabel(radio)}</option>)}
                </select>
              </label>
            )}
            {loadError && <p role="alert">{loadError}</p>}
            {!selected && syncControl}
          </div>}
          {radioKey && data && <>
            <ChatSearch key={radioKey} items={items} onOpen={chooseConversation} />
            <ConversationList items={inbox} selectedId={selected?.id} status={status} read={read} unreadOnly={unreadOnly}
              showPreviews={preferences.chatPreviews} formatDate={listDate} formatTime={formatTime}
              onUnreadOnlyChange={setUnreadOnly}
              onSelect={chooseConversation} />
          </>}
        </div>
      </section>
      {!radioKey ? (
        <section className="conversation-pane" aria-label="Conversation">
          <div className="state-message">
            <h2>Select a radio</h2>
            <button type="button" className="chat-sync" onClick={openRadioMenu}>Connect radio</button>
            <p>Connect a radio or select a saved radio to browse chats.</p>
          </div>
        </section>
      ) : cacheLoad?.state === 'error' && !data ? (
        <section className="conversation-pane" aria-label="Conversation">
          <div className="state-message" role="alert">
            <h2>Could not load cached chats</h2>
            <p>{cacheLoad.message}</p>
            <button type="button" onClick={() => void direct.load(radioKey)}>Retry loading chats</button>
          </div>
        </section>
      ) : !data && cacheLoad?.state === 'ready' ? (
        <section className="conversation-pane" aria-label="Conversation">
          <div className="state-message"><h2>No cached chats</h2><p>No cache is available for this radio.</p></div>
        </section>
      ) : !data ? (
        <section className="conversation-pane" aria-label="Conversation">
          <div className="state-message" role="status"><h2>Loading cached chats</h2></div>
        </section>
      ) : (
        <div className="chat-pane-container">
          {cacheLoad?.state === 'error' && <div className="chat-cache-error" role="alert">
            <p>Could not refresh cached chats: {cacheLoad.message} Showing previously loaded data.</p>
            <button type="button" onClick={() => void direct.load(radioKey)}>Retry loading chats</button>
          </div>}
          {data.reactionError && <p className="chat-cache-error" role="alert">{data.reactionError}</p>}
          {!reactionEmojiSupport && <p className="chat-cache-error" role="alert">
            This browser cannot segment emoji. Native and channel reaction recognition and sending are unavailable; wire text is preserved.
          </p>}
          <ConversationPane radioKey={radioKey} data={data} selected={selected} direct={direct} status={status}
            searchTarget={searchTarget} syncControl={syncControl}
            senderName={snapshot.phase === 'ready' && snapshot.device?.publicKey === radioKey ? snapshot.device.name : null}
            display={{
              active, preferences, read, formatTime, formatClock, formatDate, mapPosition, ownContact, onContact, alertsEnabled,
              focusRequest: navigationRequest?.key === radioKey && navigationRequest?.id === selected?.id ? navigationRequest?.sequence : undefined,
              nodeSession, nodeReady: Boolean(live && live === radioKey && canSync),
              nodeBusy: cacheSaving || messageStatus.syncing || messageStatus.pending || status.activeId !== null,
              contacts: data.contacts, channels: live ? snapshot.channels : data.channels,
              readChannelKey: canSync && live && readChannelKey ? (channel) => readChannelKey(live, channel) : undefined,
              observationSource, canObserve: Boolean(live && canSync), regionNames,
              pathNodes: mergedChatPathNodes(data, messageStatus.key === radioKey ? messageStatus.data : null,
                live, radioKey, pathNodes, mapPathNodes),
              onPathMap,
            }} />
        </div>
      )}
    </div>
  )
}

export type ChannelConversationProps = Omit<Props, 'navigationRequest'> & {
  radioKey: RadioKey
  channel: StoredChannel
}

export function ChannelConversation({ snapshot, messageSync, messageStatus, direct, status, cacheSaving,
  nodeSession, active, preferences, locale, readChannelKey, observationSource, pathNodes, mapPathNodes = [],
  onPathMap, mapPosition, radioKey, channel, onActiveConversation }: ChannelConversationProps) {
  const live = (snapshot.phase === 'ready' || snapshot.phase === 'syncing') && snapshot.device
    ? radioKeyFromPublicKey(snapshot.device.publicKey) : null
  const data = status.key === radioKey ? status.data : null
  const cacheLoad = status.key === radioKey ? status.cacheLoad : null
  const canSync = snapshot.phase === 'ready' && live === radioKey
  const formatTime = useMemo(() => clockFormatter(locale, preferences.clock).format, [locale, preferences.clock])
  const formatClock = useMemo(() => clockFormatter(locale, preferences.clock, false).format, [locale, preferences.clock])
  const formatDate = useMemo(() => new Intl.DateTimeFormat(locale, { dateStyle: 'medium' }).format, [locale])
  const read = useMemo(() => new Set(data?.readMessages), [data?.readMessages])
  const conversationData = useMemo(() => data ? {
    ...data,
    channels: [...data.channels.filter((entry) => entry.index !== channel.index), channel],
  } : null, [data, channel])
  const selected = useMemo(() => conversationData
    ? conversations(conversationData, direct.inMemoryDraftIds(radioKey)).find((item) =>
      item.id === `channel:${channel.index}`)
    : undefined, [conversationData, direct, radioKey, channel.index])
  const regionNames: NamedRegion[] | null = conversationData?.channelScopes !== undefined
    && !validChannelScopeSettings(conversationData.channelScopes)
    ? null : [
      ...(conversationData?.channelScopes ?? []).flatMap((setting) =>
        !setting.paused && setting.scope.mode === 'region' ? [setting.scope] : []),
      ...(conversationData?.regionTransportKeys ?? []).map(({ name, key }) => ({ mode: 'region' as const, name, key })),
    ]
  const ownContact = snapshot.device && live === radioKey
    ? contactShareLink(snapshot.device.name, snapshot.device.publicKey, snapshot.device.type) : null
  const syncControl = <button className="chat-sync" type="button" onClick={() => void messageSync.sync()}
    title="Messages sync automatically while connected. Select to recheck."
    disabled={messageStatus.syncing || (!canSync && !messageStatus.pending)}>
    {messageStatus.syncing ? 'Syncing messages…' : messageStatus.pending
      ? canSync ? 'Retry saving and sync' : 'Retry saving' : 'Sync messages'}
  </button>

  useEffect(() => {
    if (active) void direct.load(radioKey)
  }, [active, direct, radioKey, cacheSaving, messageStatus.syncing])

  useLayoutEffect(() => {
    onActiveConversation?.(active ? radioKey : null, active ? selected?.id ?? null : null)
    return () => onActiveConversation?.(null, null)
  }, [active, onActiveConversation, radioKey, selected?.id])

  if (!conversationData) {
    const loading = cacheLoad?.state === 'loading' || cacheLoad?.state === 'idle' || cacheLoad === null
    return <div className="channel-conversation chat-workspace">
      <section className="conversation-pane" aria-label={`Conversation with ${channel.name}`}>
        <div className="state-message" role={loading ? 'status' : 'alert'}>
          <h2>{loading ? 'Loading conversation' : cacheLoad?.state === 'error' ? 'Could not load conversation' : 'No cached conversation'}</h2>
          <p>{cacheLoad?.state === 'error' ? cacheLoad.message : 'Cached messages will appear here.'}</p>
          {cacheLoad?.state === 'error' && <button type="button" onClick={() => void direct.load(radioKey)}>Retry loading conversation</button>}
        </div>
      </section>
    </div>
  }

  return <div className="channel-conversation chat-workspace">
    <div className="chat-pane-container">
      {cacheLoad?.state === 'error' && <div className="chat-cache-error" role="alert">
        <p>Could not refresh the conversation: {cacheLoad.message} Showing previously loaded messages.</p>
        <button type="button" onClick={() => void direct.load(radioKey)}>Retry loading conversation</button>
      </div>}
      {conversationData.reactionError && <p className="chat-cache-error" role="alert">{conversationData.reactionError}</p>}
      {!reactionEmojiSupport && <p className="chat-cache-error" role="alert">
        This browser cannot segment emoji. Channel reaction recognition and sending are unavailable; wire text is preserved.
      </p>}
      <ConversationPane radioKey={radioKey} data={conversationData} selected={selected} direct={direct} status={status}
        syncControl={syncControl}
        senderName={snapshot.phase === 'ready' && snapshot.device?.publicKey === radioKey ? snapshot.device.name : null}
        display={{
          active, preferences, read, formatTime, formatClock, formatDate, mapPosition, ownContact,
          nodeSession, nodeReady: canSync,
          nodeBusy: cacheSaving || messageStatus.syncing || messageStatus.pending || status.activeId !== null,
          contacts: conversationData.contacts,
          channels: live === radioKey ? snapshot.channels : conversationData.channels,
          readChannelKey: canSync && readChannelKey ? (entry) => readChannelKey(radioKey, entry) : undefined,
          observationSource, canObserve: Boolean(live === radioKey && canSync),
          regionNames,
          pathNodes: mergedChatPathNodes(conversationData, messageStatus.key === radioKey ? messageStatus.data : null,
            live, radioKey, pathNodes, mapPathNodes),
          onPathMap,
        }} />
    </div>
  </div>
}

type WorkspaceProps = {
  radioKey: RadioKey
  data: RadioData
  direct: DirectMessages
  status: DirectStatus
  senderName: string | null
  display: ChatDisplay
  searchTarget?: SearchTarget
  syncControl: ReactNode
}

function NewChat({ items, onChoose }: { items: Conversation[]; onChoose: (id: string) => void }) {
  const destinations = items.filter((item) => item.recipient || item.channel || item.node?.type === 'sensor')
  return <label className="chat-new" title="New chat">
    <span aria-hidden="true">+ New chat</span>
    <select aria-label="New chat" value="" disabled={!destinations.length} onChange={(event) => {
      if (event.currentTarget.value) onChoose(event.currentTarget.value)
    }}>
      <option value="">Choose a contact or channel</option>
      {destinations.map((item) => <option key={item.id} value={item.id}>{item.title}</option>)}
    </select>
  </label>
}

function ConversationList({ items, selectedId, status, read, showPreviews, unreadOnly, onUnreadOnlyChange, onSelect, formatTime, formatDate }: {
  items: Conversation[]
  selectedId?: string
  status: DirectStatus
  read: ReadonlySet<string>
  showPreviews: boolean
  unreadOnly: boolean
  formatTime: ChatDisplay['formatTime']
  formatDate: ChatDisplay['formatDate']
  onUnreadOnlyChange: (value: boolean) => void
  onSelect: (id: string) => void
}) {
  const filtered = unreadOnly ? items.filter((item) => unreadReceipts(item.messages, read).length > 0) : items
  return (
    <nav aria-label="Conversations">
      <div className="chat-list-controls">
        <button type="button" aria-pressed={!unreadOnly} onClick={() => onUnreadOnlyChange(false)}>All</button>
        <button type="button" aria-label="Unread only" aria-pressed={unreadOnly} onClick={() => onUnreadOnlyChange(true)}>Unread</button>
      </div>
      {filtered.length ? (
        <ul className="chat-conversation-list">
          {filtered.map((item) => {
            const last = item.messages.findLast((message) => messageTimelineTime(message) !== null)
              ?? item.messages.at(-1)
            const unread = unreadReceipts(item.messages, read).length
            const recentTime = last ? messageTimelineTime(last) : null
            const date = recentTime !== null ? new Date(recentTime) : null
            return (
              <li key={item.id}>
                <button type="button" aria-current={selectedId === item.id ? 'page' : undefined}
                  onClick={() => onSelect(item.id)}>
                  <strong>{item.title}</strong>
                  {date && <time dateTime={date.toISOString()} title={formatTime(date)}>{formatDate(date)}</time>}
                  {showPreviews && <span>{last ? channelMessageBody(last) || 'Received entry' : 'Draft'}</span>}
                  {unread > 0 && <small>{unread} unread</small>}
                </button>
              </li>
            )
          })}
        </ul>
      ) : <p className="chat-empty-list">{unreadOnly ? 'No unread conversations.' : 'Use New chat to start a conversation.'}</p>}
      {status.activeId && <p className="chat-active" role="status">A message is in progress.</p>}
    </nav>
  )
}

function ConversationPane({ radioKey, data, selected, direct, status, senderName, display, searchTarget, syncControl }: WorkspaceProps & { selected?: Conversation }) {
  if (!selected) {
    return (
      <section className="conversation-pane" aria-label="Conversation">
        <div className="state-message"><h2>No conversations</h2><p>Choose New chat to start a conversation with a saved contact or channel.</p></div>
      </section>
    )
  }
  return <ConversationView key={`${radioKey}:${selected.id}`} conversation={selected}
    radioKey={radioKey} options={data.directSendOptions ?? defaultOptions} direct={direct} status={status}
    discoveries={data.discoveries}
    senderName={senderName} display={display} searchTarget={searchTarget} syncControl={syncControl}
    muted={data.mutedDirectConversations?.includes(selected.id.slice(0, 19)) ?? false} />
}

type ConversationProps = {
  conversation: Conversation
  discoveries?: readonly StoredDiscovery[]
  radioKey: RadioKey
  muted: boolean
  options: DirectSendOptions
  direct: DirectMessages
  status: DirectStatus
  senderName: string | null
  display: ChatDisplay
  searchTarget?: SearchTarget
  syncControl: ReactNode
}

function channelDeliveryLabel(send: NonNullable<StoredMessage['channelOutgoing']>) {
  if (send.status === 'sending') return 'Sending'
  if (send.status === 'uncertain') return 'Send status uncertain'
  if (send.heardRepeats === undefined) return 'Sent'
  return `${send.heardRepeats} ${send.heardRepeats === 1 ? 'repeat' : 'repeats'} heard`
}

function deliveryLabel(outgoing: StoredOutgoing) {
  const total = outgoing.options.directAttempts + outgoing.options.floodAttempts
  const progress = outgoing.attempt ? ` ${outgoing.attempt}/${total}` : ''
  if (outgoing.status === 'delivered') return 'Delivered'
  if (outgoing.status === 'failed') return `Failed${progress}`
  if (outgoing.status === 'sent') return `Sent${progress}`
  return `Sending${progress}`
}

function timestamp(value: number | null, format: ChatDisplay['formatTime'], full: ChatDisplay['formatTime']) {
  if (value === null || !Number.isFinite(value) || Math.abs(value) > 8.64e15) return null
  const date = new Date(value)
  return <time dateTime={date.toISOString()} title={full(date)}>{format(date)}</time>
}

const idleObservation = { phase: 'idle' as const, error: null, dropped: 0, evicted: 0, entries: [] }
const noSubscription = () => () => {}
const noObservation = () => idleObservation

function ConversationView({ conversation, discoveries, radioKey, options, direct, status, senderName, display, muted, searchTarget, syncControl }: ConversationProps) {
  const { active, preferences, read, formatTime, formatClock, formatDate, ownContact, contacts, channels, readChannelKey, mapPosition,
    observationSource, canObserve, regionNames, onPathMap, nodeSession, nodeReady, nodeBusy } = display
  const room = conversation.node?.type === 'room' ? conversation.node : undefined
  const roomCanPost = !room || canPostToRoom(nodeSession.getRemoteNodeAccess(radioKey, room.publicKey))
  const draft = direct.draft(radioKey, conversation.id)
  const [actionError, setActionError] = useState('')
  const [savingNotification, setSavingNotification] = useState(false)
  const [readError, setReadError] = useState('')
  const [hideRepeats, setHideRepeats] = useState(false)
  const [mentionName, setMentionName] = useState('')
  const [mentionCaret, setMentionCaret] = useState<MentionCaret | null>(null)
  const mentionListId = useId()
  const [search, setSearch] = useState('')
  const [previousSearchTarget, setPreviousSearchTarget] = useState(searchTarget)
  const [awayFromBottom, setAwayFromBottom] = useState(false)
  const [messageContext, setMessageContext] = useState<MessageContext | null>(null)
  const [reactionAnchor, setReactionAnchor] = useState<ReactionAnchor | null>(null)
  const [detailId, setDetailId] = useState<string | null>(null)
  const composer = useRef<HTMLTextAreaElement>(null)
  const mentionPicker = useRef<HTMLDetailsElement>(null)
  const composingMention = useRef(false)
  const messageList = useRef<HTMLOListElement>(null)
  const positioned = useRef(false)
  const following = useRef(true)
  const jumpedTo = useRef<SearchTarget>(undefined)
  const unreadBoundary = useRef<string | null>(null)
  const { repeats, visible } = useMemo(
    () => messageVisibility(conversation.messages, hideRepeats), [conversation.messages, hideRepeats],
  )
  const channelMatches = useMemo(() => matchingChannelReceipts(conversation.messages), [conversation.messages])
  const channelIndex = conversation.channel?.index
  const observer = useMemo(() => observationSource && channelIndex !== undefined
    ? new ChannelObservations(observationSource) : null, [observationSource, channelIndex])
  const observed = useSyncExternalStore(observer?.subscribe ?? noSubscription, observer?.getSnapshot ?? noObservation,
    observer?.getSnapshot ?? noObservation)
  useEffect(() => () => observer?.stop(), [observer])
  const correlations = useMemo(() => correlateChannelObservations(
    conversation.channel?.index ?? -1, conversation.messages, observed.entries,
  ), [conversation.channel, conversation.messages, observed.entries])
  const unread = useMemo(() => unreadReceipts(visible, read), [visible, read])
  if (searchTarget !== previousSearchTarget) {
    setPreviousSearchTarget(searchTarget)
    if (searchTarget) {
      setSearch('')
      if (repeats.has(searchTarget.id)) setHideRepeats(false)
    }
  }
  const shown = useMemo(() => searchMessages(visible, search), [visible, search])
  const contextMessage = messageContext && shown.find((message) => message.id === messageContext.id)
  const activeReactionMessage = reactionAnchor && shown.find((message) => message.id === reactionAnchor.id)
  const reactionDisabled = !reactionEmojiSupport || senderName === null || nodeBusy || status.pending > 0
  const reactionDisabledReason = !reactionEmojiSupport ? 'Emoji support unavailable.'
    : senderName === null ? 'Connect radio to react.' : 'Finish pending actions first.'
  const detailMessage = detailId && conversation.messages.find((message) => message.id === detailId)
  const bytes = new TextEncoder().encode(draft).length
  const isChannel = conversation.id.startsWith('channel:')
  const draftId = active ? 'chat-draft' : `chat-draft-${radioKey}-${conversation.id}`
  const byteCountId = `${draftId}-byte-count`
  const draftErrorId = `${draftId}-error`
  const mentionNames = useMemo(() => conversation.channel
    ? channelMentionNames(contacts, conversation.messages, conversation.channel.index, discoveries) : [],
  [contacts, conversation.channel, conversation.messages, discoveries])
  const selectedMention = mentionNames.includes(mentionName) ? mentionName : ''
  const mentionQuery = active && isChannel && mentionCaret?.value === draft && !mentionCaret.dismissed
    ? channelMentionQuery(draft, mentionCaret.start, mentionCaret.end) : null
  const mentionPrefix = mentionQuery?.text.toLocaleLowerCase()
  const suggestions = mentionPrefix === undefined ? []
    : mentionNames.filter((name) => name.toLocaleLowerCase().startsWith(mentionPrefix)).slice(0, 5)
  const highlight = Math.max(0, suggestions.findIndex((name) => name === mentionCaret?.highlighted))
  let limit: number | null = isChannel ? null : room ? maxRoomTextBytes : maxDirectTextBytes
  let invalid = ''
  try {
    if (isChannel && senderName !== null) {
      limit = channelTextLimit(senderName)
      if (draft) channelTextBytes(draft, senderName)
    } else if (!isChannel && draft) {
      if (room && bytes > maxRoomTextBytes) throw new Error(`Keep room posts within ${maxRoomTextBytes} UTF-8 bytes.`)
      directTextBytes(draft)
    }
  } catch (error) {
    invalid = errorText(error)
  }

  useLayoutEffect(() => {
    if (active && (preferences.composerAutofocus || display.focusRequest) && !searchTarget) composer.current?.focus({ preventScroll: true })
  }, [active, preferences.composerAutofocus, searchTarget, display.focusRequest])

  useLayoutEffect(() => {
    if (!active) {
      positioned.current = false
      unreadBoundary.current = null
      return
    }
    const list = messageList.current
    if (!list) return
    const findRow = (id: string) => Array.from(list.children).find(
      (element): element is HTMLLIElement => (element as HTMLElement).dataset.receiptId === id,
    )
    if (searchTarget && searchTarget !== jumpedTo.current) {
      jumpedTo.current = searchTarget
      const row = findRow(searchTarget.id)
      if (row) {
        positioned.current = true
        const scrolls = list.scrollHeight > list.clientHeight
        if (scrolls) list.scrollTop += row.getBoundingClientRect().top - list.getBoundingClientRect().top
        const bounds = row.getBoundingClientRect()
        if (bounds.top < 0 || bounds.bottom > window.innerHeight) row.scrollIntoView({ block: 'start' })
        row.focus({ preventScroll: true })
        const away = scrolls ? list.scrollHeight - list.scrollTop - list.clientHeight >= 60 : list.getBoundingClientRect().bottom > window.innerHeight
        following.current = !away
        setAwayFromBottom(away)
        return
      }
    }
    if (!positioned.current) {
      positioned.current = true
      const oldest = preferences.oldestUnread ? oldestUnreadReceipt(unread) : undefined
      const row = oldest && findRow(oldest.id)
      if (row) {
        if (list.scrollHeight > list.clientHeight) {
          list.scrollTop += row.getBoundingClientRect().top - list.getBoundingClientRect().top
        } else if (row.getBoundingClientRect().bottom > window.innerHeight) {
          row.scrollIntoView({ block: 'start' })
        }
        following.current = list.scrollHeight - list.scrollTop - list.clientHeight < 60
        setAwayFromBottom(!following.current)
      }
    }
    if (following.current) list.scrollTop = list.scrollHeight
  }, [active, shown, unread, preferences.oldestUnread, searchTarget])

  if (active && unreadBoundary.current === null && unread.length) {
    unreadBoundary.current = oldestUnreadReceipt(unread)?.id ?? null
  }

  useEffect(() => {
    const list = messageList.current
    if (!active || !unread.length || !list) return
    const ids = new Set(unread.map((message) => message.id))
    const observer = new IntersectionObserver((entries) => {
      if (!pageFocused()) return
      const seen: string[] = []
      for (const entry of entries) {
        const id = (entry.target as HTMLElement).dataset.receiptId
        if (entry.intersectionRatio >= 0.01 && id && ids.delete(id)) {
          observer.unobserve(entry.target)
          seen.push(id)
        }
      }
      if (seen.length) void direct.markRead(radioKey, seen).then(() => setReadError(''), () => {
        setReadError('Could not save the read status.')
      })
    }, { threshold: 0.01 })
    function observeVisibleTab() {
      observer.disconnect()
      if (!pageFocused() || !list) return
      for (const row of list.children) {
        const id = (row as HTMLElement).dataset.receiptId
        if (id && ids.has(id)) observer.observe(row)
      }
    }
    observeVisibleTab()
    window.addEventListener('focus', observeVisibleTab)
    window.addEventListener('blur', observeVisibleTab)
    document.addEventListener('visibilitychange', observeVisibleTab)
    return () => {
      window.removeEventListener('focus', observeVisibleTab)
      window.removeEventListener('blur', observeVisibleTab)
      document.removeEventListener('visibilitychange', observeVisibleTab)
      observer.disconnect()
    }
  }, [active, direct, radioKey, unread, shown])

  async function send(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!roomCanPost) return
    const text = draft
    setActionError('')
    try {
      if (conversation.channel) {
        await direct.sendChannel(radioKey, conversation.channel.index, conversation.channel.name, text, preferences.saveDrafts)
      } else if (conversation.recipient) {
        await direct.send(radioKey, conversation.recipient, text, options, preferences.saveDrafts)
      }
    } catch (error) {
      setActionError(errorText(error))
    }
  }

  async function retry(message: StoredMessage) {
    if (!roomCanPost) return
    setActionError('')
    try {
      await direct.retry(radioKey, message.id, options)
    } catch (error) {
      setActionError(errorText(error))
    }
  }

  async function copy(message: StoredMessage) {
    try {
      if (!navigator.clipboard?.writeText) throw new Error('Clipboard access is unavailable in this browser.')
      await navigator.clipboard.writeText(message.text)
      setActionError('')
    } catch (error) {
      setActionError(errorText(error))
    }
  }

  async function remove(message: StoredMessage) {
    if (!window.confirm('Delete this message from this browser? It cannot be removed from the radio or other devices.')) return
    try {
      await direct.deleteChannelMessage(radioKey, message.id)
      setActionError('')
    } catch (error) { setActionError(errorText(error)) }
  }

  async function block(name: string) {
    if (!window.confirm(`Hide messages from the name "${name}" on this radio? Names are not verified and can be impersonated.`)) return
    try {
      await direct.blockChannelSender(radioKey, name)
      setActionError('')
    } catch (error) { setActionError(errorText(error)) }
  }

  function reply(name: string, body: string) {
    updateDraft(channelReply(name, body, draft))
    setActionError('')
    composer.current?.focus()
  }

  function trackMentionCaret(input: HTMLTextAreaElement) {
    if (!active || !isChannel || composingMention.current) return
    const { value, selectionStart: start, selectionEnd: end } = input
    setMentionCaret((current) => current?.value === value && current.start === start && current.end === end
      ? current : { value, start, end })
  }

  function insertMention(name: string, range?: { start: number; end: number }) {
    const selectionStart = range?.start ?? composer.current?.selectionStart ?? draft.length
    const selectionEnd = range?.end ?? composer.current?.selectionEnd ?? selectionStart
    const result = insertChannelMention(draft, name, selectionStart, selectionEnd)
    setMentionCaret(null)
    updateDraft(result.text)
    setActionError('')
    if (mentionPicker.current) mentionPicker.current.open = false
    requestAnimationFrame(() => {
      composer.current?.focus()
      composer.current?.setSelectionRange(result.cursor, result.cursor)
    })
  }

  async function resend(message: StoredMessage) {
    if (!conversation.channel || !message.channelOutgoing
      || !window.confirm('Resend this message? The original may already have reached others. Live observations, when enabled, are best effort and do not confirm delivery.')) return
    await direct.sendChannel(radioKey, conversation.channel.index, conversation.channel.name, message.text, preferences.saveDrafts, true)
  }

  function messageActions(message: StoredMessage) {
    const sender = isChannel ? channelSender(message) : null
    const body = channelMessageBody(message)
    const canReact = !conversation.node && canReactTo(message)
    const closeContext = () => {
      if (messageContext?.trigger.isConnected) messageContext.trigger.focus({ preventScroll: true })
      setMessageContext(null)
    }
    const run = (action: () => void) => {
      closeContext()
      action()
    }
    return <>
      {canReact && <div className="chat-context-reactions">
        <ReactionControls
          disabled={reactionDisabled}
          disabledReason={reactionDisabledReason}
          error={status.error}
          onSend={(emoji) => direct.react(radioKey, message.id, emoji, options)}
          onSent={closeContext} />
      </div>}
      {message.text && <button type="button" onClick={() => run(() => void copy(message))}
        aria-label={`Copy message: ${message.text.slice(0, 40)}`}>Copy</button>}
      {conversation.channel && sender && mentionableName(sender)
        && <button type="button" onClick={() => run(() => reply(sender, body))} aria-label={`Reply to ${sender}`}>Reply</button>}
      {sender && <button type="button" onClick={() => run(() => void block(sender))} aria-label={`Block sender name ${sender}`}>Block</button>}
      {message.channelOutgoing && message.channelOutgoing.status !== 'sending'
        && conversation.channel?.name === message.channelOutgoing.channelName && (
          <button type="button" disabled={status.activeId !== null || status.pending > 0}
            aria-label={`Resend channel message: ${message.text.slice(0, 40)}`}
            onClick={() => run(() => void resend(message))}>Resend</button>
      )}
      <button type="button" onClick={() => run(() => setDetailId(message.id))}>Message details</button>
      {isChannel && <button type="button" disabled={message.channelOutgoing?.status === 'sending'}
        aria-label={`Delete channel message: ${message.text.slice(0, 40)}`} onClick={() => run(() => void remove(message))}>Delete</button>}
    </>
  }

  function updateDraft(text: string) {
    direct.editDraft(radioKey, conversation.id, text, preferences.saveDrafts)
  }

  function insertInDraft(text: string) {
    const next = draft ? `${draft}\n${text}` : text
    try {
      if (isChannel) channelTextBytes(next, senderName ?? '')
      else directTextBytes(next)
    } catch {
      return `The shared item and your draft must fit in ${limit ?? channelTextLimit('')} UTF-8 bytes${isChannel && senderName === null ? ' (connect to check the radio name)' : ''}. Shorten the draft or share the link separately.`
    }
    updateDraft(next)
    return null
  }

  return (
    <section className="conversation-pane" aria-label={`Conversation with ${conversation.title}`}>
      <header className="conversation-heading">
        <h2>{conversation.recipient && display.onContact
          ? <button className="chat-contact" type="button" title="View contact"
            onClick={() => display.onContact?.(radioKey, conversation.recipient!)}>{conversation.title}</button>
          : conversation.title}</h2>
        <input type="search" className="chat-search" aria-label="Search messages" placeholder="Search messages"
          value={search} onChange={(event) => setSearch(event.currentTarget.value)} />
        {isChannel && observer && (observed.phase === 'active' || observed.phase === 'starting'
          ? <button type="button" aria-label="Stop channel observation" onClick={() => observer.stop()}>Stop observing</button>
          : <button type="button" aria-label="Observe channel packets" disabled={!canObserve || !conversation.channel || regionNames === null}
            onClick={() => {
              if (conversation.channel && regionNames) void observer.start(radioKey, conversation.channel, regionNames)
            }}>Observe</button>)}
        {syncControl}
        {conversation.id.startsWith('direct:') && <details className="chat-options" onKeyDown={(event) => {
          if (event.key === 'Escape') {
            event.currentTarget.open = false
            event.currentTarget.querySelector('summary')?.focus()
          }
        }} onBlur={(event) => {
          if (!event.currentTarget.contains(event.relatedTarget)) event.currentTarget.open = false
        }}>
          <summary aria-label="Conversation options" title="Conversation options">•••</summary>
          <div>
            <label className="chat-alert-select">Alerts
              <select aria-label={`Browser alerts for ${conversation.title}`} value={muted ? 'muted' : 'all'}
                disabled={savingNotification} onChange={(event) => {
                  const muted = event.currentTarget.value === 'muted'
                  setSavingNotification(true)
                  void (async () => {
                    try {
                      const storage = await openRadioStorage()
                      try { await storage.update(radioKey, { directNotification: { conversationId: conversation.id, muted } }) }
                      finally { storage.close() }
                      await direct.load(radioKey)
                      setActionError('')
                    } catch (error) {
                      setActionError(errorText(error))
                    } finally { setSavingNotification(false) }
                  })()
                }}>
                <option value="all">All messages</option><option value="muted">Muted</option>
              </select>
            </label>
            {conversation.recipient && <RetrySettings key={radioKey} radioKey={radioKey} current={options} direct={direct} />}
          {display.alertsEnabled === false && <small>Desktop alerts are off. Use the bell to enable them.</small>}
          </div>
        </details>}
      </header>
      {room && <Suspense fallback={null}>
        <RemoteNodeLogin session={nodeSession} radioKey={radioKey} nodeKey={room.publicKey} type={3}
          active={active} ready={nodeReady} busy={nodeBusy} />
      </Suspense>}
      {isChannel && observer && (regionNames === null || observed.error || observed.phase === 'starting'
        || observed.dropped > 0 || observed.evicted > 0) && <div className="chat-observation">
        {regionNames === null && <p role="alert">Saved channel scopes are invalid; reset them in Channels before observing.</p>}
        {observed.error && <p role="alert">{observed.error}</p>}
        {observed.phase === 'starting' && <p role="status">Starting channel observation…</p>}
        {observed.phase === 'active' && (observed.dropped > 0 || observed.evicted > 0) && <p role="status">
          {observed.dropped > 0 && `${observed.dropped} packets skipped. `}
          {observed.evicted > 0 && `${observed.evicted} older observations discarded.`}</p>}
      </div>}
      {repeats.size > 0 && (
        <label className="chat-repeat-filter">
          <input type="checkbox" checked={hideRepeats} onChange={(event) => setHideRepeats(event.currentTarget.checked)} />
          <span>Hide {repeats.size} possible repeat{repeats.size === 1 ? '' : 's'}</span>
        </label>
      )}
      {conversation.messages.length ? (
        <ol className="chat-message-list" ref={messageList} onScroll={(event) => {
          const element = event.currentTarget
          following.current = element.scrollHeight - element.scrollTop - element.clientHeight < 60
          setAwayFromBottom(!following.current)
        }}>
          {shown.map((message, index) => {
            const outgoing = message.outgoing || message.channelOutgoing
            const channelSend = message.channelOutgoing
            const timelineTime = messageTimelineTime(message)
            const time = timestamp(timelineTime, formatClock, formatTime)
            const hops = preferences.pathMetadata && message.receipt
              ? receiptHopCount(message.receipt.pathLength) : null
            const day = messageDay(timelineTime)
            const previousDay = index ? messageDay(messageTimelineTime(shown[index - 1])) : undefined
            return (
              <Fragment key={message.id}>
                {day !== previousDay && <li className="chat-divider">
                  {timelineTime === null ? 'Unknown date' : formatDate(new Date(timelineTime))}
                </li>}
                {message.id === unreadBoundary.current && <li className="chat-divider chat-divider--unread">New messages</li>}
                <li data-receipt-id={message.id} tabIndex={-1}
                  onContextMenu={(event) => {
                    if ((event.target as Element).closest('button, a, input, select, textarea, summary')
                      || window.getSelection()?.isCollapsed === false) return
                    event.preventDefault()
                    setReactionAnchor(null)
                    setMessageContext({ id: message.id, point: { x: event.clientX, y: event.clientY },
                      trigger: event.currentTarget, channel: isChannel })
                  }}
                  className={outgoing ? 'chat-message chat-message--outgoing' : 'chat-message'}>
                  <div className="chat-bubble">
                    {!outgoing && <strong className="chat-sender">{isChannel ? channelSender(message) ?? 'Unknown sender'
                      : nodeMessageSender(conversation, message, contacts)}</strong>}
                    {message.reaction ? <>
                      <p>Reaction {message.reaction.parsed.emoji}</p>
                      {message.reaction.state !== 'matched' && <p className="chat-reaction-state">
                        {message.reaction.state === 'ambiguous' ? 'Ambiguous reaction; not counted.'
                          : message.reaction.state === 'unavailable' ? 'Reaction matching unavailable.'
                            : 'Unmatched reaction; retained for later matching.'}
                      </p>}
                    </> : message.text && <MessageText text={channelMessageBody(message)} channel={isChannel} ownName={senderName} />}
                    {message.reactions?.length ? <div className="chat-reaction-summary" role="group" aria-label="Message reactions">
                      {message.reactions.map(({ emoji, count, senders }) => <details key={emoji} title={senders.join(', ')}>
                        <summary aria-label={`${emoji}: ${count} reaction${count === 1 ? '' : 's'}`}>{emoji} {count}</summary>
                        <p>{senders.join(', ')}</p>
                      </details>)}
                    </div> : null}
                    {message.receipt?.kind === 'channel-data' && <p>Channel data</p>}
                    {message.conversationId === 'unsupported' && <p>Unrecognized response</p>}
                    {!message.text && !message.receipt && !message.rawHex && <p>Empty message</p>}
                    {(time || outgoing || hops !== null) && <div className="chat-message-footer">
                      {time}
                      {hops !== null && <span>{hops} {hops === 1 ? 'hop' : 'hops'}</span>}
                      {message.outgoing && <span className={message.outgoing.status === 'failed' ? 'chat-failed' : undefined}>
                        {deliveryLabel(message.outgoing)}
                      </span>}
                      {channelSend && <span className={channelSend.status === 'uncertain' ? 'chat-failed' : undefined}
                        title={channelSend.status === 'accepted' ? 'Rebroadcasts heard by your radio in the first two minutes. Delivery is unconfirmed.' : undefined}>
                        {channelDeliveryLabel(channelSend)}
                      </span>}
                    </div>}
                    {message.outgoing && (message.outgoing.status === 'failed' || status.activeId === message.id) && (
                      <div className="chat-delivery">
                        {message.outgoing.status === 'failed' && (
                          <button type="button" disabled={!roomCanPost || status.activeId !== null || status.pending > 0}
                            aria-label={`Retry message: ${message.text.slice(0, 40)}`} onClick={() => void retry(message)}>Retry</button>
                        )}
                        {status.activeId === message.id && (
                          <button type="button" disabled={status.cancelling} onClick={direct.cancel}>
                            {status.cancelling ? 'Cancelling…' : 'Cancel sending'}
                          </button>
                        )}
                      </div>
                    )}
                  </div>
                  <div className="chat-message-actions">
                    {!conversation.node && canReactTo(message) && (
                      <button className="chat-message-menu chat-message-react" type="button"
                        disabled={reactionDisabled}
                        title={reactionDisabled ? reactionDisabledReason : 'Add reaction'}
                        aria-label={`React to message: ${channelMessageBody(message).slice(0, 40)}`}
                        aria-haspopup="dialog"
                        aria-expanded={reactionAnchor?.id === message.id}
                        onClick={(event) => {
                          const trigger = event.currentTarget
                          setMessageContext(null)
                          setReactionAnchor((current) => current?.id === message.id ? null : { id: message.id, trigger })
                        }}>
                        <ReactionIcon />
                      </button>
                    )}
                    <button className="chat-message-menu" type="button" aria-label="Message actions"
                      aria-expanded={messageContext?.id === message.id && !messageContext.point} onClick={(event) => {
                        const trigger = event.currentTarget
                        setReactionAnchor(null)
                        if (messageContext?.trigger === trigger) setMessageContext(null)
                        else setMessageContext({ id: message.id, trigger, channel: isChannel })
                      }}>⋯</button>
                  </div>
                </li>
              </Fragment>
            )
          })}
          {!shown.length && <li className="chat-divider">No matching messages.</li>}
        </ol>
      ) : <div className="state-message"><h2>No messages yet</h2></div>}
      {messageContext && contextMessage && <MessageContextActions context={messageContext} onClose={() => setMessageContext(null)}>
        {messageActions(contextMessage)}
      </MessageContextActions>}
      {reactionAnchor && activeReactionMessage && !conversation.node && canReactTo(activeReactionMessage) && (
        <ReactionPicker
          trigger={reactionAnchor.trigger}
          disabled={reactionDisabled}
          disabledReason={reactionDisabledReason}
          error={status.error}
          onClose={() => setReactionAnchor(null)}
          onSend={(emoji) => direct.react(radioKey, activeReactionMessage.id, emoji, options)} />
      )}
      {active && detailMessage && <ShareModal title="Message details" close={() => setDetailId(null)}>
        <MessageDetails message={detailMessage}
          matches={channelMatches.get(detailMessage.id)}
          correlation={correlations.get(detailMessage.id)} display={display}
          onPathMap={onPathMap && ((path) => { setDetailId(null); onPathMap(path) })} />
      </ShareModal>}
      {conversation.messages.length > 0 && awayFromBottom && <button className="chat-jump" type="button" onClick={() => {
        const list = messageList.current
        if (!list) return
        following.current = true
        list.scrollTop = list.scrollHeight
        if (list.getBoundingClientRect().bottom > window.innerHeight) list.lastElementChild?.scrollIntoView({ block: 'end' })
        setAwayFromBottom(false)
      }}>Jump to bottom</button>}
      {readError && <p className="chat-action-error" role="alert">{readError}</p>}
      {actionError && <p className="chat-action-error" role="alert">{actionError}</p>}
      {(isChannel || conversation.id.startsWith('direct:')) && (conversation.node?.type !== 'sensor' || draft !== '') && (
        <form className="chat-composer" onSubmit={(event) => void send(event)}>
          {!nodeReady && <p className="offline-draft">Offline · Connect the selected radio before sending.
            {' '}<button type="button" onClick={openRadioMenu}>Connect to send</button></p>}
          <div className="chat-compose-field">
            {active && <ComposerTools ownContact={ownContact} contacts={contacts} channels={channels}
              readChannelKey={readChannelKey} mapPosition={mapPosition} insert={insertInDraft} />}
            {isChannel && <details className="chat-mention-picker" ref={mentionPicker}>
              <summary aria-label="Mention a name" title="Mention a name">@</summary>
              <div className="chat-tool-panel">
                {mentionNames.length ? <div className="chat-mention-choice">
                  <label>Name to mention
                    <select value={selectedMention} onChange={(event) => setMentionName(event.currentTarget.value)}>
                      <option value="">Select a name</option>
                      {mentionNames.map((name) => <option key={name} value={name}>{name}</option>)}
                    </select>
                  </label>
                  <button type="button" disabled={!selectedMention} onClick={() => insertMention(selectedMention)}>Insert mention</button>
                </div> : <p>No names available. Type <code>@[name]</code> to mention someone.</p>}
              </div>
            </details>}
            <textarea id={draftId} ref={composer} rows={1} value={draft} aria-label="Message"
              placeholder={`Message ${conversation.title}`}
              aria-describedby={draft ? `${byteCountId} ${draftErrorId}` : draftErrorId}
              aria-autocomplete={isChannel ? 'list' : undefined}
              aria-controls={suggestions.length ? mentionListId : undefined}
              aria-activedescendant={suggestions.length ? `${mentionListId}-${highlight}` : undefined}
              onFocus={(event) => trackMentionCaret(event.currentTarget)}
              onBlur={() => {
                direct.flushDraft(radioKey, conversation.id)
                composingMention.current = false
                setMentionCaret(null)
              }}
              onSelect={(event) => trackMentionCaret(event.currentTarget)}
              onCompositionStart={() => {
                composingMention.current = true
                setMentionCaret(null)
              }}
              onCompositionEnd={(event) => {
                composingMention.current = false
                trackMentionCaret(event.currentTarget)
              }}
              onChange={(event) => {
                updateDraft(event.currentTarget.value)
                trackMentionCaret(event.currentTarget)
              }} onKeyDown={(event) => {
                if (event.nativeEvent.isComposing || composingMention.current) return
                if (suggestions.length && mentionQuery && mentionCaret && !event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey) {
                  if (event.key === 'Tab' || event.key === 'Enter') {
                    event.preventDefault()
                    insertMention(suggestions[highlight], mentionQuery)
                    return
                  }
                  if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
                    event.preventDefault()
                    const step = event.key === 'ArrowDown' ? 1 : -1
                    const next = (highlight + step + suggestions.length) % suggestions.length
                    setMentionCaret({ ...mentionCaret, highlighted: suggestions[next] })
                    return
                  }
                  if (event.key === 'Escape') {
                    event.preventDefault()
                    setMentionCaret({ ...mentionCaret, dismissed: true })
                    return
                  }
                }
                if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing && !event.repeat) {
                  event.preventDefault()
                  if (nodeReady && roomCanPost && draft && !invalid && status.activeId === null && (conversation.recipient || conversation.channel)) {
                    event.currentTarget.form?.requestSubmit()
                  }
                }
              }} />
            {mentionQuery && suggestions.length > 0 && <div className="chat-tool-panel chat-mention-suggestions">
              <div className="chat-mention-suggestions-header"><strong>Mentions</strong><span>Tab to insert</span></div>
              <ul id={mentionListId} role="listbox" aria-label="Mention suggestions" onMouseDown={(event) => event.preventDefault()}>
                {suggestions.map((name, index) => <li key={name} id={`${mentionListId}-${index}`} role="option"
                  aria-selected={highlight === index} onClick={() => insertMention(name, mentionQuery)}>{name}</li>)}
              </ul>
            </div>}
            {draft && <span className="chat-byte-count" id={byteCountId}
              title={limit === null ? 'Connect to check the message limit' : 'UTF-8 bytes'}>
              {limit === null ? bytes : `${bytes}/${limit}`}<span className="chat-sr-only"> UTF-8 bytes</span>
            </span>}
            <button className="chat-send" type="submit" aria-label={room ? 'Post message' : 'Send message'}
              disabled={!nodeReady || !roomCanPost || !draft || Boolean(invalid) || status.activeId !== null
                || !(conversation.recipient || conversation.channel)}>{room ? 'Post' : 'Send'}</button>
          </div>
          <p id={draftErrorId} className="chat-action-error">{invalid || (room && !roomCanPost ? 'Posting access required.'
            : !conversation.recipient && !conversation.channel ? 'Sending unavailable.' : '')}</p>
        </form>
      )}
    </section>
  )
}

function MessageDetails({ message, matches, correlation, display, onPathMap }: {
  message: StoredMessage
  matches?: StoredMessage[]
  correlation?: { entries: CapturedChannelObservation[]; matchingMessages: number }
  display: ChatDisplay
  onPathMap?: ChatDisplay['onPathMap']
}) {
  const { formatTime, preferences, pathNodes } = display
  const { receipt, rawHex, outgoing, channelOutgoing } = message
  const time = timestamp(message.timestamp, formatTime, formatTime)
  const receivedTime = timestamp(message.receivedAt ?? null, formatTime, formatTime)
  const scope = channelOutgoing?.scope
  return <div className="chat-message-details">
    {receivedTime ? <>
      <p>Received {receivedTime}</p>
      {time && <p>Sender time {time}</p>}
    </> : time}
    {message.reaction && <>
      <p>{message.reaction.state === 'matched' ? 'Matched to a message in this conversation.'
        : message.reaction.state === 'ambiguous' ? 'Ambiguous reaction: multiple target messages match. Not counted.'
          : message.reaction.state === 'unavailable' ? 'Reaction matching unavailable. Wire receipt retained.'
            : 'Unmatched reaction: target not yet available. Retained for later matching.'}</p>
      <details><summary>Wire reaction text</summary><pre>{channelMessageBody(message)}</pre></details>
    </>}
    {receipt?.kind === 'channel-data' && <p>Channel data (type {receipt.dataType}): <code>{receipt.dataHex}</code></p>}
    {preferences.pathMetadata && receipt && <>
      <ReceiptPath receipt={receipt} />
      {receipt.pathHashes?.length && receipt.hashWidth
        ? <PathDetails title="Message path" width={receipt.hashWidth} hashes={receipt.pathHashes}
            nodes={pathNodes} showSummary={false} onMap={onPathMap} />
        : (receiptHopCount(receipt.pathLength) ?? 0) > 0
          && <p className="chat-meta">Hop list unavailable (not included in radio receipt).</p>}
    </>}
    {preferences.regionMetadata && message.region && <p>Region {message.region}</p>}
    {outgoing && <p>{deliveryLabel(outgoing)}
      {preferences.pathMetadata && outgoing.route && ` · ${outgoing.route === 'direct' ? 'Direct' : 'Flood'}`}</p>}
    {channelOutgoing?.status === 'accepted' && <p>Accepted by radio. Delivery is unconfirmed.</p>}
    {preferences.regionMetadata && scope && <p>Scope: {scope.mode === 'region' ? scope.name
      : scope.mode === 'unscoped' ? 'Explicitly unscoped' : 'Radio default'}</p>}
    {(outgoing?.error || channelOutgoing?.error) && <p className="chat-failed">{outgoing?.error || channelOutgoing?.error}</p>}
    {matches && <details>
      <summary>{matches.length} matching queued receipts (possible repeats)</summary>
      <p>Matching receipts can belong to separate messages. The radio may not queue every heard copy.</p>
      {preferences.pathMetadata && <ul>{matches.map((match) => <li key={match.id}>
        {match.receipt && <ReceiptPath receipt={match.receipt} />}
      </li>)}</ul>}
    </details>}
    {correlation && <RxObservationDetails correlation={correlation} outgoing={Boolean(channelOutgoing)}
      preferences={preferences} formatTime={formatTime} pathNodes={pathNodes} onPathMap={onPathMap} />}
    {rawHex && <details><summary>Raw receipt</summary><code>{rawHex}</code></details>}
    {!time && !receivedTime && !receipt && !rawHex && !outgoing && !channelOutgoing && !message.region && <p>No details available.</p>}
  </div>
}

function MessageText({ text, channel, ownName }: { text: string; channel: boolean; ownName: string | null }) {
  const source: ChannelTextPart[] = channel ? channelTextParts(text) : [{ kind: 'text', text }]
  const parts = source.flatMap<ImageLinkPart | ChannelTextPart>((part) =>
    part.kind === 'text' ? imageLinkParts(part.text) : [part])
  const links = [...new Map(parts.flatMap((part) => part.kind === 'image' || part.kind === 'link'
    ? [[part.url, part.kind] as const] : [])).entries()]
  return <>
    <p>{parts.map((part, index) => part.kind === 'image' || part.kind === 'link'
      ? <a key={index} href={part.url} target="_blank" rel="noopener noreferrer">{part.url}</a>
      : part.kind === 'mention' ? <ChannelMessageText key={index} text={`@[${part.name}]`} ownName={ownName} /> : part.text)}</p>
    {links.map(([url, kind]) => <MessageImage key={url} url={url} automatic={kind === 'image'} />)}
  </>
}

function MessageImage({ url, automatic }: { url: string; automatic: boolean }) {
  const [requested, setRequested] = useState(automatic)
  const [failed, setFailed] = useState(false)
  return <div className="chat-image">
    {!requested ? <button type="button" aria-label={`Load image from ${url}`}
      onClick={() => setRequested(true)}>Load image: {url}</button>
      : failed ? <p className="chat-failed" role="status">Image could not be loaded: {url}. Use the message link to open it.</p>
      : <img src={url} alt={`Image from ${new URL(url).hostname}`} loading="lazy" referrerPolicy="no-referrer"
        onError={() => setFailed(true)} />}
  </div>
}

function ChannelMessageText({ text, ownName }: { text: string; ownName: string | null }) {
  return channelTextParts(text).map((part, index) => {
    if (part.kind === 'text') return part.text
    const self = isSelfMention(part.name, ownName)
    return <span key={index} className={self ? 'chat-mention chat-mention--self' : 'chat-mention'}
      title={self ? 'Matches this radio name; names are not verified.' : 'Mention uses an unverified name.'}>
      @[{part.name}]
    </span>
  })
}

function RxObservationDetails({ correlation, outgoing, preferences, formatTime, pathNodes, onPathMap }: {
  correlation: { entries: CapturedChannelObservation[]; matchingMessages: number }
  outgoing: boolean; preferences: AppPreferences; formatTime: ChatDisplay['formatTime']
  pathNodes: readonly PathNode[]; onPathMap?: (path: MapPath) => void
}) {
  const [open, setOpen] = useState(false)
  return <details className="chat-meta" onToggle={(event) => setOpen(event.currentTarget.open)}>
    <summary>{correlation.entries.length} matching RX observation{correlation.entries.length === 1 ? '' : 's'} (possible repeats)</summary>
    {open && <>
      <p>Matched by channel key, timestamp, type and exact text. Packets may be missed or distinct messages
        may match; short hashes and authentication codes can collide. This does not confirm delivery.</p>
      {correlation.matchingMessages > 1 && <p>These observations match {correlation.matchingMessages} saved
        messages and cannot be assigned uniquely.</p>}
      {correlation.matchingMessages === 1 && <p>{outgoing
        ? `${correlation.entries.length} possible echo${correlation.entries.length === 1 ? '' : 'es'}.`
        : `${correlation.entries.length - 1} additional match${correlation.entries.length === 2 ? '' : 'es'} beyond the first; the original may not have been captured.`}</p>}
      <ul className="chat-observed-paths">{correlation.entries.map((entry) => <li key={entry.id}>
        <time dateTime={new Date(entry.receivedAt).toISOString()}>{formatTime(new Date(entry.receivedAt))}</time>
        {preferences.pathMetadata && <> · {routeLabel({ routeCode: entry.routeCode, typeCode: 5, version: 1 })}
          {' · '}{entry.pathHashes.length} {entry.routeCode >= 2 ? 'remaining' : 'traversed'} hop{entry.pathHashes.length === 1 ? '' : 's'}
          {entry.pathHashes.length > 0 && <> · {entry.hashWidth}-byte hashes</>}
          {entry.snrDb !== null && <> · SNR {entry.snrDb} dB</>}
          {entry.rssiDbm !== null && <> · RSSI {entry.rssiDbm} dBm</>}
        </>}
        {preferences.regionMetadata && <> · {entry.region.kind === 'candidates'
          ? `Possible regions: ${entry.region.names.join(', ')}`
          : entry.region.kind === 'unscoped' ? 'Unscoped transport code' : 'Region unknown'}</>}
        {preferences.pathMetadata && entry.pathHashes.length > 0 && entry.hashWidth !== null &&
          <PathDetails title="Observed channel path" width={entry.hashWidth} hashes={entry.pathHashes} nodes={pathNodes} onMap={onPathMap} />}
      </li>)}</ul>
    </>}
  </details>
}

function ReceiptPath({ receipt }: { receipt: NonNullable<StoredMessage['receipt']> }) {
  return <p className="chat-meta">
    {receiptPathDescription(receipt.pathLength)}
    {receipt.snrDb !== null && ` · SNR ${receipt.snrDb} dB`}
  </p>
}

function RetrySettings({ radioKey, current, direct }: { radioKey: RadioKey; current: DirectSendOptions; direct: DirectMessages }) {
  const [directAttempts, setDirectAttempts] = useState(String(current.directAttempts))
  const [floodAttempts, setFloodAttempts] = useState(String(current.floodAttempts))
  const [message, setMessage] = useState('')
  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    try {
      await direct.saveOptions(radioKey, {
        directAttempts: Number(directAttempts), floodAttempts: Number(floodAttempts),
      })
      setMessage('Retry settings saved.')
    } catch (error) {
      setMessage(errorText(error))
    }
  }
  return (
    <details className="chat-retry-settings">
      <summary>Retry settings</summary>
      <div className="chat-tool-panel">
        <form onSubmit={(event) => void save(event)}>
          <label>Direct attempts
            <input type="number" min="0" max="8" required value={directAttempts}
              onChange={(event) => setDirectAttempts(event.currentTarget.value)} />
          </label>
          <label>Flood attempts
            <input type="number" min="0" max="8" required value={floodAttempts}
              onChange={(event) => setFloodAttempts(event.currentTarget.value)} />
          </label>
          <button type="submit">Save settings</button>
        </form>
        <p>1–8 attempts total. Flood fallback clears the saved route.</p>
        {message && <p role="status">{message}</p>}
      </div>
    </details>
  )
}
