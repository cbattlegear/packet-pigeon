import { channelSender, validSenderName } from '../channels/senders.ts'
import type { StoredContact, StoredDiscovery, StoredMessage } from '../storage/index.ts'
import { messageTimelineTime } from './model.ts'

const graphemeSegmenter = typeof Intl.Segmenter === 'function'
  ? new Intl.Segmenter(undefined, { granularity: 'grapheme' }) : null

export function mentionableName(name: string) {
  return validSenderName(name) && !name.includes(']')
}

export function channelMentionNames(contacts: readonly StoredContact[], messages: readonly StoredMessage[], index: number,
  discoveries: readonly StoredDiscovery[] = []) {
  const names = new Map<string, number>()
  const savedKeys = new Set(contacts.map(({ publicKey }) => publicKey))
  const heard = new Map(discoveries.map(({ publicKey, heardAt }) => [publicKey, heardAt]))
  function add(name: string, time: number) {
    if (mentionableName(name)) names.set(name, Math.max(names.get(name) ?? 0, Number.isFinite(time) ? time : 0))
  }
  for (const { publicKey, name, details } of contacts) {
    if (details?.type === 1) add(name, Math.max((details.lastAdvertisedAt || 0) * 1000, heard.get(publicKey) ?? 0))
  }
  for (const { publicKey, name, type, heardAt } of discoveries) {
    if (type === 1 && name && !savedKeys.has(publicKey)) add(name, heardAt)
  }
  for (const message of messages) {
    if (message.receipt?.kind !== 'channel-text' || message.receipt.channelIndex !== index) continue
    const name = channelSender(message)
    if (name) add(name, messageTimelineTime(message) ?? 0)
  }
  return [...names].sort(([a, first], [b, second]) => second - first || a.localeCompare(b) || (a < b ? -1 : a > b ? 1 : 0))
    .map(([name]) => name)
}

export function channelMentionQuery(draft: string, start: number, end: number) {
  if (start !== end || draft[start] === '[') return null
  const query = /(?:^|\s)@([^\s@[\]]*)$/u.exec(draft.slice(0, start))
  if (!query) return null
  const suffix = /^[^\s@[\],.!?;:)}]*/u.exec(draft.slice(start))?.[0] ?? ''
  return { text: query[1], start: start - query[1].length - 1, end: end + suffix.length }
}

export type ChannelTextPart = { kind: 'text'; text: string } | { kind: 'mention'; name: string }

export function channelMessageBody(message: StoredMessage) {
  const sender = channelSender(message)
  return sender ? message.text.slice(sender.length + 2) : message.text
}

export function isSelfMention(name: string, ownName: string | null) {
  return ownName !== null && name.localeCompare(ownName, undefined, { sensitivity: 'accent' }) === 0
}

export function channelTextParts(text: string): ChannelTextPart[] {
  const parts: ChannelTextPart[] = []
  let end = 0
  for (const match of text.matchAll(/@\[([^\]\r\n]+)\]/gu)) {
    if (match.index > end) parts.push({ kind: 'text', text: text.slice(end, match.index) })
    parts.push({ kind: 'mention', name: match[1] })
    end = match.index + match[0].length
  }
  if (end < text.length) parts.push({ kind: 'text', text: text.slice(end) })
  return parts
}

function mention(name: string) {
  if (!mentionableName(name)) throw new Error('This name cannot be represented as a mention.')
  return `@[${name}]`
}

export function channelReply(name: string, body: string, draft: string) {
  const source = body.replace(/^@\[[^\]\r\n]+\]\s*/u, '')
  const characters = graphemeSegmenter
    ? Array.from(graphemeSegmenter.segment(source), ({ segment }) => segment) : Array.from(source)
  const preview = characters.slice(0, 10).join('').replace(/\r\n|[\s\u0085]/gu, ' ')
  return `${mention(name)}\n>${preview}${characters.length > 10 ? '..' : ''}\n${draft}`
}

export function insertChannelMention(draft: string, name: string, selectionStart: number, selectionEnd: number) {
  const start = Math.max(0, Math.min(draft.length, selectionStart))
  const end = Math.max(start, Math.min(draft.length, selectionEnd))
  const prefix = draft.slice(0, start)
  const query = start === end ? /(?:^|\s)@([^\s@[\]]*)$/u.exec(prefix) : null
  const before = query ? prefix.slice(0, -(query[1].length + 1)) : prefix
  const after = draft.slice(end)
  const leading = before && !/\s$/u.test(before) ? ' ' : ''
  const trailing = /^[\s,.!?;:)\]}]/u.test(after) ? '' : ' '
  const inserted = `${leading}${mention(name)}${trailing}`
  return {
    text: `${before}${inserted}${after}`,
    cursor: before.length + inserted.length + (!trailing && /^\s/u.test(after) ? 1 : 0),
  }
}
