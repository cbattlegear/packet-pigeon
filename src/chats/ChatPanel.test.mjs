import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { createServer } from 'vite'
import { defaultPreferences } from '../preferences/appPreferences.ts'
import { correlateChannelObservations, matchingChannelReceipts, messageVisibility } from './model.ts'

function channelReceipt(id, changes = {}) {
  const receipt = {
    kind: 'channel-text', receiptId: id, channelIndex: 1, senderTimestamp: 123,
    textType: 0, text: 'Alice: hello', pathLength: 1, snrDb: 2, ...changes,
  }
  return { id, receipt, conversationId: `channel:${receipt.channelIndex}`, sender: '', timestamp: 123000, text: receipt.text }
}

test('matches channel receipts without losing them or conflating distinct content', () => {
  const first = channelReceipt('first')
  const second = channelReceipt('second', { pathLength: 0xff, snrDb: null })
  const third = channelReceipt('third', { pathLength: 0x42 })
  const others = [
    channelReceipt('channel', { channelIndex: 2 }),
    channelReceipt('time', { senderTimestamp: 124 }),
    channelReceipt('type', { textType: 1 }),
    channelReceipt('text', { text: 'Alice: other' }),
  ]
  const messages = [first, second, third, ...others]
  const matches = matchingChannelReceipts(messages)
  assert.deepEqual(matches.get('first').map(({ id }) => id), ['first', 'second', 'third'])
  assert.deepEqual(matches.get('third').map(({ id }) => id), ['first', 'second', 'third'])
  for (const other of others) assert.equal(matches.has(other.id), false)
  assert.deepEqual(messageVisibility(messages, true).visible.map(({ id }) => id),
    ['first', 'channel', 'time', 'type', 'text'])
  assert.equal(messages.length, 7)
})

test('correlates live observations by exact fields and flags ambiguous saved messages', () => {
  const first = channelReceipt('first')
  const duplicate = channelReceipt('duplicate')
  const different = channelReceipt('different', { senderTimestamp: 124 })
  const outgoing = {
    id: 'outgoing', conversationId: 'channel:1', text: 'hello',
    channelOutgoing: { senderName: 'Alice', wireTimestamp: 123 },
  }
  const observed = [{ id: 1, timestamp: 123, textType: 0, text: 'Alice: hello' }]
  const matches = correlateChannelObservations(1, [first, duplicate, different, outgoing], observed)
  assert.equal(matches.get('first').matchingMessages, 3)
  assert.equal(matches.get('duplicate').matchingMessages, 3)
  assert.equal(matches.get('outgoing').matchingMessages, 3)
  assert.equal(matches.has('different'), false)
  assert.equal(correlateChannelObservations(2, [first, outgoing], observed).size, 0)
  assert.equal(correlateChannelObservations(1, [first], [{ ...observed[0], text: 'Alice: other' }]).size, 0)
  assert.equal(correlateChannelObservations(1, [first], [{ ...observed[0], textType: 1 }]).size, 0)
})

test('renders hop counts and hides receipt diagnostics from the chat timeline', async () => {
  const vite = await createServer({ server: { middlewareMode: true }, appType: 'custom', logLevel: 'silent' })
  try {
    const { ChatPanel } = await vite.ssrLoadModule(fileURLToPath(new URL('ChatPanel.tsx', import.meta.url)))
    const key = 'ab'.repeat(32)
    const messages = [
      { ...channelReceipt('first'), reactions: [{ emoji: '👍', count: 2, senders: ['Bob', 'You'] }] },
      channelReceipt('second', { pathLength: 0xff, snrDb: null }),
      channelReceipt('brackets', { text: 'Bad]name: hello' }),
      channelReceipt('image', { text: 'Alice: @[Me] https://images.example/photo.png' }),
      channelReceipt('url-name', { text: 'Alice: @[https://images.example/name.png]' }),
    ]
    const render = (pathMetadata) => renderToStaticMarkup(createElement(ChatPanel, {
      snapshot: { phase: 'ready', transport: 'usb', device: { publicKey: key, name: 'Me', type: 1 }, channels: [] },
      messageSync: {}, messageStatus: {}, direct: { draft: () => '', inMemoryDraftIds: () => [] },
      status: { key, data: { contacts: [], channels: [{ index: 1, name: 'Test' }], messages, drafts: [], preferences: null } },
      cacheSaving: false, active: true, preferences: { ...defaultPreferences, pathMetadata }, locale: 'en',
    }))
    const html = render(true)
    assert.match(html, />1 hop</)
    assert.match(html, /aria-label="React to message: hello"/)
    assert.doesNotMatch(html, /Bad\]name[\s\S]{0,400}aria-label="React to message:/)
    assert.match(html, /<details title="Bob, You"><summary aria-label="👍: 2 reactions">👍 2<\/summary>/)
    assert.doesNotMatch(html, /matching queued receipts|path hashes|Direct receipt/)
    assert.doesNotMatch(html, /aria-label="Reply to Bad\]name"/)
    assert.doesNotMatch(html, />Delivered</)
    assert.match(html, /chat-mention chat-mention--self/)
    assert.match(html, /href="https:\/\/images.example\/photo.png"/)
    assert.match(html, /<img[^>]+src="https:\/\/images.example\/photo.png"/)
    assert.match(html, /<span[^>]+class="chat-mention"[^>]*>@\[https:\/\/images.example\/name.png\]<\/span>/)
    assert.doesNotMatch(html, /(?:href|src)="https:\/\/images.example\/name.png"/)
    assert.doesNotMatch(render(false), />1 hop</)
  } finally {
    await vite.close()
  }
})

test('enables manual Bluetooth sync and preserves offline receipt retry', async () => {
  const vite = await createServer({ server: { middlewareMode: true }, appType: 'custom', logLevel: 'silent' })
  try {
    const { ChatPanel } = await vite.ssrLoadModule(fileURLToPath(new URL('ChatPanel.tsx', import.meta.url)))
    const key = 'ab'.repeat(32)
    const render = (phase, transport, { pending = false, syncing = false, data = null } = {}) => (
      renderToStaticMarkup(createElement(ChatPanel, {
        snapshot: { phase, transport, device: { publicKey: key }, channels: data?.channels ?? [] },
        messageSync: {},
        messageStatus: { pending, syncing },
        direct: { draft: () => '', inMemoryDraftIds: () => [] },
        status: { key: data ? key : null, data },
        observationSource: {
          getSnapshot: () => ({ phase, transport, device: { publicKey: key }, channels: data?.channels ?? [] }),
          subscribe: () => () => {},
          subscribeToPushes: () => () => {},
          readChannelObservationKey: async () => new Uint8Array(16),
        },
        cacheSaving: false,
        active: true,
        preferences: defaultPreferences,
        locale: 'en',
      }))
    )
    const button = (html, label) => {
      const match = html.match(new RegExp(`<button\\b([^>]*)>${label}</button>`))
      assert.ok(match, `Missing ${label} button`)
      return match[1]
    }

    const bluetooth = render('ready', 'bluetooth')
    assert.doesNotMatch(button(bluetooth, 'Sync messages'), /\bdisabled\b/)
    assert.match(button(bluetooth, 'Sync messages'), /Messages sync automatically while connected/)
    assert.doesNotMatch(bluetooth, /Bluetooth sync limits|chat-sync-limits|Bluetooth may truncate/)
    const selectedBluetooth = render('ready', 'bluetooth', {
      data: { contacts: [], channels: [{ index: 1, name: 'Test' }], messages: [], drafts: [], preferences: null },
    })
    assert.doesNotMatch(selectedBluetooth, /Bluetooth sync limits|chat-sync-limits|message-controls/)
    assert.doesNotMatch(button(selectedBluetooth, 'Observe'), /\bdisabled\b/)
    assert.doesNotMatch(button(render('ready', 'usb'), 'Sync messages'), /\bdisabled\b/)
    assert.doesNotMatch(button(render('ready', 'bluetooth', { pending: true }), 'Retry saving and sync'), /\bdisabled\b/)
    assert.match(button(render('ready', 'bluetooth', { syncing: true }), 'Syncing messages…'), /\bdisabled\b/)
    assert.match(button(render('idle', null), 'Sync messages'), /\bdisabled\b/)
    assert.doesNotMatch(button(render('idle', null, { pending: true }), 'Retry saving'), /\bdisabled\b/)
  } finally {
    await vite.close()
  }
})

test('distinguishes loading, absent cache, and refresh failures for the selected radio', async () => {
  const vite = await createServer({ server: { middlewareMode: true }, appType: 'custom', logLevel: 'silent' })
  try {
    const { ChatPanel } = await vite.ssrLoadModule(fileURLToPath(new URL('ChatPanel.tsx', import.meta.url)))
    const key = 'ab'.repeat(32)
    const render = (cacheLoad, data = null) => renderToStaticMarkup(createElement(ChatPanel, {
      snapshot: { phase: 'idle', transport: null, device: { publicKey: key } },
      messageSync: {}, messageStatus: {}, direct: { inMemoryDraftIds: () => [], draft: () => '' },
      status: { key, data, cacheLoad }, cacheSaving: false, active: true, preferences: defaultPreferences, locale: 'en',
    }))
    assert.match(render({ state: 'loading' }), /Loading cached chats/)
    assert.match(render({ state: 'ready' }), /No cached chats/)
    const failed = render({ state: 'error', message: 'Read failed' })
    assert.match(failed, /Could not load cached chats/)
    assert.match(failed, /Retry loading chats/)
    assert.doesNotMatch(failed, /Loading cached chats/)
    const stale = render({ state: 'error', message: 'Read failed' }, {
      contacts: [], channels: [{ index: 1, name: 'Test' }], messages: [], drafts: [], preferences: null,
    })
    assert.match(stale, /Showing previously loaded data/)
    assert.match(stale, /Conversation with Test/)
    assert.match(stale, /Retry loading chats/)
    const repeater = '22'.repeat(32)
    const repeaterOnly = render({ state: 'ready' }, {
      contacts: [{ publicKey: repeater, name: '⚔️ BTG Roof', details: { type: 2, flags: 0, pathLength: 0,
        pathHex: '', lastAdvertisedAt: 0, latitude: 0, longitude: 0, lastModifiedAt: 0 } }],
      channels: [],
      messages: [{ id: 'cli', conversationId: `direct:${repeater.slice(0, 12)}`, sender: repeater.slice(0, 12),
        timestamp: 123000, text: 'NM|Elecrow ThinkNode M6',
        receipt: { kind: 'direct-text', receiptId: 'cli', senderKeyPrefix: repeater.slice(0, 12), signatureHex: null,
          textType: 1, senderTimestamp: 123, text: 'NM|Elecrow ThinkNode M6', pathLength: 0, snrDb: null } }],
      drafts: [],
      preferences: { selectedConversationId: `direct:${repeater}` },
    })
    assert.match(repeaterOnly, /No conversations/)
    assert.doesNotMatch(repeaterOnly, /BTG Roof|ThinkNode/)
  } finally {
    await vite.close()
  }
})

test('renders plain hop counts on chat rows and clickable repeater hops in PathDetails', async () => {
  const vite = await createServer({ server: { middlewareMode: true }, appType: 'custom', logLevel: 'silent' })
  try {
    const { ChatPanel } = await vite.ssrLoadModule(fileURLToPath(new URL('ChatPanel.tsx', import.meta.url)))
    const { PathDetails } = await vite.ssrLoadModule(fileURLToPath(new URL('../paths/PathDetails.tsx', import.meta.url)))
    const key = 'ab'.repeat(32)
    const hilltopKey = 'a1' + '11'.repeat(31)
    const valleyKey = 'b2' + '22'.repeat(31)
    const messages = [
      channelReceipt('routed', { pathLength: 2, pathHashes: ['a1', 'b2'], hashWidth: 1 }),
      channelReceipt('unpositioned', { pathLength: 1, pathHashes: ['f9'], hashWidth: 1 }),
    ]
    const html = renderToStaticMarkup(createElement(ChatPanel, {
      snapshot: { phase: 'idle', transport: null, device: { publicKey: key }, channels: [] },
      messageSync: {}, messageStatus: {}, direct: { draft: () => '', inMemoryDraftIds: () => [] },
      status: {
        key,
        cacheLoad: { state: 'ready' },
        data: {
          contacts: [{
            publicKey: hilltopKey, name: 'Hilltop',
            details: { type: 2, flags: 0, pathLength: 255, pathHex: '', lastAdvertisedAt: 0,
              latitude: 40.05, longitude: -90.15, lastModifiedAt: 0 },
          }],
          discoveries: [{ publicKey: valleyKey, name: 'Valley', type: 2, heardAt: 1000, latitude: 40.0, longitude: -90.1 }],
          channels: [{ index: 1, name: 'Test' }],
          messages,
          drafts: [],
          preferences: null,
        },
      },
      onPathMap: () => {},
      cacheSaving: false, active: true, preferences: { ...defaultPreferences, pathMetadata: true }, locale: 'en',
    }))
    assert.match(html, /<span>2 hops<\/span>/)
    assert.match(html, /<span>1 hop<\/span>/)
    assert.doesNotMatch(html, /chat-path-button|Show route on map|Hilltop|Valley|f9/)

    const nodes = [
      { publicKey: hilltopKey, name: 'Hilltop', position: { lat: 40.05, lon: -90.15 }, role: 2 },
      { publicKey: valleyKey, name: 'Valley', position: { lat: 40.0, lon: -90.1 }, role: 2 },
    ]
    const detailHtml = renderToStaticMarkup(createElement(PathDetails, {
      title: 'Message path',
      hashes: ['a1', 'b2'],
      width: 1,
      nodes,
      showSummary: false,
      onMap: () => {},
    }))
    assert.doesNotMatch(detailHtml, /2 hops · 1-byte hashes/)
    assert.match(detailHtml, /<button type="button" class="path-hop-link"><code>a1<\/code> · Hilltop<\/button>/)
    assert.match(detailHtml, /<button type="button" class="path-hop-link"><code>b2<\/code> · Valley<\/button>/)

    const summaryHtml = renderToStaticMarkup(createElement(PathDetails, {
      title: 'Trace path',
      hashes: ['f9'],
      width: 1,
      nodes,
      onMap: () => {},
    }))
    assert.match(summaryHtml, /1 hop · 1-byte hashes/)
    assert.doesNotMatch(summaryHtml, /path-hop-link/)

    const { mergedChatPathNodes } = await vite.ssrLoadModule(fileURLToPath(new URL('ChatPanel.tsx', import.meta.url)))
    const { resolvePath } = await vite.ssrLoadModule(fileURLToPath(new URL('../paths/model.ts', import.meta.url)))
    const contactDetails = (type, latitude = 40.1, longitude = -90.2) => ({
      type, flags: 0, pathLength: 255, pathHex: '', lastAdvertisedAt: 0, latitude, longitude, lastModifiedAt: 0,
    })
    const candidates = mergedChatPathNodes(
      {
        contacts: [
          { publicKey: hilltopKey, name: 'Hilltop', details: contactDetails(2, 40.05, -90.15) },
          { publicKey: 'a1' + '99'.repeat(31), name: 'Amber Chat', details: contactDetails(1) },
          { publicKey: 'cd' + '01'.repeat(31), name: 'Alice Chat', details: contactDetails(1) },
          { publicKey: 'e1' + '33'.repeat(31), name: 'Study Room', details: contactDetails(3) },
        ],
        discoveries: [
          { publicKey: valleyKey, name: 'Valley', type: 2, heardAt: 1000, latitude: 40.0, longitude: -90.1 },
          { publicKey: 'cd' + '02'.repeat(31), name: 'Discovered Companion', type: 1, heardAt: 1000, latitude: 40.2, longitude: -90.3 },
        ],
        channels: [],
        messages: [],
        drafts: [],
        preferences: null,
      },
      null,
      key,
      key,
      [
        { publicKey: 'cd' + '03'.repeat(31), name: 'Live Sensor', position: { lat: 40.3, lon: -90.4 }, role: 4 },
        { publicKey: 'c3' + '44'.repeat(31), name: 'Live Relay', position: { lat: 40.4, lon: -90.5 }, role: 2 },
      ],
      [
        { publicKey: 'a1' + '88'.repeat(31), name: 'Imported Companion', position: { lat: 40.5, lon: -90.6 }, role: 1 },
        { publicKey: 'd4' + '55'.repeat(31), name: 'Imported Relay', position: { lat: 40.6, lon: -90.7 }, role: 2 },
      ],
    )
    const resolved = resolvePath(['a1', 'b2', 'c3', 'd4', 'cd', 'e1'], candidates)
    assert.deepEqual(
      resolved.map(({ hash, matches, position }) => ({ hash, names: matches.map(({ name }) => name), mapped: position !== null })),
      [
        { hash: 'a1', names: ['Hilltop'], mapped: true },
        { hash: 'b2', names: ['Valley'], mapped: true },
        { hash: 'c3', names: ['Live Relay'], mapped: true },
        { hash: 'd4', names: ['Imported Relay'], mapped: true },
        { hash: 'cd', names: [], mapped: false },
        { hash: 'e1', names: [], mapped: false },
      ],
    )
  } finally {
    await vite.close()
  }
})

