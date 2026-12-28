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

function encryptGroupData(secret, dataType, dataHex) {
  const key = Buffer.from(secret)
  const blob = Buffer.from(dataHex, 'hex')
  const plain = Buffer.alloc(Math.ceil((3 + blob.length) / 16) * 16)
  plain.writeUInt16LE(dataType, 0)
  plain[2] = blob.length
  blob.copy(plain, 3)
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

test('counts only matching repeated floods during the sending session', async () => {
  const correlator = new ReceiptPathCorrelator()
  const secret = secretBytes()
  let repeats = 0
  const send = { index: 0, timestamp: 123, text: 'Base: hello', sentAt: 1000, onRepeat: () => repeats++ }
  correlator.trackSend(send, secret)
  const payload = encryptGroupText(secret, send.timestamp, send.text)
  const hear = (bytes = payload, hops = [1], header = 0x15, now = 2000) =>
    correlator.recordRxPush(rxPushPayload(20, 190, header, hops.length, hops, bytes), now)
  await hear(payload, [])
  await hear(payload, [1], 0x16)
  await hear(encryptGroupText(secret, 124, send.text))
  await hear(encryptGroupText(secret, 123, 'Other: hello'))
  await hear(encryptGroupText(secret, 123, send.text, 4))
  await hear(encryptGroupText(new Uint8Array(16).fill(2), 123, send.text))
  assert.equal(repeats, 0)
  await hear()
  await hear(payload, [1, 2, 3])
  assert.equal(repeats, 2)
  await hear(payload, [2], 0x15, 121001)
  correlator.trackSend({ ...send, sentAt: 122000 }, secret)
  const pending = hear(payload, [3], 0x15, 122001)
  correlator.clearAll()
  await pending
  assert.equal(repeats, 2)
})

test('channel refresh preserves repeat tracking only for unchanged slots and keys', async () => {
  const correlator = new ReceiptPathCorrelator()
  const secret = secretBytes()
  const other = new Uint8Array(16).fill(2)
  let repeats = 0
  const send = { index: 0, timestamp: 123, text: 'Base: hello', sentAt: 1000, onRepeat: () => repeats++ }
  const packet = rxPushPayload(20, 190, 0x15, 1, [1], encryptGroupText(secret, send.timestamp, send.text))
  correlator.trackSend(send, secret)
  correlator.replaceChannelSecrets([{ index: 0, secret: secret.slice() }, { index: 1, secret: other }])
  await correlator.recordRxPush(packet, 2000)
  assert.equal(repeats, 1)

  for (const invalidate of [
    () => correlator.replaceChannelSecrets([{ index: 0, secret: other }]),
    () => correlator.replaceChannelSecrets([{ index: 1, secret }]),
    () => correlator.clearSecrets(),
  ]) {
    correlator.trackSend(send, secret)
    invalidate()
    // Restoring the original key must not reactivate a stale send.
    correlator.replaceChannelSecrets([{ index: 0, secret }])
    await correlator.recordRxPush(packet, 3000)
    assert.equal(repeats, 1)
  }
})

test('leaves direct-text and channel-data hop hashes unset without an occurrence identifier', async () => {
  const ownPublicKey = 'ab'.repeat(32)
  const senderPrefix = 'cd0102030405'
  const slotSecret = secretBytes()
  const correlator = new ReceiptPathCorrelator()
  correlator.setRadio(ownPublicKey)
  correlator.setChannelSecret(0, slotSecret)

  // Unrelated recent flood TXT_MSG (0x09) from the same 1-byte sender hash to this radio with the
  // same 2-hop encoded length, same padded ciphertext length (15-byte body -> 32B), and same SNR (6 dB)
  const unrelatedRecentWire = directWirePayload(0xab, 0xcd, 'Recent message!')
  correlator.recordRxPush(rxPushPayload(24, 190, 0x09, 2, [0xa1, 0xb2], unrelatedRecentWire), 2000)

  const olderQueuedDirect = await correlator.match(ownPublicKey, {
    kind: 'direct-text',
    senderKeyPrefix: senderPrefix,
    signatureHex: null,
    textType: 0,
    senderTimestamp: 1700000001,
    text: 'Earlier message',
    pathLength: 2,
    snrDb: 6,
  }, 2005)
  assert.equal(olderQueuedDirect, null)

  // Newer identical GRP_DATA (typeCode=6, flood routeCode=1 -> 0x19) sample with the same channel,
  // dataType, dataHex, pathLength, and SNR must not be attributed to an older queued channel-data receipt
  const recentDataSample = encryptGroupData(slotSecret, 0x0102, 'deadbeef')
  correlator.recordRxPush(rxPushPayload(16, 195, 0x19, 2, [0xa1, 0xb2], recentDataSample), 2010)

  const olderQueuedData = await correlator.match(ownPublicKey, {
    kind: 'channel-data',
    channelIndex: 0,
    dataType: 0x0102,
    dataHex: 'deadbeef',
    pathLength: 2,
    snrDb: 4,
  }, 2015)
  assert.equal(olderQueuedData, null)
})

test('correlates authenticated channel packets and rejects ambiguous copies with differing trails', async () => {
  const ownPublicKey = 'ab'.repeat(32)
  const slotSecret = secretBytes()

  // 1. Distinct pathLength / distinct SNR resolves exact trail
  {
    const correlator = new ReceiptPathCorrelator()
    correlator.setRadio(ownPublicKey)
    correlator.setChannelSecret(0, slotSecret)
    const ciphertext = encryptGroupText(slotSecret, 1700000100, 'Alice: Hello mesh!')
    correlator.recordRxPush(rxPushPayload(24, 190, 0x15, 0x42, [0xbc, 0x01, 0xbc, 0x02], ciphertext), 1000)
    correlator.recordRxPush(rxPushPayload(12, 200, 0x15, 0x42, [0xde, 0x03, 0xde, 0x04], ciphertext), 1005)

    const secondCopy = await correlator.match(ownPublicKey, {
      kind: 'channel-text',
      channelIndex: 0,
      senderTimestamp: 1700000100,
      textType: 0,
      text: 'Alice: Hello mesh!',
      pathLength: 0x42,
      snrDb: 3,
    }, 1006)
    assert.deepEqual(secondCopy, { pathHashes: ['de03', 'de04'], hashWidth: 2 })

    const firstCopy = await correlator.match(ownPublicKey, {
      kind: 'channel-text',
      channelIndex: 0,
      senderTimestamp: 1700000100,
      textType: 0,
      text: 'Alice: Hello mesh!',
      pathLength: 0x42,
      snrDb: 6,
    }, 1007)
    assert.deepEqual(firstCopy, { pathHashes: ['bc01', 'bc02'], hashWidth: 2 })
  }

  // 2. Ambiguous copies with differing trails and absent receipt SNR (non-V3 channel receipt) -> null
  {
    const correlator = new ReceiptPathCorrelator()
    correlator.setRadio(ownPublicKey)
    correlator.setChannelSecret(0, slotSecret)
    const ciphertext = encryptGroupText(slotSecret, 1700000200, 'Alice: Two trails')
    correlator.recordRxPush(rxPushPayload(24, 190, 0x15, 2, [0xa1, 0xb2], ciphertext), 1010)
    correlator.recordRxPush(rxPushPayload(12, 200, 0x15, 2, [0xc3, 0xd4], ciphertext), 1011)

    const absentSnr = await correlator.match(ownPublicKey, {
      kind: 'channel-text',
      channelIndex: 0,
      senderTimestamp: 1700000200,
      textType: 0,
      text: 'Alice: Two trails',
      pathLength: 2,
      snrDb: null,
    }, 1012)
    assert.equal(absentSnr, null)
  }

  // 3. Ambiguous copies with differing trails when SNR is unavailable on one candidate -> null
  {
    const correlator = new ReceiptPathCorrelator()
    correlator.setRadio(ownPublicKey)
    correlator.setChannelSecret(0, slotSecret)
    const ciphertext = encryptGroupText(slotSecret, 1700000300, 'Alice: Missing candidate SNR')
    correlator.recordRxPush(rxPushPayload(24, 190, 0x15, 2, [0xa1, 0xb2], ciphertext), 1020)
    correlator.recordRxPush(rxPushPayload(0, 200, 0x15, 2, [0xc3, 0xd4], ciphertext), 1021, { snrDb: null })

    const unavailableCandidateSnr = await correlator.match(ownPublicKey, {
      kind: 'channel-text',
      channelIndex: 0,
      senderTimestamp: 1700000300,
      textType: 0,
      text: 'Alice: Missing candidate SNR',
      pathLength: 2,
      snrDb: 6,
    }, 1022)
    assert.equal(unavailableCandidateSnr, null)
  }

  // 4. Ambiguous copies with differing trails and tied SNR -> null
  {
    const correlator = new ReceiptPathCorrelator()
    correlator.setRadio(ownPublicKey)
    correlator.setChannelSecret(0, slotSecret)
    const ciphertext = encryptGroupText(slotSecret, 1700000400, 'Alice: Tied SNR')
    correlator.recordRxPush(rxPushPayload(20, 190, 0x15, 2, [0xa1, 0xb2], ciphertext), 1030)
    correlator.recordRxPush(rxPushPayload(20, 192, 0x15, 2, [0xc3, 0xd4], ciphertext), 1031)

    const tiedText = await correlator.match(ownPublicKey, {
      kind: 'channel-text',
      channelIndex: 0,
      senderTimestamp: 1700000400,
      textType: 0,
      text: 'Alice: Tied SNR',
      pathLength: 2,
      snrDb: 5,
    }, 1032)
    assert.equal(tiedText, null)
  }

  // 5. Duplicate copies that agree on hashWidth and hashes still resolve cleanly, while offline returns null
  {
    const correlator = new ReceiptPathCorrelator()
    correlator.setRadio(ownPublicKey)
    correlator.setChannelSecret(0, slotSecret)
    const ciphertext = encryptGroupText(slotSecret, 1700000500, 'Alice: Same trail')
    correlator.recordRxPush(rxPushPayload(20, 190, 0x15, 2, [0xa1, 0xb2], ciphertext), 1050)
    correlator.recordRxPush(rxPushPayload(20, 192, 0x15, 2, [0xa1, 0xb2], ciphertext), 1051)

    const agreed = await correlator.match(ownPublicKey, {
      kind: 'channel-text',
      channelIndex: 0,
      senderTimestamp: 1700000500,
      textType: 0,
      text: 'Alice: Same trail',
      pathLength: 2,
      snrDb: null,
    }, 1052)
    assert.deepEqual(agreed, { pathHashes: ['a1', 'b2'], hashWidth: 1 })

    const offline = await correlator.match(ownPublicKey, {
      kind: 'channel-text',
      channelIndex: 0,
      senderTimestamp: 1700000999,
      textType: 0,
      text: 'Bob: queued offline',
      pathLength: 2,
      snrDb: null,
    }, 1053)
    assert.equal(offline, null)
  }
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
    const dataPayload = encryptGroupData(secret, 0x0102, 'deadbeef')
    const tsBytes = [ts & 255, (ts >> 8) & 255, (ts >> 16) & 255, ts >>> 24]
    queued.push(
      [17, 20, 0, 0, 0, 2, 0, ...tsBytes, ...encode(text)],
      [17, 16, 0, 0, 0, 2, 0, 1, 0, 0, 0, ...encode('Bob: Offline queued')],
      [27, 16, 0, 0, 0, 2, 0x02, 0x01, 4, 0xde, 0xad, 0xbe, 0xef],
      [10],
    )
    emit([0x88, 20, 195, 0x15, 2, 0xa1, 0xb2, ...groupPayload])
    emit([0x88, 16, 195, 0x19, 2, 0xa1, 0xb2, ...dataPayload])
    emit([0x83])

    for (let i = 0; i < 500; i++) {
      if ((sync.getSnapshot().data?.messages.length ?? 0) === 3 && !sync.getSnapshot().syncing) break
      await new Promise((resolve) => setTimeout(resolve, 2))
    }

    const storage = await openRadioStorage(factory)
    try {
      const saved = await storage.read(radioKey)
      assert.equal(saved.messages.length, 3)
      assert.deepEqual(saved.messages[0].receipt.pathHashes, ['a1', 'b2'])
      assert.equal(saved.messages[0].receipt.hashWidth, 1)
      assert.equal(saved.messages[1].receipt.pathHashes, undefined)
      assert.equal(saved.messages[1].receipt.hashWidth, undefined)
      assert.equal(saved.messages[2].receipt.kind, 'channel-data')
      assert.equal(saved.messages[2].receipt.pathHashes, undefined)
      assert.equal(saved.messages[2].receipt.hashWidth, undefined)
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
