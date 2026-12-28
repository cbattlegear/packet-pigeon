import { createChannelCipher } from './channel-observation.ts'
import type { ChannelCipher } from './channel-observation.ts'
import type { QueuedMessage } from './protocol.ts'
import { decodeRxPacket } from './rx-packet.ts'

export type MatchedReceiptPath = {
  pathHashes: string[]
  hashWidth: number
}

type BufferedRxPacket = {
  receivedAt: number
  routeCode: number
  typeCode: number
  version: number
  path: { encoded: number; count: number; hashWidth: number; hashes: string[] }
  payload: Uint8Array
  snrDb: number | null
}

const maxBufferedPackets = 64
const packetTtlMs = 120_000
const decoder = new TextDecoder()

type RecentSend = {
  index: number
  timestamp: number
  text: string
  sentAt: number
  onRepeat: () => void
}

async function channelText(cipher: ChannelCipher, payload: Uint8Array) {
  const plain = await cipher.decrypt(payload)
  if (!plain || plain.length < 5) return null
  const timestamp = new DataView(plain.buffer, plain.byteOffset, plain.byteLength).getUint32(0, true)
  const end = plain.indexOf(0, 5)
  return { timestamp, textType: plain[4] >> 2, text: decoder.decode(plain.subarray(5, end < 0 ? undefined : end)) }
}

function matchesRoute(packet: BufferedRxPacket, pathLength: number) {
  if (pathLength === 0xff) {
    return packet.routeCode === 2 || packet.routeCode === 3
  }
  return (packet.routeCode === 0 || packet.routeCode === 1) && packet.path.encoded === pathLength
}

function pathKey(packet: BufferedRxPacket) {
  return `${packet.path.hashWidth}:${packet.path.hashes.join(',')}`
}

export class ReceiptPathCorrelator {
  private radioPublicKey?: string
  private readonly secrets = new Map<number, Uint8Array>()
  private readonly ciphers = new Map<number, Promise<ChannelCipher | null>>()
  private readonly packets: BufferedRxPacket[] = []
  private sends: RecentSend[] = []

  setRadio(publicKey: string) {
    const normalized = publicKey.toLowerCase()
    if (this.radioPublicKey && this.radioPublicKey !== normalized) {
      this.clearAll()
    }
    this.radioPublicKey = normalized
  }

  clearSecrets() {
    this.sends = []
    for (const secret of this.secrets.values()) secret.fill(0)
    this.secrets.clear()
    this.ciphers.clear()
  }

  clearAll() {
    this.clearSecrets()
    this.packets.length = 0
    this.radioPublicKey = undefined
  }

  setChannelSecret(index: number, secret: Uint8Array | null) {
    const current = this.secrets.get(index)
    if (current && secret?.length === current.length && current.every((byte, i) => byte === secret[i])) return
    this.sends = this.sends.filter((send) => send.index !== index)
    current?.fill(0)
    this.secrets.delete(index)
    this.ciphers.delete(index)
    if (secret && secret.length === 16 && secret.some(Boolean)) {
      this.secrets.set(index, secret.slice())
    }
  }

  replaceChannelSecrets(entries: Iterable<{ index: number; secret: Uint8Array }>) {
    const removed = new Set(this.secrets.keys())
    for (const { index, secret } of entries) {
      removed.delete(index)
      this.setChannelSecret(index, secret)
    }
    for (const index of removed) this.setChannelSecret(index, null)
  }

  trackSend(send: RecentSend, secret: Uint8Array) {
    this.setChannelSecret(send.index, secret)
    if (!this.secrets.has(send.index)) return
    this.prune(send.sentAt)
    if (this.sends.length >= maxBufferedPackets) this.sends.shift()
    this.sends.push(send)
  }

  private async matchRepeat(index: number, payload: Uint8Array, candidates: RecentSend[]) {
    const cipher = await this.getCipher(index)
    if (!cipher) return
    const decoded = await channelText(cipher, payload)
    if (decoded?.textType !== 0) return
    const send = candidates.find((entry) => entry.index === index && entry.timestamp === decoded.timestamp
      && entry.text === decoded.text)
    if (send && this.sends.includes(send)) send.onRepeat()
  }

  recordRxPush(pushPayload: Uint8Array, now = Date.now(), options?: { snrDb?: number | null }) {
    this.prune(now)
    const packet = decodeRxPacket(pushPayload)
    if (packet.status !== 'decoded' || !packet.header || !packet.path?.hashes
      || packet.path.hashWidth === null || !packet.payload) return
    if (packet.header.version !== 1 || packet.header.typeCode !== 5) return
    if (this.packets.length >= maxBufferedPackets) this.packets.shift()
    this.packets.push({
      receivedAt: now,
      routeCode: packet.header.routeCode,
      typeCode: packet.header.typeCode,
      version: packet.header.version,
      path: {
        encoded: packet.path.encoded,
        count: packet.path.count,
        hashWidth: packet.path.hashWidth,
        hashes: [...packet.path.hashes],
      },
      payload: packet.payload,
      snrDb: options?.snrDb !== undefined ? options.snrDb : packet.snrDb,
    })

    // Count each received flood once, independently of queued receipt consumption.
    if (!this.sends.length || packet.header.routeCode > 1 || !packet.path.count) return
    const candidates = this.sends.slice()
    const payload = packet.payload
    return Promise.all(Array.from(new Set(candidates.map((send) => send.index)), (index) =>
      this.matchRepeat(index, payload, candidates).catch(() => undefined)))
  }

  async match(
    publicKey: string,
    receipt: QueuedMessage,
    now = Date.now(),
  ): Promise<MatchedReceiptPath | null> {
    this.prune(now)
    if (receipt.kind !== 'channel-text') return null
    const normalizedKey = publicKey.toLowerCase()
    if (!this.packets.length || !this.radioPublicKey || this.radioPublicKey !== normalizedKey) return null

    const candidates = this.packets.filter((packet) =>
      packet.version === 1 && packet.typeCode === 5 && matchesRoute(packet, receipt.pathLength))
    if (!candidates.length) return null
    const cipher = await this.getCipher(receipt.channelIndex)
    if (!cipher) return null
    const matches: BufferedRxPacket[] = []
    for (const candidate of candidates) {
      const decoded = await channelText(cipher, candidate.payload)
      if (decoded && decoded.timestamp === receipt.senderTimestamp && decoded.textType === receipt.textType
        && decoded.text === receipt.text) matches.push(candidate)
    }
    return this.consumeChannelMatch(matches, receipt.snrDb)
  }

  private consumeChannelMatch(matches: BufferedRxPacket[], snrDb: number | null): MatchedReceiptPath | null {
    if (!matches.length) return null
    const compatible = snrDb === null
      ? matches
      : matches.filter((candidate) => candidate.snrDb === null || candidate.snrDb === snrDb)
    if (!compatible.length) return null
    const chosen = compatible[0]
    const chosenKey = pathKey(chosen)
    if (compatible.some((candidate) => pathKey(candidate) !== chosenKey)) {
      return null
    }
    this.consumePacket(chosen)
    return { pathHashes: [...chosen.path.hashes], hashWidth: chosen.path.hashWidth }
  }

  private consumePacket(target: BufferedRxPacket) {
    const index = this.packets.indexOf(target)
    if (index >= 0) this.packets.splice(index, 1)
  }

  private prune(now: number) {
    while (this.sends.length && now - this.sends[0].sentAt > packetTtlMs) this.sends.shift()
    while (this.packets.length && now - this.packets[0].receivedAt > packetTtlMs) {
      this.packets.shift()
    }
  }

  private getCipher(index: number): Promise<ChannelCipher | null> {
    const cached = this.ciphers.get(index)
    if (cached) return cached
    const secret = this.secrets.get(index)
    if (!secret) return Promise.resolve(null)
    const pending = createChannelCipher(secret).catch(() => null)
    this.ciphers.set(index, pending)
    return pending
  }
}
