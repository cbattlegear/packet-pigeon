import { createChannelCipher } from './channel-observation.ts'
import type { ChannelCipher } from './channel-observation.ts'
import type { QueuedMessage } from './protocol.ts'
import { decodeRxPacket, packetHex } from './rx-packet.ts'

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
const maxCompanionFrameSize = 172
const encoder = new TextEncoder()
const decoder = new TextDecoder()

function matchesRoute(packet: BufferedRxPacket, pathLength: number, directText = false) {
  if (pathLength === 0xff) {
    return (packet.routeCode === 2 || packet.routeCode === 3) && (!directText || packet.path.count === 0)
  }
  return (packet.routeCode === 0 || packet.routeCode === 1) && packet.path.encoded === pathLength
}

export class ReceiptPathCorrelator {
  private radioPublicKey?: string
  private readonly secrets = new Map<number, Uint8Array>()
  private readonly ciphers = new Map<number, Promise<ChannelCipher | null>>()
  private readonly packets: BufferedRxPacket[] = []

  setRadio(publicKey: string) {
    const normalized = publicKey.toLowerCase()
    if (this.radioPublicKey && this.radioPublicKey !== normalized) {
      this.clearAll()
    }
    this.radioPublicKey = normalized
  }

  clearSecrets() {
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
    this.secrets.get(index)?.fill(0)
    this.secrets.delete(index)
    this.ciphers.delete(index)
    if (secret && secret.length === 16 && secret.some(Boolean)) {
      this.secrets.set(index, secret.slice())
    }
  }

  replaceChannelSecrets(entries: Iterable<{ index: number; secret: Uint8Array }>) {
    this.clearSecrets()
    for (const { index, secret } of entries) {
      this.setChannelSecret(index, secret)
    }
  }

  recordRxPush(pushPayload: Uint8Array, now = Date.now()) {
    this.prune(now)
    const packet = decodeRxPacket(pushPayload)
    if (packet.status !== 'decoded' || !packet.header || !packet.path?.hashes
      || packet.path.hashWidth === null || !packet.payload) return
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
      snrDb: packet.snrDb,
    })
  }

  async match(
    publicKey: string,
    receipt: QueuedMessage,
    rawFrameLength?: number,
    now = Date.now(),
  ): Promise<MatchedReceiptPath | null> {
    this.prune(now)
    const normalizedKey = publicKey.toLowerCase()
    if (!this.packets.length || !this.radioPublicKey || this.radioPublicKey !== normalizedKey) return null

    if (receipt.kind === 'channel-text') {
      const candidates = this.packets.filter((packet) =>
        packet.version === 1 && packet.typeCode === 5 && matchesRoute(packet, receipt.pathLength))
      if (!candidates.length) return null
      const cipher = await this.getCipher(receipt.channelIndex)
      if (!cipher) return null
      const matches: BufferedRxPacket[] = []
      for (const candidate of candidates) {
        const plain = await cipher.decrypt(candidate.payload)
        if (!plain || plain.length < 5) continue
        const timestamp = new DataView(plain.buffer, plain.byteOffset, plain.byteLength).getUint32(0, true)
        const textType = plain[4] >> 2
        if (timestamp !== receipt.senderTimestamp || textType !== receipt.textType) continue
        const end = plain.indexOf(0, 5)
        const text = decoder.decode(plain.subarray(5, end < 0 ? undefined : end))
        if (text === receipt.text) matches.push(candidate)
      }
      return this.consumeChannelMatch(matches, receipt.snrDb)
    }

    if (receipt.kind === 'channel-data') {
      const candidates = this.packets.filter((packet) =>
        packet.version === 1 && packet.typeCode === 6 && matchesRoute(packet, receipt.pathLength))
      if (!candidates.length) return null
      const cipher = await this.getCipher(receipt.channelIndex)
      if (!cipher) return null
      const matches: BufferedRxPacket[] = []
      for (const candidate of candidates) {
        const plain = await cipher.decrypt(candidate.payload)
        if (!plain || plain.length < 3) continue
        const dataType = plain[0] | (plain[1] << 8)
        const dataLen = plain[2]
        if (dataType !== receipt.dataType || 3 + dataLen > plain.length) continue
        if (packetHex(plain.subarray(3, 3 + dataLen)) === receipt.dataHex) matches.push(candidate)
      }
      return this.consumeChannelMatch(matches, receipt.snrDb)
    }

    const ownHash = parseInt(normalizedKey.slice(0, 2), 16)
    const senderHash = parseInt(receipt.senderKeyPrefix.slice(0, 2), 16)
    if (Number.isNaN(ownHash) || Number.isNaN(senderHash)) return null
    const plainLength = 4 + 1 + (receipt.signatureHex ? 4 : 0) + encoder.encode(receipt.text).length
    const expectedPayloadLength = 4 + Math.ceil(Math.max(1, plainLength) / 16) * 16
    const truncated = rawFrameLength !== undefined && rawFrameLength >= maxCompanionFrameSize

    let candidates = this.packets.filter((packet) =>
      packet.version === 1
      && packet.typeCode === 2
      && packet.payload.length >= 20
      && (packet.payload.length - 4) % 16 === 0
      && packet.payload[0] === ownHash
      && packet.payload[1] === senderHash
      && matchesRoute(packet, receipt.pathLength, true)
      && (truncated
        ? packet.payload.length >= expectedPayloadLength
        : packet.payload.length === expectedPayloadLength))
    if (!candidates.length) return null

    if (receipt.snrDb !== null) {
      const exactSnr = candidates.filter((candidate) => candidate.snrDb !== null && candidate.snrDb === receipt.snrDb)
      if (exactSnr.length) candidates = exactSnr
    }

    const chosen = candidates[0]
    const chosenKey = `${chosen.path.hashWidth}:${chosen.path.hashes.join(',')}`
    if (candidates.some((candidate) => `${candidate.path.hashWidth}:${candidate.path.hashes.join(',')}` !== chosenKey)) {
      return null
    }
    this.consumePacket(chosen)
    return { pathHashes: [...chosen.path.hashes], hashWidth: chosen.path.hashWidth }
  }

  private consumeChannelMatch(matches: BufferedRxPacket[], snrDb: number | null): MatchedReceiptPath | null {
    if (!matches.length) return null
    const exactSnr = snrDb !== null
      ? matches.find((candidate) => candidate.snrDb !== null && candidate.snrDb === snrDb)
      : undefined
    const chosen = exactSnr ?? matches[0]
    this.consumePacket(chosen)
    return { pathHashes: [...chosen.path.hashes], hashWidth: chosen.path.hashWidth }
  }

  private consumePacket(target: BufferedRxPacket) {
    const index = this.packets.indexOf(target)
    if (index >= 0) this.packets.splice(index, 1)
  }

  private prune(now: number) {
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
