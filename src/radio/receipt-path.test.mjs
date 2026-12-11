import assert from 'node:assert/strict'
import 'fake-indexeddb/auto'
import { createCipheriv, createHash, createHmac } from 'node:crypto'
import { test } from 'node:test'
import { IDBFactory } from 'fake-indexeddb'
import { CompanionSession } from './index.ts'
import { ReceiptPathCorrelator } from './receipt-path.ts'
import { RememberedRepeaterPasswords } from './remembered-repeater-passwords.ts'
import { MessageSync } from '../integration/message-sync.ts'
import { openRadioStorage, radioKeyFromPublicKey } from '../storage/index.ts'

const encode = (text) => new TextEncoder().encode(text)
const secretHex = '8b3387e9c5cdea6ac9e5edbaa115cd72'
const secretBytes = () => Uint8Array.from(Buffer.from(secretHex, 'hex'))

function encryptGroupText(secret, senderTimestamp, text, flags = 0) {
  const key = Buffer.from(secret)
  const textBytes = Buffer.from(text, 'utf8')
  const plain = Buffer.alloc(Math.ceil((5 + textBytes.length) / 16) * 16)
  plain.writeUInt32LE(senderTimestamp, 0)
  plain[4] = flags
  textBytes.copy(plain, 5)
  const cipher = createCipheriv('aes-128-ecb', key, null)
  cipher.setAutoPadding(false)
  const encrypted = Buffer.concat([cipher.update(plain), cipher.final()])
  const mac = createHmac('sha256', key).update(encrypted).digest().subarray(0, 2)
  const channelHash = createHash('sha256').update(key).digest()[0]
  return Uint8Array.from(Buffer.concat([Buffer.of(channelHash), mac, encrypted]))
}

function directWirePayload(destHash, srcHash, text, signatureBytes = 0) {
  const plainLen = 4 + 1 + signatureBytes + Buffer.byteLength(text, 'utf8')
  const cipherLen = Math.ceil(Math.max(1, plainLen) / 16) * 16
  return Uint8Array.of(destHash, srcHash, 0xaa, 0xbb, ...new Uint8Array(cipherLen))
}

function rxPushPayload(snrQuarterDb, rssiByte, headerByte, encodedPathLen, hopBytes, payloadBytes) {
  return Uint8Array.of(snrQuarterDb & 0xff, rssiByte & 0xff, headerByte, encodedPathLen, ...hopBytes, ...payloadBytes)
}

test('correlates channel flood, direct flood, and direct-routed packets while rejecting ambiguous DM ties', async () => {
  const ownPublicKey = 'ab'.repeat(32)
  const senderPrefix = 'cd0102030405'
  const correlator = new ReceiptPathCorrelator()
  correlator.setRadio(ownPublicKey)
  const slotSecret = secretBytes()
  correlator.setChannelSecret(0, slotSecret)

  const channelCiphertext = encryptGroupText(slotSecret, 1700000100, 'Alice: Hello mesh!')
  // Flood (routeCode=1), GRP_TXT (typeCode=5), version=1 (bits 6..7 = 0) -> (5 << 2) | 1 = 0x15; 2 hops of 2-byte hashes -> 0x42
  correlator.recordRxPush(rxPushPayload(24, 190, 0x15, 0x42, [0xbc, 0x01, 0xbc, 0x02], channelCiphertext), 1000)
  correlator.recordRxPush(rxPushPayload(12, 200, 0x15, 0x41, [0xbc, 0x99], channelCiphertext), 1005)

  const firstMatch = await correlator.match(ownPublicKey, {
    kind: 'channel-text',
    channelIndex: 0,
    senderTimestamp: 1700000100,
    textType: 0,
    text: 'Alice: Hello mesh!',
    pathLength: 0x42,
    snrDb: 6,
  }, undefined, 1006)
  assert.deepEqual(firstMatch, { pathHashes: ['bc01', 'bc02'], hashWidth: 2 })

  const secondMatch = await correlator.match(ownPublicKey, {
    kind: 'channel-text',
    channelIndex: 0,
    senderTimestamp: 1700000100,
    textType: 0,
    text: 'Alice: Hello mesh!',
    pathLength: 0x41,
    snrDb: 3,
  }, undefined, 1007)
  assert.deepEqual(secondMatch, { pathHashes: ['bc99'], hashWidth: 2 })

  // Direct flood (routeCode=1), TXT_MSG (typeCode=2), version=1 -> (2 << 2) | 1 = 0x09
  const dmBody = directWirePayload(0xab, 0xcd, 'Ping over 3 hops')
  correlator.recordRxPush(rxPushPayload(16, 195, 0x09, 3, [0xa1, 0xb2, 0xc3], dmBody), 1010)
  correlator.recordRxPush(rxPushPayload(28, 185, 0x09, 3, [0xd4, 0xe5, 0xf6], dmBody), 1011)

  // Exact SNR match disambiguates same-length flood DMs
  const dmMatch = await correlator.match(ownPublicKey, {
    kind: 'direct-text',
    senderKeyPrefix: senderPrefix,
    signatureHex: null,
    textType: 0,
    senderTimestamp: 1700000200,
    text: 'Ping over 3 hops',
    pathLength: 3,
    snrDb: 7,
  }, undefined, 1012)
  assert.deepEqual(dmMatch, { pathHashes: ['d4', 'e5', 'f6'], hashWidth: 1 })

  // Ambiguous DM tie with identical SNR and different paths returns null instead of guessing
  const tiedBody = directWirePayload(0xab, 0xef, 'Same length tie')
  correlator.recordRxPush(rxPushPayload(20, 190, 0x09, 1, [0x11], tiedBody), 1020)
  correlator.recordRxPush(rxPushPayload(20, 190, 0x09, 1, [0x22], tiedBody), 1021)
  const ambiguous = await correlator.match(ownPublicKey, {
    kind: 'direct-text',
    senderKeyPrefix: 'ef0102030405',
    signatureHex: null,
    textType: 0,
    senderTimestamp: 1700000300,
    text: 'Same length tie',
    pathLength: 1,
    snrDb: 5,
  }, undefined, 1022)
  assert.equal(ambiguous, null)

  // Direct-routed DM (routeCode=2 -> 0x0a, 0 remaining hops on arrival, receipt.pathLength = 0xff)
  const directRoutedBody = directWirePayload(0xab, 0xcd, 'Direct route')
  correlator.recordRxPush(rxPushPayload(32, 180, 0x0a, 0, [], directRoutedBody), 1030)
  const directRouted = await correlator.match(ownPublicKey, {
    kind: 'direct-text',
    senderKeyPrefix: senderPrefix,
    signatureHex: null,
    textType: 0,
    senderTimestamp: 1700000400,
    text: 'Direct route',
    pathLength: 0xff,
    snrDb: 8,
  }, undefined, 1031)
  assert.deepEqual(directRouted, { pathHashes: [], hashWidth: 1 })

  // Offline-queued fallback without any matching 0x88 packet returns null
  const offline = await correlator.match(ownPublicKey, {
    kind: 'channel-text',
    channelIndex: 0,
    senderTimestamp: 1700000999,
    textType: 0,
    text: 'Bob: queued offline',
    pathLength: 2,
    snrDb: null,
  }, undefined, 1032)
  assert.equal(offline, null)
})

test('CompanionSession + MessageSync automatically attach 0x88 hop paths without exposing channel secrets and clear state on disconnect', async () => {
  const ownPublicKey = 'ab'.repeat(32)
  const radioKey = radioKeyFromPublicKey(ownPublicKey)
  const secret = secretBytes()
  const capability = new Uint8Array(82)
  capability.set([13, 14, 20, 1])
  const self = new Uint8Array(64)
  self.set([5, 1])
  self.fill(0xab, 4, 36)
  self.set(encode('Base'), 58)
  const slot = new Uint8Array(50)
  slot.set([18, 0])
  slot.set(encode('Public'), 2)
  slot.set(secret, 34)

  let incoming
  const queued = []
  const emit = (bytes) => incoming.enqueue(Uint8Array.of(0x3e, bytes.length, 0, ...bytes))
  const port = Object.assign(new EventTarget(), {
    readable: new ReadableStream({ start(controller) { incoming = controller } }),
    writable: new WritableStream({
      write(packet) {
        const command = packet[3]
        if (command === 22) emit(capability)
        else if (command === 1) emit(self)
        else if (command === 4) { emit([2, 0, 0, 0, 0]); emit([4, 0, 0, 0, 0]) }
        else if (command === 31) emit(slot)
        else if (command === 10) emit(queued.shift() ?? [10])
        else assert.fail(`Unexpected command ${command}`)
      },
    }),
    async open() {},
    async close() {},
    getInfo() { return { usbVendorId: 1, usbProductId: 2 } },
  })

  let locked = false
  const session = new CompanionSession({
    environment: { secureContext: true, serial: { requestPort: async () => port, getPorts: async () => [] } },
    timeoutMs: 1000,
    locks: {
      async request(_name, _options, callback) {
        if (locked) return callback(null)
        locked = true
        try { await callback({}) } finally { locked = false }
      },
    },
    repeaterPasswords: new RememberedRepeaterPasswords(new IDBFactory()),
  })
  const factory = new IDBFactory()
  const sync = new MessageSync(session, () => openRadioStorage(factory))
  const stopAuto = sync.startAutomaticSync(() => () => {})

  try {
    await session.connect()
    // Ensure snapshot.channels never exposes raw secret bytes
    assert.deepEqual(session.getSnapshot().channels, [{ index: 0, name: 'Public' }])

    const text = 'Alice: Hello over repeaters!'
    const ts = 1703123456
    const groupPayload = encryptGroupText(secret, ts, text)
    const tsBytes = [ts & 255, (ts >> 8) & 255, (ts >> 16) & 255, ts >>> 24]
    queued.push(
      [17, 20, 0, 0, 0, 2, 0, ...tsBytes, ...encode(text)],
      [17, 16, 0, 0, 0, 2, 0, 1, 0, 0, 0, ...encode('Bob: Offline queued')],
      [10],
    )
    emit([0x88, 20, 195, 0x15, 2, 0xa1, 0xb2, ...groupPayload])
    emit([0x83])

    for (let i = 0; i < 500; i++) {
      if ((sync.getSnapshot().data?.messages.length ?? 0) === 2 && !sync.getSnapshot().syncing) break
      await new Promise((resolve) => setTimeout(resolve, 2))
    }

    const storage = await openRadioStorage(factory)
    try {
      const saved = await storage.read(radioKey)
      assert.equal(saved.messages.length, 2)
      assert.deepEqual(saved.messages[0].receipt.pathHashes, ['a1', 'b2'])
      assert.equal(saved.messages[0].receipt.hashWidth, 1)
      assert.equal(saved.messages[1].receipt.pathHashes, undefined)
      assert.equal(saved.messages[1].receipt.hashWidth, undefined)
    } finally {
      storage.close()
    }

    // Emit another 0x88 packet, then disconnect and verify buffered state/secrets were cleared
    emit([0x88, 20, 195, 0x15, 1, 0xc3, ...groupPayload])
    await session.disconnect()
    const afterDisconnect = await session.matchQueuedReceiptPath(ownPublicKey, {
      kind: 'channel-text',
      channelIndex: 0,
      senderTimestamp: ts,
      textType: 0,
      text,
      pathLength: 1,
      snrDb: 5,
    })
    assert.equal(afterDisconnect, null)
  } finally {
    stopAuto()
  }
})
