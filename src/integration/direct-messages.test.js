import assert from 'node:assert/strict'
import { test } from 'node:test'
import { IDBFactory } from 'fake-indexeddb'
import { expectedDirectAck } from '../radio/direct-message.ts'
import { openRadioStorage, radioKeyFromPublicKey, RadioStorageError } from '../storage/index.ts'
import { DirectMessages } from './direct-messages.ts'
import { buildReaction } from '../radio/reactions.ts'

const publicKey = 'ab'.repeat(32)
const key = radioKeyFromPublicKey(publicKey)
const recipient = 'bc'.repeat(32)
const options = { directAttempts: 2, floodAttempts: 1 }

class FixtureSource {
  snapshot = { phase: 'ready', device: { publicKey, name: 'Pigeon', capabilities: { firmwareProtocolVersion: 14 } } }
  listeners = new Set()
  pushes = new Set()
  sends = []
  channelSends = []
  resets = 0
  route = 'direct'
  onSend = async (send) => ({ route: this.route, expectedAck: send.code, timeoutMs: 1 })
  onChannelSend = async () => {}

  getSnapshot = () => this.snapshot
  subscribe = (listener) => { this.listeners.add(listener); return () => this.listeners.delete(listener) }
  subscribeToPushes = (listener) => { this.pushes.add(listener); return () => this.pushes.delete(listener) }
  async sendDirect(sender, target, timestamp, attempt, text) {
    const send = { sender, target, timestamp, attempt, text, code: await expectedDirectAck(sender, timestamp, attempt, text) }
    this.sends.push(send)
    return this.onSend(send)
  }
  async sendChannel(sender, index, channel, senderName, timestamp, text, scope, onRepeat) {
    const send = { sender, index, channel, senderName, timestamp, text, scope, onRepeat }
    this.channelSends.push(send)
    return this.onChannelSend(send)
  }
  async resetDirectPath() {
    this.resets++
    this.route = 'flood'
  }
  ack(code, roundTripMs = 42) {
    const payload = new Uint8Array(8)
    payload.set(Buffer.from(code, 'hex'))
    new DataView(payload.buffer).setUint32(4, roundTripMs, true)
    for (const listener of this.pushes) listener({ code: 0x82, payload })
  }
  phase(phase) {
    this.snapshot = { ...this.snapshot, phase }
    for (const listener of this.listeners) listener()
  }
}

async function waitFor(predicate) {
  for (let i = 0; i < 1000; i++) {
    if (predicate()) return
    await new Promise((resolve) => setTimeout(resolve, 2))
  }
  throw new Error('Timed out waiting for direct-message state')
}

async function fixture(open) {
  const factory = new IDBFactory()
  const source = new FixtureSource()
  const openStorage = open ? () => open(factory) : () => openRadioStorage(factory)
  const direct = new DirectMessages(source, openStorage, () => 5)
  await direct.load(publicKey)
  return { factory, source, direct, openStorage }
}

test('coalesces typing into one draft write and shares a save already in progress', async (t) => {
  const writes = []
  const { direct } = await fixture(async (factory) => {
    const storage = await openRadioStorage(factory)
    return { ...storage, update: (radio, update) => {
      if (update.draft) writes.push(update.draft)
      return storage.update(radio, update)
    } }
  })
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const id = `direct:${recipient}`
  for (const text of ['h', 'he', 'hey']) direct.editDraft(key, id, text)
  assert.equal(direct.getSnapshot().pending, 1)
  assert.equal(direct.draft(key, id), 'hey')
  t.mock.timers.tick(349)
  assert.equal(writes.length, 0)
  t.mock.timers.tick(1)
  assert.equal(direct.getSnapshot().pending, 1)
  await direct.saveDraft(key, id, 'hey')
  assert.equal(direct.getSnapshot().pending, 0)
  assert.deepEqual(writes, [{ conversationId: id, text: 'hey' }])
  direct.editDraft(key, id, 'before blur')
  direct.flushDraft(key, id)
  await direct.saveDraft(key, id, 'before blur')
  assert.equal(writes.length, 2)
  direct.editDraft(key, id, 'change before disabling autosave')
  assert.equal(direct.getSnapshot().pending, 1)
  direct.editDraft(key, id, 'only in this tab', false)
  assert.equal(direct.getSnapshot().pending, 0)
  direct.flushDrafts()
  t.mock.timers.tick(350)
  assert.equal(writes.length, 2)
  assert.equal(direct.draft(key, id), 'only in this tab')
})

test('DM reactions use native wire text and normal ACK/retry tracking without touching drafts', async () => {
  const { direct, source, openStorage } = await fixture()
  const storage = await openStorage()
  const stamp = 1704067200
  try {
    await storage.update(key, {
      contacts: [{ publicKey: recipient, name: 'Friend', details: { type: 1 } }],
      draft: { conversationId: `direct:${recipient}`, text: 'Keep composing' },
      messages: [{ id: 'target', conversationId: `direct:${recipient}`, sender: recipient, text: 'ok', timestamp: stamp * 1000,
        receipt: { kind: 'direct-text', receiptId: 'target', senderKeyPrefix: recipient.slice(0, 12), signatureHex: null,
          textType: 0, senderTimestamp: stamp, text: 'ok', pathLength: 255, snrDb: null } }],
    })
  } finally { storage.close() }
  await direct.load(key)
  source.onSend = async (send) => {
    if (source.sends.length === 2) setTimeout(() => source.ack(send.code), 0)
    return { route: 'direct', expectedAck: send.code, timeoutMs: 1 }
  }
  assert.equal(await direct.react(key, 'target', '👍', options), true)
  await waitFor(() => direct.getSnapshot().activeId === null)
  assert.equal(source.sends.length, 2)
  assert.ok(source.sends.every(({ text }) => text === '👍\nzgya0xt2'))
  const data = direct.getSnapshot().data
  assert.equal(data.messages.find(({ outgoing }) => outgoing).outgoing.status, 'delivered')
  assert.deepEqual(data.messages.find(({ id }) => id === 'target').reactions, [{ emoji: '👍', count: 1, senders: ['You'] }])
  assert.equal(direct.draft(key, `direct:${recipient}`), 'Keep composing')
})

test('channel reaction acceptance failures remain visible and late outcome saving does not retransmit', async () => {
  let fail = false
  const { direct, source, openStorage } = await fixture(async (factory) => {
    const storage = await openRadioStorage(factory)
    const change = storage.changeChannelMessage
    storage.changeChannelMessage = async (key, update) => {
      if (fail && update.kind === 'accepted') throw new Error('Write failed')
      return change(key, update)
    }
    return storage
  })
  const storage = await openStorage()
  try {
    await storage.update(key, {
      channels: [{ index: 1, name: 'Public' }], draft: { conversationId: 'channel:1', text: 'Keep composing' },
      messages: [{ id: 'target', conversationId: 'channel:1', sender: '', text: 'Alice: ok', timestamp: 1704067200000,
        receipt: { kind: 'channel-text', receiptId: 'target', channelIndex: 1, textType: 0, senderTimestamp: 1704067200,
          text: 'Alice: ok', pathLength: 255, snrDb: null } }],
    })
  } finally { storage.close() }
  await direct.load(key)
  fail = true
  assert.equal(await direct.react(key, 'target', '❤️', options), true)
  await waitFor(() => direct.getSnapshot().activeId === null)
  assert.equal(source.channelSends[0].text, await buildReaction('❤️', 'ok', 1704067200, 'Alice'))
  assert.equal(source.channelSends[0].senderName, 'Pigeon')
  assert.equal(direct.getSnapshot().pending, 1)
  assert.equal(direct.getSnapshot().data.messages.find(({ id }) => id === 'target').reactions, undefined)
  assert.equal(direct.draft(key, 'channel:1'), 'Keep composing')
  fail = false
  await direct.retrySaving()
  assert.equal(source.channelSends.length, 1)
  assert.deepEqual(direct.getSnapshot().data.messages.find(({ id }) => id === 'target').reactions,
    [{ emoji: '❤️', count: 1, senders: ['You'] }])
  source.phase('idle')
  assert.equal(await direct.react(key, 'target', '👍', options), false)
  assert.match(direct.getSnapshot().error, /Connect the selected radio/)
  assert.equal(source.channelSends.length, 1)
})

test('duplicate target wire identities stop a reaction before radio transmission', async () => {
  const { direct, source, openStorage } = await fixture()
  const storage = await openStorage()
  const text = 'Alice: ok'
  try {
    await storage.update(key, { channels: [{ index: 1, name: 'Public' }], messages: ['one', 'two'].map((id) => ({
      id, conversationId: 'channel:1', sender: '', text, timestamp: 1704067200000,
      receipt: { kind: 'channel-text', receiptId: id, channelIndex: 1, textType: 0, senderTimestamp: 1704067200,
        text, pathLength: 255, snrDb: null },
    })) })
  } finally { storage.close() }
  await direct.load(key)
  assert.equal(await direct.react(key, 'one', '👍', options), false)
  assert.match(direct.getSnapshot().error, /share this reaction identifier/)
  assert.equal(source.channelSends.length, 0)
})

test('draft saves reuse the reaction projection while preserving external message updates', async () => {
  const { direct, openStorage } = await fixture()
  const storage = await openStorage()
  const stamp = 1704067200
  const makeReceipt = (id, text) => ({
    id, conversationId: `direct:${recipient}`, sender: recipient, text, timestamp: stamp * 1000,
    receipt: { kind: 'direct-text', receiptId: id, senderKeyPrefix: recipient.slice(0, 12), signatureHex: null,
      textType: 0, senderTimestamp: stamp, text, pathLength: 255, snrDb: null },
  })
  try {
    await storage.update(key, {
      contacts: [{ publicKey: recipient, name: 'Friend', details: { type: 1 } }],
      messages: [makeReceipt('target', 'ok'), makeReceipt('reaction', await buildReaction('👍', 'ok', stamp, null))],
    })
    await direct.load(key)
    const segment = Intl.Segmenter.prototype.segment
    let segments = 0
    try {
      Intl.Segmenter.prototype.segment = function (...args) { segments++; return segment.apply(this, args) }
      await Promise.all(['a', 'ab', 'abc'].map((text) => direct.saveDraft(key, `direct:${recipient}`, text)))
      assert.equal(segments, 0, 'draft keystrokes must not reparse reaction history')
      assert.equal(direct.getSnapshot().pending, 0)
      assert.equal(direct.draft(key, `direct:${recipient}`), 'abc')
      await storage.update(key, { messages: [makeReceipt('new', 'new message')] })
      await direct.saveDraft(key, `direct:${recipient}`, 'abcd')
      assert.ok(segments > 0, 'an external receipt must invalidate the projection')
      const data = direct.getSnapshot().data
      assert.equal(data.messages.find(({ id }) => id === 'new').text, 'new message')
      assert.equal(data.messages.find(({ id }) => id === 'target').reactions[0].count, 1)
      assert.equal(direct.draft(key, `direct:${recipient}`), 'abcd')
    } finally { Intl.Segmenter.prototype.segment = segment }
  } finally { storage.close() }
})

test('reports cache read failures separately, retains prior data, and retries without losing other errors', async () => {
  let fail = false
  const { direct, source } = await fixture(async (factory) => {
    if (fail) throw new Error('Storage unavailable')
    return openRadioStorage(factory)
  })
  source.phase('idle')
  await direct.send(key, recipient, 'Unsent', options)
  const previous = direct.getSnapshot().data
  const previousError = direct.getSnapshot().error
  fail = true
  await direct.load(key)
  assert.deepEqual(direct.getSnapshot().cacheLoad, { state: 'error', message: 'Storage unavailable' })
  assert.equal(direct.getSnapshot().data, previous)
  assert.equal(direct.getSnapshot().error, previousError)
  fail = false
  await direct.load(key)
  assert.deepEqual(direct.getSnapshot().cacheLoad, { state: 'ready' })
  assert.equal(direct.getSnapshot().error, previousError)
  await direct.load('cc'.repeat(32))
  assert.deepEqual(direct.getSnapshot().cacheLoad, { state: 'ready' })
  assert.equal(direct.getSnapshot().data, null)
})

test('a disconnected send reports an error and preserves the draft without creating a message', async () => {
  const { source, direct, openStorage } = await fixture()
  source.phase('idle')
  assert.equal(await direct.send(key, recipient, 'Keep this draft', options), false)
  assert.match(direct.getSnapshot().error, /Connect the selected radio/)
  const storage = await openStorage()
  const data = await storage.read(key)
  assert.equal(data.drafts[0].text, 'Keep this draft')
  assert.equal(data.messages.length, 0)
  assert.equal(source.sends.length, 0)
  storage.close()
})

test('invalid message text is reported without sending or clearing the draft', async () => {
  const { source, direct } = await fixture()
  for (const text of ['NUL\0inside', '\ud800']) {
    await direct.saveDraft(key, `direct:${recipient}`, text)
    assert.equal(await direct.send(key, recipient, text, options), false)
    assert.match(direct.getSnapshot().error, /valid UTF-8 bytes without NUL/)
    assert.equal(direct.draft(key, `direct:${recipient}`), text)
  }
  assert.equal(direct.getSnapshot().data.messages.length, 0)
  assert.equal(source.sends.length, 0)
})

test('draft edits kept for this visit survive switching caches without writing to storage', async () => {
  const { source, direct, openStorage } = await fixture()
  const conversationId = `direct:${recipient}`
  await direct.saveDraft(key, conversationId, 'Previously saved')
  await direct.saveDraft(key, conversationId, 'Only in this tab', false)
  source.phase('idle')
  assert.equal(await direct.send(key, recipient, 'Updated in this tab', options, false), false)
  await direct.load('cc'.repeat(32))
  await direct.load(key)
  assert.equal(direct.draft(key, conversationId), 'Updated in this tab')
  const storage = await openStorage()
  const data = await storage.read(key)
  assert.equal(data.drafts[0].text, 'Previously saved')
  assert.equal(data.messages.length, 0)
  storage.close()
})

test('exposes nonempty visit drafts per radio and notifies when their membership changes', async () => {
  const { direct, openStorage } = await fixture()
  const otherKey = radioKeyFromPublicKey('cc'.repeat(32))
  const conversation = `direct:${recipient}`
  let changes = 0
  const unsubscribe = direct.subscribe(() => { changes++ })
  await direct.saveDraft(key, conversation, 'Private', false)
  assert.deepEqual(direct.inMemoryDraftIds(key), [conversation])
  assert.equal(changes, 1)
  await direct.saveDraft(key, conversation, 'Private edit', false)
  assert.equal(changes, 2)
  await direct.saveDraft(key, 'channel:3', 'Channel draft', false)
  await direct.saveDraft(otherKey, 'channel:3', 'Other radio', false)
  assert.deepEqual(direct.inMemoryDraftIds(key), [conversation, 'channel:3'])
  assert.deepEqual(direct.inMemoryDraftIds(otherKey), ['channel:3'])
  await direct.saveDraft(key, conversation, '', false)
  assert.deepEqual(direct.inMemoryDraftIds(key), ['channel:3'])
  assert.equal(changes, 5)
  unsubscribe()
  const storage = await openStorage()
  assert.equal(await storage.read(key), null)
  assert.equal(await storage.read(otherKey), null)
  storage.close()
})

test('clearing a persisted draft as the first visit edit notifies controlled consumers', async () => {
  const { direct, openStorage } = await fixture()
  const conversation = `direct:${recipient}`
  await direct.saveDraft(key, conversation, 'Previously saved')
  await direct.load(key)
  let changes = 0
  const unsubscribe = direct.subscribe(() => { changes++ })

  await direct.saveDraft(key, conversation, '', false)

  assert.equal(direct.draft(key, conversation), '')
  assert.equal(changes, 1)
  unsubscribe()
  const storage = await openStorage()
  try { assert.equal((await storage.read(key)).drafts[0].text, 'Previously saved') }
  finally { storage.close() }
})

test('a 158-byte message remains intact across all direct and flood attempts', async () => {
  const { source, direct } = await fixture()
  const text = 'é'.repeat(79)
  assert.equal(await direct.send(key, recipient, text, { directAttempts: 4, floodAttempts: 4 }), true)
  await waitFor(() => direct.getSnapshot().activeId === null)
  assert.deepEqual(source.sends.map(({ attempt }) => attempt), [0, 1, 2, 3, 4, 5, 6, 7])
  assert.ok(source.sends.every((send) => send.text === text))
  assert.equal(source.resets, 1)
  assert.equal(direct.getSnapshot().data.messages[0].outgoing.status, 'failed')
})

test('retries through direct and flood attempts, then retries the same message with an early ACK', async () => {
  const { source, direct } = await fixture()
  const states = new Set()
  direct.subscribe(() => {
    const message = direct.getSnapshot().data?.messages[0]
    if (message?.outgoing) states.add(message.outgoing.status)
  })
  assert.equal(await direct.send(key, recipient, 'Hello', options), true)
  await waitFor(() => direct.getSnapshot().activeId === null)
  const failed = direct.getSnapshot().data.messages[0]
  assert.equal(failed.outgoing.status, 'failed')
  assert.equal(failed.outgoing.attempt, 3)
  assert.equal(failed.outgoing.route, 'flood')
  assert.deepEqual(source.sends.map((send) => send.attempt), [0, 1, 2])
  assert.equal(source.resets, 1)
  assert.ok(states.has('sending'))
  assert.ok(states.has('sent'))

  source.onSend = async (send) => {
    source.ack(send.code)
    return { route: 'direct', expectedAck: send.code, timeoutMs: 1 }
  }
  assert.equal(await direct.retry(key, failed.id, { directAttempts: 1, floodAttempts: 0 }), true)
  await waitFor(() => direct.getSnapshot().activeId === null)
  const delivered = direct.getSnapshot().data.messages[0]
  assert.equal(direct.getSnapshot().data.messages.length, 1)
  assert.equal(delivered.id, failed.id)
  assert.equal(delivered.outgoing.status, 'delivered')
  assert.equal(delivered.outgoing.roundTripMs, 42)
  assert.ok(delivered.outgoing.wireTimestamp > failed.outgoing.wireTimestamp)
})

test('cancellation stops further attempts and a later acknowledgement still delivers the message', async () => {
  const { source, direct } = await fixture()
  let finishSend
  source.onSend = (send) => new Promise((resolve) => {
    finishSend = () => resolve({ route: 'direct', expectedAck: send.code, timeoutMs: 1 })
  })
  assert.equal(await direct.send(key, recipient, 'Cancel me', options), true)
  await waitFor(() => typeof finishSend === 'function')
  direct.cancel()
  finishSend()
  await waitFor(() => direct.getSnapshot().activeId === null)
  assert.equal(source.sends.length, 1)
  assert.match(direct.getSnapshot().data.messages[0].outgoing.error, /Cancelled/)
  source.ack(source.sends[0].code)
  await waitFor(() => direct.getSnapshot().data.messages[0].outgoing.status === 'delivered')
})

test('does not trust an early ACK when the radio returns a different expected code', async () => {
  const { source, direct } = await fixture()
  source.onSend = async (send) => {
    source.ack(send.code)
    return { route: 'direct', expectedAck: 'deadbeef', timeoutMs: 1 }
  }
  await direct.send(key, recipient, 'Wrong ACK', options)
  await waitFor(() => direct.getSnapshot().activeId === null)
  const message = direct.getSnapshot().data.messages[0]
  assert.equal(message.outgoing.status, 'failed')
  assert.match(message.outgoing.error, /unexpected acknowledgement/)
  assert.equal(source.sends.length, 1)
})

test('stops after a post-send storage failure and retries saved ACK updates without retransmitting', async () => {
  let failAccepted = true
  const { source, direct } = await fixture(async (factory) => {
    const storage = await openRadioStorage(factory)
    return {
      ...storage,
      changeDirect: async (target, change) => {
        if (failAccepted && change.kind === 'accepted') throw new RadioStorageError('write', 'Disk unavailable')
        return storage.changeDirect(target, change)
      },
    }
  })
  source.onSend = async (send) => {
    source.ack(send.code)
    return { route: 'direct', expectedAck: send.code, timeoutMs: 1 }
  }
  await direct.send(key, recipient, 'Save the ACK', options)
  await waitFor(() => direct.getSnapshot().activeId === null)
  assert.equal(source.sends.length, 1)
  assert.ok(direct.getSnapshot().pending > 0)
  failAccepted = false
  await direct.retrySaving()
  assert.equal(direct.getSnapshot().pending, 0)
  assert.equal(direct.getSnapshot().data.messages[0].outgoing.status, 'delivered')
  assert.equal(source.sends.length, 1)
})

test('keeps unsaved draft edits in memory until a successful save', async () => {
  let failDraft = true
  const { direct, openStorage } = await fixture(async (factory) => {
    const storage = await openRadioStorage(factory)
    return {
      ...storage,
      update: async (target, update) => {
        if (failDraft && update.draft) throw new RadioStorageError('write', 'Disk unavailable')
        return storage.update(target, update)
      },
    }
  })
  const conversation = `direct:${recipient}`
  await assert.rejects(direct.saveDraft(key, conversation, 'Unsaved text'), /Disk unavailable/)
  assert.equal(direct.draft(key, conversation), 'Unsaved text')
  assert.deepEqual(direct.inMemoryDraftIds(key), [conversation])
  assert.equal(direct.getSnapshot().pending, 1)
  await direct.saveDraft(key, conversation, '', false)
  assert.deepEqual(direct.inMemoryDraftIds(key), [])
  await direct.saveDraft(key, conversation, 'Visit-only edit', false)
  assert.deepEqual(direct.inMemoryDraftIds(key), [conversation])
  failDraft = false
  await direct.retrySaving()
  const storage = await openStorage()
  assert.equal((await storage.read(key)).drafts[0].text, 'Unsaved text')
  assert.equal(direct.draft(key, conversation), 'Visit-only edit')
  assert.equal(direct.getSnapshot().pending, 0)
  storage.close()
})

test('interrupted messages require manual retry, but retain late ACK matching', async () => {
  const factory = new IDBFactory()
  const storage = await openRadioStorage(factory)
  const sendOptions = { directAttempts: 1, floodAttempts: 0 }
  const started = await storage.changeDirect(key, {
    kind: 'begin', id: 'interrupted', recipient, text: 'Hello', options: sendOptions, now: 100_000,
  })
  const timestamp = started.message.outgoing.wireTimestamp
  const code = await expectedDirectAck(publicKey, timestamp, 0, 'Hello')
  await storage.changeDirect(key, { kind: 'attempt', id: 'interrupted', wireTimestamp: timestamp, attempt: 1, code })
  await storage.changeDirect(key, { kind: 'accepted', id: 'interrupted', wireTimestamp: timestamp, attempt: 1, code, route: 'direct' })
  storage.close()

  const source = new FixtureSource()
  const direct = new DirectMessages(source, () => openRadioStorage(factory), () => 5)
  await direct.load(publicKey)
  assert.equal(direct.getSnapshot().data.messages[0].outgoing.status, 'failed')
  assert.equal(source.sends.length, 0)
  source.ack(code)
  await waitFor(() => direct.getSnapshot().data.messages[0].outgoing.status === 'delivered')
})

test('channel messages are saved before radio acceptance and resends preserve the current draft', async () => {
  const { source, direct, openStorage } = await fixture()
  const storage = await openStorage()
  await storage.update(key, { channels: [{ index: 0, name: 'Public' }] })
  await direct.load(publicKey)
  source.onChannelSend = async ({ onRepeat }) => {
    const data = await storage.read(key)
    assert.equal(data.messages.at(-1).channelOutgoing.status, 'sending')
    onRepeat()
  }
  assert.equal(await direct.sendChannel(key, 0, 'Public', 'Hello'), true)
  await waitFor(() => direct.getSnapshot().activeId === null)
  let data = await storage.read(key)
  assert.equal(data.messages[0].channelOutgoing.status, 'accepted')
  assert.equal(data.messages[0].channelOutgoing.heardRepeats, 1)
  assert.equal(data.messages[0].outgoing, undefined)
  assert.deepEqual(source.channelSends.map(({ channel, senderName, text }) => ({ channel, senderName, text })),
    [{ channel: 'Public', senderName: 'Pigeon', text: 'Hello' }])
  await direct.saveDraft(key, 'channel:0', 'A different draft')
  assert.equal(await direct.sendChannel(key, 0, 'Public', 'Hello', true, true), true)
  await waitFor(() => direct.getSnapshot().activeId === null)
  data = await storage.read(key)
  assert.equal(data.messages.length, 2)
  assert.ok(data.messages[1].channelOutgoing.wireTimestamp > data.messages[0].channelOutgoing.wireTimestamp)
  assert.deepEqual(data.drafts, [{ conversationId: 'channel:0', text: 'A different draft' }])
  storage.close()
})

test('channel sending preserves drafts on disconnect or invalid bytes and marks ambiguous outcomes', async () => {
  const { source, direct, openStorage } = await fixture()
  const storage = await openStorage()
  await storage.update(key, { channels: [{ index: 0, name: 'Public' }] })
  await direct.load(publicKey)
  source.phase('idle')
  assert.equal(await direct.sendChannel(key, 0, 'Public', 'Keep me'), false)
  assert.equal(direct.draft(key, 'channel:0'), 'Keep me')
  assert.equal(source.channelSends.length, 0)
  source.phase('ready')
  assert.equal(await direct.sendChannel(key, 0, 'Public', 'a'.repeat(153)), false)
  assert.equal(source.channelSends.length, 0)
  source.onChannelSend = async () => { throw new Error('Response timed out') }
  assert.equal(await direct.sendChannel(key, 0, 'Public', 'Maybe sent'), true)
  await waitFor(() => direct.getSnapshot().activeId === null)
  const message = (await storage.read(key)).messages[0]
  assert.equal(message.channelOutgoing.status, 'uncertain')
  assert.match(message.channelOutgoing.error, /may have been transmitted/)
  storage.close()
})

test('failed channel outcome persistence retries without retransmission', async () => {
  let failAccepted = true
  const { source, direct, openStorage } = await fixture(async (factory) => {
    const storage = await openRadioStorage(factory)
    return {
      ...storage,
      changeChannelMessage: async (radio, change) => {
        if (failAccepted && change.kind === 'accepted') {
          failAccepted = false
          throw new RadioStorageError('write', 'Disk unavailable')
        }
        return storage.changeChannelMessage(radio, change)
      },
    }
  })
  const storage = await openStorage()
  await storage.update(key, { channels: [{ index: 0, name: 'Public' }] })
  await direct.load(publicKey)
  assert.equal(await direct.sendChannel(key, 0, 'Public', 'Hello'), true)
  await waitFor(() => direct.getSnapshot().activeId === null)
  assert.equal(direct.getSnapshot().pending, 1)
  assert.equal(source.channelSends.length, 1)
  await direct.retrySaving()
  assert.equal(direct.getSnapshot().pending, 0)
  assert.equal((await storage.read(key)).messages[0].channelOutgoing.status, 'accepted')
  assert.equal(source.channelSends.length, 1)
  storage.close()
})

test('a late channel send outcome stays under its captured radio identity', async () => {
  const { source, direct, openStorage } = await fixture()
  const storage = await openStorage()
  const otherKey = radioKeyFromPublicKey('cd'.repeat(32))
  await storage.update(key, { channels: [{ index: 0, name: 'Public' }] })
  await storage.update(otherKey, { channels: [{ index: 0, name: 'Other' }] })
  await direct.load(key)
  let release
  let entered
  const blocked = new Promise((resolve) => { release = resolve })
  const started = new Promise((resolve) => { entered = resolve })
  source.onChannelSend = async () => { entered(); await blocked }
  assert.equal(await direct.sendChannel(key, 0, 'Public', 'Hello'), true)
  await started
  source.phase('idle')
  source.snapshot = { phase: 'ready', device: { publicKey: otherKey, name: 'Other', capabilities: { firmwareProtocolVersion: 14 } } }
  source.phase('ready')
  await direct.load(otherKey)
  release()
  await waitFor(() => direct.getSnapshot().activeId === null)
  assert.equal((await storage.read(key)).messages[0].channelOutgoing.status, 'accepted')
  assert.deepEqual((await storage.read(otherKey)).messages, [])
  assert.equal(direct.getSnapshot().key, otherKey)
  storage.close()
})

test('channel sends capture scope atomically and deliberate resends use the current setting', async () => {
  const { source, direct, openStorage } = await fixture()
  const storage = await openStorage()
  await storage.update(key, {
    channels: [{ index: 0, name: 'Public' }],
    channelScope: { index: 0, channelName: 'Public', scope: { mode: 'region', name: '#North' } },
  })
  await direct.load(key)
  source.onChannelSend = async (send) => {
    assert.deepEqual((await storage.read(key)).messages.at(-1).channelOutgoing.scope, send.scope)
  }
  assert.equal(await direct.sendChannel(key, 0, 'Public', 'Hello'), true)
  await waitFor(() => direct.getSnapshot().activeId === null)
  assert.deepEqual(source.channelSends[0].scope, { mode: 'region', name: '#North' })
  await storage.update(key, { channelScope: { index: 0, channelName: 'Public', scope: { mode: 'unscoped' } } })
  assert.equal(await direct.sendChannel(key, 0, 'Public', 'Hello', true, true), true)
  await waitFor(() => direct.getSnapshot().activeId === null)
  assert.deepEqual(source.channelSends[1].scope, { mode: 'unscoped' })
  source.snapshot.device.capabilities.firmwareProtocolVersion = 11
  assert.equal(await direct.sendChannel(key, 0, 'Public', 'Keep this'), false)
  assert.match(direct.getSnapshot().error, /v12/)
  assert.equal(direct.draft(key, 'channel:0'), 'Keep this')
  assert.equal(source.channelSends.length, 2)
  storage.close()
})
