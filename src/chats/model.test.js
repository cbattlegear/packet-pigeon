import assert from 'node:assert/strict'
import { test } from 'node:test'
import { buildMessageRoutePath, conversations, formatReceiptPathLabel, messageDay, messageVisibility, oldestUnreadReceipt, possibleRepeats, receiptPathDescription, searchChatHistory, searchMessages, unreadReceipts } from './model.ts'

const details = {
  type: 1, flags: 0, pathLength: 255, pathHex: '', lastAdvertisedAt: 0,
  latitude: 0, longitude: 0, lastModifiedAt: 0,
}
const first = '010203040506' + 'aa'.repeat(26)
const second = '010203040506' + 'bb'.repeat(26)
const receipt = {
  kind: 'direct-text', receiptId: 'one', senderKeyPrefix: '010203040506', signatureHex: null,
  textType: 0, senderTimestamp: 123, text: 'Hello', pathLength: 0, snrDb: null,
}
const received = {
  id: 'one', conversationId: 'direct:010203040506', sender: '010203040506',
  timestamp: 123000, text: 'Hello', receipt,
}

test('describes the encoded path hash width without inventing paths or decoding reserved values', () => {
  assert.equal(receiptPathDescription(0x01), '1 path hop · 1-byte path hashes')
  assert.equal(receiptPathDescription(0x45), '5 path hops · 2-byte path hashes')
  assert.equal(receiptPathDescription(0x8a), '10 path hops · 3-byte path hashes')
  assert.equal(receiptPathDescription(0xff), 'Direct receipt')
  assert.equal(receiptPathDescription(0xc1), 'Unsupported path metadata')
  assert.equal(receiptPathDescription(256), 'Unsupported path metadata')
})

test('joins a uniquely identified sender with its contact and preserves repeated receipts', () => {
  const data = {
    contacts: [{ publicKey: first, name: 'Pigeon', details }], channels: [],
    messages: [received, { ...received, id: 'two', receipt: { ...receipt, receiptId: 'two' } }],
    drafts: [], preferences: null, contactPreferences: [{ publicKey: first, customName: 'Friend', favorite: false }],
  }
  const items = conversations(data)
  assert.equal(items.length, 1)
  assert.equal(items[0].title, 'Friend')
  assert.equal(items[0].recipient, first)
  assert.deepEqual(items[0].messages.map((message) => message.id), ['one', 'two'])
  assert.deepEqual([...possibleRepeats(items[0].messages)], ['two'])
})

test('possible repeats are hidden only on request and remain recoverable', () => {
  const repeated = { ...received, id: 'two', receipt: { ...receipt, receiptId: 'two', pathLength: 3 } }
  const distinct = {
    ...received, id: 'three', timestamp: 124000,
    receipt: { ...receipt, receiptId: 'three', senderTimestamp: 124 },
  }
  const otherSender = {
    ...received, id: 'four', receipt: { ...receipt, receiptId: 'four', senderKeyPrefix: '0708090a0b0c' },
  }
  const messages = [received, repeated, distinct, otherSender]
  const shown = messageVisibility(messages, false)
  assert.deepEqual(shown.visible.map(({ id }) => id), ['one', 'two', 'three', 'four'])
  assert.deepEqual([...shown.repeats], ['two'])
  assert.deepEqual(messageVisibility(messages, true).visible.map(({ id }) => id), ['one', 'three', 'four'])
  assert.deepEqual(messageVisibility(messages, false).visible.map(({ id }) => id), ['one', 'two', 'three', 'four'])
  assert.deepEqual(messages.map(({ id }) => id), ['one', 'two', 'three', 'four'])
})

test('does not attribute an ambiguous sender or enable sending to colliding contacts', () => {
  const data = {
    contacts: [
      { publicKey: first, name: 'One', details },
      { publicKey: second, name: 'Two', details },
    ],
    channels: [{ index: 0, name: 'Public' }],
    messages: [
      received,
      { id: 'channel', conversationId: 'channel:0', sender: '', timestamp: 124000, text: 'Public message' },
      { id: 'raw', conversationId: 'unsupported', sender: '', timestamp: null, text: '', rawHex: '5501' },
    ],
    drafts: [], preferences: null,
  }
  const items = conversations(data)
  assert.equal(items.find((item) => item.id === `direct:${first}`).recipient, null)
  assert.equal(items.find((item) => item.id === `direct:${second}`).recipient, null)
  assert.deepEqual(items.find((item) => item.id === 'direct:010203040506').messages, [received])
  assert.equal(items.find((item) => item.id === 'channel:0').title, 'Public')
  assert.equal(items.find((item) => item.id === 'unsupported').messages[0].rawHex, '5501')
})

test('blocked channel names hide receipts without hiding direct or unattributed messages', () => {
  const channelReceipt = {
    kind: 'channel-text', receiptId: 'channel', channelIndex: 0, textType: 0,
    senderTimestamp: 123, text: 'Alice: hello', pathLength: 0, snrDb: null,
  }
  const channel = {
    id: 'channel', conversationId: 'channel:0', sender: '', timestamp: 123000,
    text: channelReceipt.text, receipt: channelReceipt,
  }
  const unattributed = {
    ...channel, id: 'unknown', text: 'no prefix',
    receipt: { ...channelReceipt, receiptId: 'unknown', text: 'no prefix' },
  }
  const direct = { ...received, text: 'Alice: direct message' }
  const data = {
    contacts: [], channels: [{ index: 0, name: 'Public' }],
    messages: [channel, unattributed, direct], drafts: [], preferences: null, blockedChannelSenders: ['Alice'],
  }
  const items = conversations(data)
  const conversation = items.find((item) => item.id === 'channel:0')
  assert.deepEqual(conversation.messages.map(({ id }) => id), ['unknown'])
  assert.deepEqual(unreadReceipts(conversation.messages, new Set(['unknown'])), [])
  assert.equal(items.find((item) => item.id.startsWith('direct:')).messages.length, 1)
  const restored = conversations({ ...data, blockedChannelSenders: [] })
    .find((item) => item.id === 'channel:0')
  assert.deepEqual(restored.messages.map(({ id }) => id), ['channel', 'unknown'])
  assert.deepEqual(unreadReceipts(restored.messages, new Set(['unknown'])).map(({ id }) => id), ['channel'])
  assert.equal(data.messages.length, 3)
})

test('the oldest unread receipt uses cached timestamps when receive times are unavailable', () => {
  const undated = { ...received, id: 'undated', timestamp: null }
  const oldest = { ...received, id: 'oldest', timestamp: 100000 }
  const sent = { ...received, id: 'sent', timestamp: 99000, outgoing: {} }
  const read = { ...received, id: 'read', timestamp: 98000 }
  const unread = unreadReceipts([undated, received, oldest, sent, read], new Set([read.id]))
  assert.deepEqual(unread.map(({ id }) => id), [undated.id, received.id, oldest.id])
  assert.equal(oldestUnreadReceipt(unread), oldest)
})

test('orders channel activity by local send and receive time with stable ties and legacy fallback', () => {
  const message = (id, timestamp, fields = {}) => ({
    id, conversationId: 'channel:0', sender: '', text: `Mesh ${id}`, timestamp, ...fields,
  })
  const legacy = message('legacy', 90000)
  const sent = message('sent', 200250, { channelOutgoing: { status: 'accepted' } })
  const slowClock = message('slow', 80000, { receivedAt: 200250 })
  const fastClock = message('fast', 800000, { receivedAt: 202250 })
  const otherChannel = message('other', 203000, { conversationId: 'channel:1', receivedAt: Infinity })
  const data = { contacts: [], channels: [{ index: 0, name: 'Mesh' }, { index: 1, name: 'Other' }],
    messages: [otherChannel, legacy, sent, slowClock, fastClock], drafts: [], preferences: null }
  const ordered = conversations(data)
  assert.deepEqual(ordered.map(({ id }) => id), ['channel:1', 'channel:0'])
  assert.deepEqual(ordered[1].messages.map(({ id }) => id), ['legacy', 'sent', 'slow', 'fast'])
  assert.equal(oldestUnreadReceipt(unreadReceipts(ordered[1].messages, new Set())), legacy)
  assert.deepEqual(searchChatHistory(ordered, 'mesh').map(({ message }) => message.id), ['other', 'fast', 'sent', 'slow', 'legacy'])
})

test('orders cached history by time and searches without modifying receipts', () => {
  const later = { ...received, id: 'later', timestamp: 200000, text: 'Radio Pigeon' }
  const undated = { ...received, id: 'undated', timestamp: null, text: 'Unknown' }
  const data = { contacts: [], channels: [], messages: [later, undated, received], drafts: [], preferences: null }
  const messages = conversations(data)[0].messages
  assert.deepEqual(messages.map(({ id }) => id), ['one', 'later', 'undated'])
  assert.deepEqual(searchMessages(messages, ' PIGEON ').map(({ id }) => id), ['later'])
  assert.deepEqual(searchMessages(messages, ' ').map(({ id }) => id), ['one', 'later', 'undated'])
  assert.equal(messageDay(null), null)
  assert.equal(messageDay(Infinity), null)
  assert.equal(messageDay(new Date(2026, 0, 3, 10).getTime()), messageDay(new Date(2026, 0, 3, 23).getTime()))
  assert.notEqual(messageDay(new Date(2026, 0, 3).getTime()), messageDay(new Date(2026, 0, 4).getTime()))
  assert.deepEqual(data.messages.map(({ id }) => id), ['later', 'undated', 'one'])
})

test('keeps a draft accessible when its contact or channel is no longer cached', () => {
  const data = {
    contacts: [], channels: [], messages: [], preferences: null,
    drafts: [{ conversationId: `direct:${first}`, text: 'Unsent' }, { conversationId: 'channel:3', text: 'Draft' }],
  }
  const items = conversations(data)
  assert.equal(items.find((item) => item.id === `direct:${first}`).recipient, null)
  assert.equal(items.find((item) => item.id === 'channel:3').channel, null)
})

test('excludes repeater CLI replies and repeater direct conversations while preserving room, sensor, and companion behavior', () => {
  const repeater = '22'.repeat(32)
  const collidingRepeaterA = 'c0c0c0c0c0c0' + '11'.repeat(26)
  const collidingRepeaterB = 'c0c0c0c0c0c0' + '22'.repeat(26)
  const mixedCompanion = 'd0d0d0d0d0d0' + '11'.repeat(26)
  const mixedRepeater = 'd0d0d0d0d0d0' + '22'.repeat(26)
  const unsavedRepeater = 'e0e0e0e0e0e0' + '33'.repeat(26)
  const room = '33'.repeat(32)
  const sensor = '44'.repeat(32)
  const companion = '11'.repeat(32)
  const cli = (id, keyOrPrefix, text, textType = 1) => ({
    id, conversationId: `direct:${keyOrPrefix}`, sender: keyOrPrefix.slice(0, 12),
    timestamp: 200000, text,
    receipt: { kind: 'direct-text', receiptId: id, senderKeyPrefix: keyOrPrefix.slice(0, 12),
      signatureHex: null, textType, senderTimestamp: 200, text, pathLength: 0, snrDb: null },
  })
  const data = {
    contacts: [
      { publicKey: repeater, name: '⚔️ BTG Roof', details: { ...details, type: 2 } },
      { publicKey: collidingRepeaterA, name: 'Ridge A', details: { ...details, type: 2 } },
      { publicKey: collidingRepeaterB, name: 'Ridge B', details: { ...details, type: 2 } },
      { publicKey: mixedCompanion, name: 'Mixed Companion', details: { ...details, type: 1 } },
      { publicKey: mixedRepeater, name: 'Mixed Repeater', details: { ...details, type: 2 } },
      { publicKey: room, name: 'Study room', details: { ...details, type: 3 } },
      { publicKey: sensor, name: 'Creek sensor', details: { ...details, type: 4 } },
      { publicKey: companion, name: 'Friend', details: { ...details, type: 1 } },
    ],
    discoveries: [
      { publicKey: unsavedRepeater, heardAt: 1000, type: 2 },
    ],
    channels: [],
    drafts: [
      { conversationId: `direct:${repeater}`, text: 'Stale repeater draft' },
      { conversationId: `direct:${collidingRepeaterA.slice(0, 12)}`, text: 'Stale colliding repeater draft' },
      { conversationId: `direct:${unsavedRepeater}`, text: 'Stale removed repeater draft' },
    ],
    preferences: { selectedConversationId: `direct:${repeater}` },
    messages: [
      cli('rep-prefix', repeater.slice(0, 12), 'NM|Elecrow ThinkNode M6'),
      cli('rep-cached-full', repeater, 'VR|1.6.0'),
      cli('rep-colliding', collidingRepeaterA.slice(0, 12), 'NM|Ridge Relay'),
      cli('rep-unsaved-prefix', unsavedRepeater.slice(0, 12), 'NM|Removed Repeater'),
      cli('rep-unsaved-full', unsavedRepeater, 'VR|1.5.0'),
      cli('mixed-collision', mixedCompanion.slice(0, 12), 'Ambiguous sender', 0),
      cli('room-reply', room.slice(0, 12), '> allow.read.only off'),
      cli('sensor-reply', sensor.slice(0, 12), 'Settings updated'),
      cli('companion-cli', companion.slice(0, 12), 'Companion command reply'),
    ],
  }
  const items = conversations(data, [`direct:${repeater.slice(0, 12)}`])
  assert.deepEqual(items.map(({ id }) => id).sort(), [
    `direct:${companion}`,
    `direct:${mixedCompanion}`,
    `direct:${mixedCompanion.slice(0, 12)}`,
    `direct:${room}`,
    `direct:${sensor}`,
  ].sort())
  assert.equal(items.find((item) => item.id === `direct:${room}`)?.messages[0]?.id, 'room-reply')
  assert.equal(items.find((item) => item.id === `direct:${sensor}`)?.messages[0]?.id, 'sensor-reply')
  assert.equal(items.find((item) => item.id === `direct:${companion}`)?.messages[0]?.id, 'companion-cli')
  assert.equal(items.find((item) => item.id === `direct:${mixedCompanion.slice(0, 12)}`)?.recipient, null)
  assert.deepEqual(searchChatHistory(items, 'ThinkNode'), [])
  assert.deepEqual(searchChatHistory(items, 'Removed Repeater'), [])
})

test('formats compact receipt path labels and builds mappable end-to-end routes', () => {
  const nodes = [
    { publicKey: '010203040506' + 'aa'.repeat(26), name: 'Alice', position: { lat: 40.1, lon: -90.2 } },
    { publicKey: 'a1' + '11'.repeat(31), name: 'Hilltop Repeater Station North', position: { lat: 40.05, lon: -90.15 } },
    { publicKey: 'b2' + '22'.repeat(31), name: 'Valley', position: { lat: 40.0, lon: -90.1 } },
  ]
  const selfNode = { label: 'Base Radio', position: { lat: 39.95, lon: -90.05 } }

  assert.equal(formatReceiptPathLabel({ ...receipt, pathLength: 2, pathHashes: ['a1', 'b2'], hashWidth: 1 }, nodes),
    '2 hops · Hilltop Repeater … → Valley')
  assert.equal(formatReceiptPathLabel({
    ...receipt, pathLength: 5, pathHashes: ['a1', 'b2', 'c3', 'd4', 'e5'], hashWidth: 1,
  }, nodes), '5 hops · Hilltop Repeater … → Valley → … → e5')
  assert.equal(formatReceiptPathLabel({ ...receipt, pathLength: 0xff }, nodes), 'Direct')
  assert.equal(formatReceiptPathLabel({ ...receipt, pathLength: 0 }, nodes), '0 hops')
  assert.equal(formatReceiptPathLabel({ ...receipt, pathLength: 3 }, nodes), '3 hops')

  const dmWithHops = {
    ...received,
    receipt: { ...receipt, pathLength: 2, pathHashes: ['a1', 'c9'], hashWidth: 1 },
  }
  const builtDm = buildMessageRoutePath(dmWithHops, 'Alice', nodes, selfNode, true)
  assert.equal(builtDm.mappable, true)
  assert.equal(builtDm.path.title, 'Message route · Alice')
  assert.deepEqual(builtDm.path.points, [
    { label: 'Alice', position: { lat: 40.1, lon: -90.2 } },
    { label: 'Hilltop Repeater Station North', position: { lat: 40.05, lon: -90.15 } },
    { label: 'c9', position: null },
    { label: 'Base Radio', position: { lat: 39.95, lon: -90.05 } },
  ])

  const directZeroHop = buildMessageRoutePath({
    ...received,
    receipt: { ...receipt, pathLength: 0xff },
  }, 'Alice', nodes, selfNode, true)
  assert.equal(directZeroHop.mappable, true)
  assert.deepEqual(directZeroHop.path.points.map(({ label }) => label), ['Alice', 'Base Radio'])

  const multiHopWithoutHashes = buildMessageRoutePath({
    ...received,
    receipt: { ...receipt, pathLength: 2 },
  }, 'Alice', nodes, selfNode, true)
  assert.equal(multiHopWithoutHashes.mappable, false)

  const unpositioned = buildMessageRoutePath({
    ...received,
    receipt: { ...receipt, senderKeyPrefix: 'deadbeef0000', pathLength: 1, pathHashes: ['f9'], hashWidth: 1 },
  }, 'Unknown', nodes, null, true)
  assert.equal(unpositioned.mappable, false)
  assert.deepEqual(unpositioned.path.points, [{ label: 'f9', position: null }])
})

