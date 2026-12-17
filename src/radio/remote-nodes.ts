import { contactPublicKey } from './contact-commands.ts'
import { decodeDirectSent, directMessageCommand, maxDirectTextBytes } from './direct-message.ts'
import type { DirectSendReceipt } from './direct-message.ts'
import type { CompanionPush } from './companion-session.ts'
import { Response } from './protocol.ts'
import { expectResponse } from './serial-link.ts'
import type { SerialLink } from './serial-link.ts'
import { maxRoomTextBytes } from './node-access.ts'
import type { RemoteNodeAccess, RemoteNodeRole } from './node-access.ts'

export type RemoteNodeClient = { prefix: string; permissions: number; role: RemoteNodeRole }

type PushSubscription = (listener: (push: CompanionPush) => void) => () => void
type Reply<T> = { value: T } | { error: unknown } | null
class RemoteLoginRejected extends Error {}
class RemoteReplyTimeout extends Error {}
export class RemoteLoginUnconfirmed extends Error {}
const encoder = new TextEncoder()
const decoder = new TextDecoder()
const roles = ['guest', 'read-only', 'read-write', 'admin'] as const

function hex(bytes: Uint8Array) {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('')
}

function keyBytes(key: string) {
  return Uint8Array.from(contactPublicKey(key).match(/../g)!, (pair) => parseInt(pair, 16))
}

export function nodeRole(permissions: number): RemoteNodeRole {
  return roles[permissions & 3]
}

async function requestWithPush<T>(link: SerialLink, command: Uint8Array, subscribe: PushSubscription,
  signal: AbortSignal, match: (push: CompanionPush, sent: DirectSendReceipt) => T | undefined,
  unconfirmed?: (cause: unknown) => Error, timeout?: { minimumMs: number; marginMs: number }) {
  signal.throwIfAborted()
  let sent: DirectSendReceipt | undefined
  let settle!: (reply: Reply<T>) => void
  const reply = new Promise<Reply<T>>((resolve) => { settle = resolve })
  const stop = () => settle(null)
  const unsubscribe = subscribe((push) => {
    if (!sent) return
    try {
      const value = match(push, sent)
      if (value !== undefined) settle({ value })
    } catch (error) { settle({ error }) }
  })
  signal.addEventListener('abort', stop, { once: true })
  let timer: ReturnType<typeof setTimeout> | undefined
  let dispatchStarted = false
  let rejected = false
  try {
    signal.throwIfAborted()
    dispatchStarted = true
    const accepted = await link.request(command, (frame) => {
      // A confirmation and the remote push can arrive in the same read.
      if (frame[0] === Response.sent) sent = decodeDirectSent(frame)
      return { value: frame }
    })
    rejected = (accepted[0] === Response.error && accepted.length === 2) ||
      (accepted[0] === Response.disabled && accepted.length === 1)
    expectResponse(accepted, Response.sent)
    if (!sent) throw new Error('The radio did not confirm the request.')
    signal.throwIfAborted()
    timer = setTimeout(stop, Math.min(120_000,
      Math.max(timeout?.minimumMs ?? 1_000, sent.timeoutMs + (timeout?.marginMs ?? 0))))
    const result = await reply
    signal.throwIfAborted()
    if (!result) throw new RemoteReplyTimeout('No reply arrived before the deadline. Check the node’s range, route, and access settings.')
    if ('error' in result) throw result.error
    return result.value
  } catch (error) {
    if (unconfirmed && dispatchStarted && !rejected && !(error instanceof RemoteLoginRejected)) throw unconfirmed(error)
    throw error
  } finally {
    clearTimeout(timer)
    signal.removeEventListener('abort', stop)
    unsubscribe()
  }
}

export function parseRemoteLogin(push: CompanionPush, publicKey: string, route: DirectSendReceipt['route']): RemoteNodeAccess | undefined {
  const { code, payload } = push
  if ((code !== 0x85 && code !== 0x86) || payload.length < 7 || hex(payload.subarray(1, 7)) !== publicKey.slice(0, 12)) return
  if (code === 0x86) {
    if (payload.length !== 7 || payload[0] !== 0) throw new Error('The node returned an invalid login rejection.')
    throw new RemoteLoginRejected('The node rejected the login.')
  }
  const permissions = payload.length >= 13 ? payload[11] : null
  return { role: permissions === null ? null : nodeRole(permissions), permissions, firmware: payload[12] ?? null, route }
}

export async function loginRemoteNode(link: SerialLink, publicKey: string, password: string,
  subscribe: PushSubscription, signal: AbortSignal) {
  const bytes = encoder.encode(password)
  try {
    if (bytes.length > 15 || password.includes('\0') || decoder.decode(bytes) !== password) {
      throw new Error('The node password must be at most 15 UTF-8 bytes without NUL characters.')
    }
    const command = Uint8Array.of(26, ...keyBytes(publicKey), ...bytes)
    try {
      return await requestWithPush(link, command, subscribe, signal,
        (push, { route }) => parseRemoteLogin(push, publicKey, route),
        (cause) => {
          const message = cause instanceof RemoteReplyTimeout
            ? 'No login reply received. Check the route and password, then verify the radio clock in Settings. Reconnect before trying again.'
            : 'The login reply is unconfirmed. Reconnect before trying this node again. A late reply is still possible after reconnecting.'
          return new RemoteLoginUnconfirmed(message, { cause })
        }, { minimumMs: 10_000, marginMs: 5_000 })
    } finally { command.fill(0) }
  } finally { bytes.fill(0) }
}

export function requestRemoteNodeData(link: SerialLink, publicKey: string, payload: Uint8Array,
  subscribe: PushSubscription, signal: AbortSignal, timeout?: { minimumMs: number; marginMs: number }) {
  return requestWithPush(link, Uint8Array.of(50, ...keyBytes(publicKey), ...payload), subscribe, signal,
    ({ code, payload }, { expectedAck }) => code === 0x8c && payload[0] === 0 && hex(payload.subarray(1, 5)) === expectedAck
      ? payload.slice(5) : undefined, undefined, timeout)
}

export function parseRemoteNodeClients(payload: Uint8Array): RemoteNodeClient[] {
  if (payload.length % 7 !== 0) throw new Error('The node returned an incomplete access list.')
  const rows: RemoteNodeClient[] = []
  for (let offset = 0; offset < payload.length; offset += 7) {
    const permissions = payload[offset + 6]
    rows.push({ prefix: hex(payload.subarray(offset, offset + 6)), permissions, role: nodeRole(permissions) })
  }
  return rows
}

export function parseRoomStatus(payload: Uint8Array) {
  if (payload.length < 24) throw new Error('The server returned an incomplete status report.')
  const data = new DataView(payload.buffer, payload.byteOffset, payload.byteLength)
  return { batteryVolts: data.getUint16(0, true) / 1_000, queueSize: data.getUint16(2, true),
    noiseFloorDbm: data.getInt16(4, true), packetsReceived: data.getUint32(8, true), uptimeSeconds: data.getUint32(20, true) }
}

export type RemoteNodeAdmin =
  | { kind: 'read-allow-read-only' }
  | { kind: 'allow-read-only'; enabled: boolean }
  | { kind: 'room-announcement'; text: string }
  | { kind: 'client-permissions'; publicKey: string; permissions: number }
  | { kind: 'name'; value: string }

function validText(value: string, limit: number) {
  const text = value.trim()
  const bytes = encoder.encode(text)
  if (!text || bytes.length > limit || bytes.some((byte) => byte < 32 || byte === 127) || decoder.decode(bytes) !== text) {
    throw new Error(`Enter 1 to ${limit} UTF-8 bytes without control characters.`)
  }
  return text
}

export function remoteNodeAdminText(action: RemoteNodeAdmin, nodeType: 3 | 4) {
  if (action.kind === 'client-permissions') {
    if (!Number.isInteger(action.permissions) || action.permissions < 0 || action.permissions > 255) {
      throw new Error('Enter valid client permissions.')
    }
    return `setperm ${contactPublicKey(action.publicKey)} ${action.permissions}`
  }
  if (action.kind === 'name') return `set name ${validText(action.value, 31)}`
  if (nodeType !== 3) throw new Error('This action requires a room server.')
  if (action.kind === 'read-allow-read-only') return 'get allow.read.only'
  if (action.kind === 'allow-read-only') return `set allow.read.only ${action.enabled ? 'on' : 'off'}`
  const prefix = 'room.post '
  return prefix + validText(action.text, Math.min(maxRoomTextBytes, maxDirectTextBytes - prefix.length))
}

const roomQueries = [
  { command: 'ver', description: 'Read the firmware version' },
  { command: 'board', description: 'Read the board manufacturer' },
  { command: 'clock', description: 'Read the room server clock' },
  { command: 'get name', description: 'Read the advertised name' },
  { command: 'get role', description: 'Read the reported firmware role' },
  { command: 'get public.key', description: 'Read the reported public key' },
  { command: 'get allow.read.only', description: 'Read automatic read-only entry' },
] as const

const roomSettings = [
  { command: 'set name', usage: 'set name <name>', description: 'Change the advertised name' },
  { command: 'set allow.read.only on', description: 'Enable automatic read-only entry',
    warning: 'Unrecognized passwords can grant read-only access.' },
  { command: 'set allow.read.only off', description: 'Disable automatic read-only entry',
    warning: 'Existing access-list entries keep their permissions.' },
  { command: 'room.post', usage: 'room.post <message>', description: 'Post an announcement as the room server' },
  { command: 'setperm', usage: 'setperm <public-key> <0–3>', description: 'Set room client permissions' },
] as const

export const roomCliCommands = [...roomQueries, ...roomSettings] as const

export function roomCliCommand(command: string) {
  const query = roomQueries.find((entry) => entry.command === command)
  if (query) return { ...query, confirm: false }
  const setting = roomSettings.find((entry) => 'usage' in entry ? command.startsWith(`${entry.command} `) : command === entry.command)
  if (!setting) throw new Error('Choose a supported room server command. Type help for the list.')
  const value = command.slice(setting.command.length + 1)
  let action: RemoteNodeAdmin
  switch (setting.command) {
    case 'set name': action = { kind: 'name', value }; break
    case 'room.post':
      action = { kind: 'room-announcement', text: validText(value, Math.min(maxRoomTextBytes, maxDirectTextBytes - 'AB|room.post '.length)) }
      break
    case 'set allow.read.only on':
    case 'set allow.read.only off': action = { kind: 'allow-read-only', enabled: setting.command.endsWith('on') }; break
    case 'setperm': {
      const target = /^([0-9a-f]{64}) ([0-3])$/i.exec(value)
      if (!target) throw new Error('Usage: setperm <64-digit public key> <0–3>')
      action = { kind: 'client-permissions', publicKey: target[1].toLowerCase(), permissions: Number(target[2]) }
      break
    }
  }
  return { command: remoteNodeAdminText(action, 3), description: setting.description, confirm: true,
    warning: 'warning' in setting ? setting.warning : '',
    accessTarget: action.kind === 'client-permissions' ? action.publicKey : undefined }
}

export async function sendRemoteNodeAdmin(link: SerialLink, key: string, text: string) {
  // The companion supplies the radio timestamp for CLI traffic.
  const command = directMessageCommand(key, 0, 0, text)
  command[1] = 1
  const frame = await link.request(command, (frame) => ({ value: frame }))
  expectResponse(frame, Response.sent)
  return decodeDirectSent(frame).route
}
