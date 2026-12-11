import type { RadioData, StoredContact, StoredDiscovery, StoredMessage, StoredReceipt } from '../storage/index.ts'
import { channelSender, isBlockedChannelMessage } from '../channels/senders.ts'
import type { CapturedChannelObservation } from '../integration/channel-observations.ts'
import { mapPosition } from '../map/nodes.ts'
import type { Coordinates } from '../map/nodes.ts'
import { resolvePath } from '../paths/model.ts'
import type { MapPath, PathNode, PathPoint } from '../paths/model.ts'

export type Conversation = {
  id: string
  title: string
  recipient: string | null
  channel: { index: number; name: string } | null
  node?: { type: 'room' | 'sensor'; publicKey: string }
  messages: StoredMessage[]
}

export function conversations(data: RadioData, inMemoryDraftIds: readonly string[] = []): Conversation[] {
  const contacts = new Map(data.contacts.map((contact) => [contact.publicKey.toLowerCase(), contact]))
  const prefixes = new Map<string, StoredContact[]>()
  for (const contact of data.contacts) {
    const prefix = contact.publicKey.slice(0, 12).toLowerCase()
    prefixes.set(prefix, [...(prefixes.get(prefix) ?? []), contact])
  }
  const discoveries = new Map((data.discoveries ?? []).map((entry) => [entry.publicKey.toLowerCase(), entry]))
  const discoveryPrefixes = new Map<string, StoredDiscovery[]>()
  for (const entry of data.discoveries ?? []) {
    const prefix = entry.publicKey.slice(0, 12).toLowerCase()
    discoveryPrefixes.set(prefix, [...(discoveryPrefixes.get(prefix) ?? []), entry])
  }
  const names = new Map((data.contactPreferences ?? []).map((entry) => [entry.publicKey.toLowerCase(), entry.customName]))
  const byId = new Map<string, Conversation>()
  const blockedSenders = new Set(data.blockedChannelSenders ?? [])

  function isRepeaterDirect(rawKey: string, cliReceipt = false) {
    const key = rawKey.toLowerCase()
    const contact = contacts.get(key)
    if (contact) return contact.details?.type === 2
    if (key.length === 12) {
      const matches = prefixes.get(key) ?? []
      if (matches.length > 0) return matches.every((entry) => entry.details?.type === 2)
      if (!cliReceipt) return false
      const discovered = discoveryPrefixes.get(key) ?? []
      return discovered.length > 0 && discovered.every((entry) => entry.type === 2)
    }
    if (key.length === 64) return discoveries.get(key)?.type === 2
    return false
  }

  function direct(id: string) {
    const key = id.slice('direct:'.length).toLowerCase()
    const contact = contacts.get(key)
    const matches = prefixes.get(key.slice(0, 12)) ?? []
    const role = contact?.details?.type
    const node = contact && matches.length === 1 && (role === 3 || role === 4)
      ? { type: role === 3 ? 'room' as const : 'sensor' as const, publicKey: contact.publicKey } : undefined
    const recipient = contact && matches.length === 1 && (role === 1 || role === 3) ? contact.publicKey : null
    const title = contact ? names.get(key) || contact.name || 'Unnamed contact' : `Unknown contact ${key.slice(0, 12)}`
    return { id, title, recipient, channel: null, ...(node ? { node } : {}), messages: [] }
  }

  function add(id: string) {
    let conversation = byId.get(id)
    if (!conversation) {
      if (id.startsWith('direct:')) {
        conversation = direct(id)
      } else if (id.startsWith('channel:')) {
        const index = Number(id.slice('channel:'.length))
        const channel = data.channels.find((entry) => entry.index === index)
        conversation = {
          id, title: channel?.name || `Channel ${index}`,
          recipient: null, channel: channel ?? null, messages: [],
        }
      } else {
        conversation = { id, title: 'Unrecognized responses', recipient: null, channel: null, messages: [] }
      }
      byId.set(id, conversation)
    }
    return conversation
  }

  for (const contact of data.contacts) {
    if ([1, 3, 4].includes(contact.details?.type ?? 0)) add(`direct:${contact.publicKey.toLowerCase()}`)
  }
  for (const channel of data.channels) add(`channel:${channel.index}`)
  for (const draft of data.drafts) {
    if (draft.conversationId.startsWith('direct:') && isRepeaterDirect(draft.conversationId.slice('direct:'.length))) continue
    add(draft.conversationId)
  }
  for (const id of inMemoryDraftIds) {
    if (id.startsWith('direct:') && isRepeaterDirect(id.slice('direct:'.length))) continue
    add(id)
  }
  for (const message of data.messages) {
    let id = message.outgoing ? `direct:${message.outgoing.recipient}` : message.conversationId
    if (id.startsWith('direct:')) {
      const key = id.slice('direct:'.length).toLowerCase()
      const cliReceipt = message.receipt?.kind === 'direct-text' && message.receipt.textType === 1
      if (isRepeaterDirect(key, cliReceipt)) continue
      const matches = prefixes.get(key.slice(0, 12)) ?? []
      if (key.length === 12 && matches.length === 1) id = `direct:${matches[0].publicKey.toLowerCase()}`
      else id = `direct:${key}`
    }
    const conversation = add(id)
    if (!isBlockedChannelMessage(message, blockedSenders)) conversation.messages.push(message)
  }
  for (const conversation of byId.values()) {
    const time = (message: StoredMessage) => messageTimelineTime(message) ?? Infinity
    conversation.messages.sort((first, second) => time(first) - time(second) || 0)
  }
  return [...byId.values()].sort((first, second) => {
    const latest = (conversation: Conversation) => conversation.messages.reduce(
      (latest, message) => Math.max(latest, messageTimelineTime(message) ?? 0), 0,
    )
    return latest(second) - latest(first) || first.title.localeCompare(second.title) || first.id.localeCompare(second.id)
  })
}

export function nodeMessageSender(conversation: Conversation, message: StoredMessage, contacts: readonly StoredContact[]) {
  const receipt = message.receipt
  if (!conversation.node || receipt?.kind !== 'direct-text') return conversation.title
  if (receipt.textType === 1) return `${conversation.title} · Management reply`
  if (conversation.node.type !== 'room' || receipt.textType !== 2 || !receipt.signatureHex) return conversation.title
  const prefix = receipt.signatureHex
  const matches = contacts.filter(({ publicKey }) => publicKey.toLowerCase().startsWith(prefix))
  return matches.length === 1 && matches[0].name ? matches[0].name : `Room member ${prefix}`
}

export function searchMessages(messages: readonly StoredMessage[], query: string) {
  const term = query.trim().toLocaleLowerCase()
  return term ? messages.filter((message) => message.text.toLocaleLowerCase().includes(term)) : messages
}

export function searchChatHistory(conversations: readonly Conversation[], query: string) {
  if (!query.trim()) return []
  const time = (message: StoredMessage) => messageTimelineTime(message) ?? -Infinity
  return conversations.flatMap((conversation) => searchMessages(conversation.messages, query)
    .map((message) => ({ conversation, message })))
    .sort((first, second) => time(second.message) - time(first.message))
}

function validTime(value: number | null | undefined): value is number {
  return typeof value === 'number' && Number.isFinite(value) && Math.abs(value) <= 8.64e15
}

export function messageTimelineTime({ timestamp, receivedAt }: StoredMessage) {
  // Incoming radio clocks are independent. Use the browser's clock for the chat timeline.
  if (validTime(receivedAt)) return receivedAt
  return validTime(timestamp) ? timestamp : null
}

export function messageDay(timestamp: number | null) {
  if (!validTime(timestamp)) return null
  const date = new Date(timestamp)
  return `${date.getFullYear()}-${date.getMonth()}-${date.getDate()}`
}

function receiptIdentity(receipt: NonNullable<StoredMessage['receipt']>) {
  if (receipt.kind === 'channel-data') return null
  const origin = receipt.kind === 'direct-text'
    ? `${receipt.senderKeyPrefix}:${receipt.signatureHex ?? ''}` : String(receipt.channelIndex)
  return JSON.stringify([receipt.kind, origin, receipt.senderTimestamp, receipt.textType, receipt.text])
}

export function possibleRepeats(messages: readonly StoredMessage[]) {
  const seen = new Set<string>()
  const repeats = new Set<string>()
  for (const message of messages) {
    const receipt = message.receipt
    if (!receipt) continue
    const identity = receiptIdentity(receipt)
    if (identity === null) continue
    if (seen.has(identity)) repeats.add(message.id)
    seen.add(identity)
  }
  return repeats
}

export function matchingChannelReceipts(messages: readonly StoredMessage[]) {
  const groups = new Map<string, StoredMessage[]>()
  for (const message of messages) {
    const receipt = message.receipt
    if (receipt?.kind !== 'channel-text') continue
    const key = receiptIdentity(receipt)!
    const group = groups.get(key) ?? []
    group.push(message)
    groups.set(key, group)
  }
  const matches = new Map<string, StoredMessage[]>()
  for (const group of groups.values()) {
    if (group.length > 1) for (const message of group) matches.set(message.id, group)
  }
  return matches
}

export function correlateChannelObservations(
  channelIndex: number, messages: readonly StoredMessage[], observations: readonly CapturedChannelObservation[],
) {
  const key = (timestamp: number, textType: number, text: string) => JSON.stringify([timestamp, textType, text])
  const groupedMessages = new Map<string, StoredMessage[]>()
  for (const message of messages) {
    let identity: string | undefined
    if (message.receipt?.kind === 'channel-text' && message.receipt.channelIndex === channelIndex) {
      identity = key(message.receipt.senderTimestamp, message.receipt.textType, message.receipt.text)
    } else if (message.channelOutgoing && message.conversationId === `channel:${channelIndex}`) {
      identity = key(message.channelOutgoing.wireTimestamp, 0, `${message.channelOutgoing.senderName}: ${message.text}`)
    }
    if (identity === undefined) continue
    const group = groupedMessages.get(identity) ?? []
    group.push(message)
    groupedMessages.set(identity, group)
  }
  const groupedObservations = new Map<string, CapturedChannelObservation[]>()
  for (const entry of observations) {
    const identity = key(entry.timestamp, entry.textType, entry.text)
    const group = groupedObservations.get(identity) ?? []
    group.push(entry)
    groupedObservations.set(identity, group)
  }
  const result = new Map<string, { entries: CapturedChannelObservation[]; matchingMessages: number }>()
  for (const [identity, group] of groupedMessages) {
    const entries = groupedObservations.get(identity)
    if (!entries?.length) continue
    for (const message of group) result.set(message.id, { entries, matchingMessages: group.length })
  }
  return result
}

export function unreadReceipts(messages: readonly StoredMessage[], read: ReadonlySet<string>) {
  return messages.filter((message) => !message.outgoing && !message.channelOutgoing && !read.has(message.id))
}

export function oldestUnreadReceipt(messages: readonly StoredMessage[]) {
  const time = (message: StoredMessage) => messageTimelineTime(message) ?? Infinity
  return messages.reduce<StoredMessage | undefined>((oldest, message) => (
    !oldest || time(message) < time(oldest) ? message : oldest
  ), undefined)
}

export function messageVisibility(messages: readonly StoredMessage[], hidePossibleRepeats: boolean) {
  const repeats = possibleRepeats(messages)
  return {
    repeats,
    visible: hidePossibleRepeats ? messages.filter((message) => !repeats.has(message.id)) : messages,
  }
}

export function receiptPathDescription(pathLength: number) {
  if (pathLength === 0xff) return 'Direct receipt'
  const hops = receiptHopCount(pathLength)
  if (hops === null) return 'Unsupported path metadata'
  const width = (pathLength >>> 6) + 1
  return `${hops} path hop${hops === 1 ? '' : 's'} · ${width}-byte path hashes`
}

export function receiptHopCount(pathLength: number) {
  return Number.isInteger(pathLength) && pathLength >= 0 && pathLength < 0xc0 ? pathLength & 63 : null
}

function compactHopName(name: string) {
  const trimmed = name.trim()
  return trimmed.length > 18 ? `${trimmed.slice(0, 17)}…` : trimmed
}

export function formatReceiptPathLabel(receipt: StoredReceipt, nodes: readonly PathNode[]): string | null {
  if (receipt.pathHashes?.length) {
    const count = receipt.pathHashes.length
    const prefix = `${count} ${count === 1 ? 'hop' : 'hops'}`
    const resolved = resolvePath(receipt.pathHashes, nodes)
    const labels = resolved.map(({ hash, matches }) =>
      matches.length === 1 && matches[0].name ? compactHopName(matches[0].name) : hash)
    const trail = labels.length <= 3
      ? labels.join(' → ')
      : `${labels[0]} → ${labels[1]} → … → ${labels.at(-1)!}`
    return `${prefix} · ${trail}`
  }
  if (receipt.pathLength === 0xff) return 'Direct'
  const hops = receiptHopCount(receipt.pathLength)
  if (hops === null) return null
  return `${hops} ${hops === 1 ? 'hop' : 'hops'}`
}

export function buildMessageRoutePath(
  message: StoredMessage,
  conversationTitle: string,
  nodes: readonly PathNode[],
  selfNode: { label: string; position: Coordinates } | null | undefined,
  hasOnPathMap: boolean,
): { path: MapPath; mappable: boolean } | null {
  const receipt = message.receipt
  if (!receipt) return null

  const uniqueNodes = new Map<string, PathNode>()
  for (const node of nodes) {
    const key = node.publicKey.toLowerCase()
    if (!uniqueNodes.has(key) || (!mapPosition(uniqueNodes.get(key)?.position ?? null) && mapPosition(node.position))) {
      uniqueNodes.set(key, node)
    }
  }

  const points: PathPoint[] = []
  if (receipt.kind === 'direct-text') {
    const senderPrefix = receipt.senderKeyPrefix.toLowerCase()
    const senderMatches = [...uniqueNodes].filter(([key]) => key.startsWith(senderPrefix)).map(([, node]) => node)
    if (senderMatches.length === 1) {
      const senderPosition = senderMatches[0].position
      if (mapPosition(senderPosition)) {
        points.push({ label: senderMatches[0].name || receipt.senderKeyPrefix, position: senderPosition })
      }
    }
  }

  if (receipt.pathHashes?.length) {
    for (const hop of resolvePath(receipt.pathHashes, nodes)) {
      points.push({
        label: hop.matches.length === 1 && hop.matches[0].name ? hop.matches[0].name : hop.hash,
        position: mapPosition(hop.position) ? hop.position : null,
      })
    }
  }

  const selfPosition = selfNode?.position ?? null
  if (selfNode && mapPosition(selfPosition)) {
    points.push({ label: selfNode.label || 'This radio', position: selfPosition })
  }

  const senderLabel = receipt.kind === 'channel-text' ? channelSender(message) : null
  const title = senderLabel
    ? `Message route · ${conversationTitle} (${senderLabel})`
    : `Message route · ${conversationTitle}`

  const positionedCount = points.filter((point) => mapPosition(point.position)).length
  const hasHopHashes = (receipt.pathHashes?.length ?? 0) > 0
  const missingFloodHops = !hasHopHashes && (receiptHopCount(receipt.pathLength) ?? 0) > 0
  const mappable = hasOnPathMap && positionedCount >= 1 && !missingFloodHops && (hasHopHashes || positionedCount >= 2)
  return { path: { title, points }, mappable }
}
