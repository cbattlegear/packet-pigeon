import { openWorkspaceMenu } from './workspace-menu.mjs'
import assert from 'node:assert/strict'
import { createCipheriv, createHash, createHmac } from 'node:crypto'
import { test } from 'node:test'
import { chromium } from 'playwright-core'
import { createServer } from 'vite'

const tileImage = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLttAAAAABJRU5ErkJggg==', 'base64')

async function assertRouteFitsMap(page, expectedTooltips, { minZoom = 10 } = {}) {
  await page.waitForFunction(({ labels, minTileZoom }) => {
    const map = document.querySelector('.node-map')
    if (!map || document.querySelector('.leaflet-zoom-anim')) return false
    const frame = map.getBoundingClientRect()
    if (frame.width <= 0 || frame.height <= 0) return false

    const tiles = [...map.querySelectorAll('.leaflet-tile')]
    const zoomedTiles = tiles.filter((tile) => {
      if (!tile.src || tile.naturalWidth === 0) return false
      const match = /^\/(\d+)\//.exec(new URL(tile.src).pathname)
      return match && Number(match[1]) >= minTileZoom
    })
    if (zoomedTiles.length === 0) return false

    const markers = [...map.querySelectorAll('.leaflet-overlay-pane path[stroke="#6047a6"][stroke-width="3"]')]
    if (markers.length !== labels.length) return false
    const centers = []
    for (const marker of markers) {
      const rect = marker.getBoundingClientRect()
      if (rect.width <= 0 || rect.height <= 0) return false
      if (rect.left < frame.left || rect.right > frame.right || rect.top < frame.top || rect.bottom > frame.bottom) {
        return false
      }
      centers.push([rect.left + rect.width / 2, rect.top + rect.height / 2])
    }
    if (centers.length >= 2) {
      const distance = Math.hypot(centers[0][0] - centers[1][0], centers[0][1] - centers[1][1])
      if (distance < 100) return false
    }

    const tooltips = [...map.querySelectorAll('.path-hop-tooltip')]
    if (tooltips.length !== labels.length) return false
    for (const label of labels) {
      const tooltip = tooltips.find((element) => element.textContent?.trim() === label)
      if (!tooltip) return false
      const rect = tooltip.getBoundingClientRect()
      if (rect.width <= 0 || rect.height <= 0) return false
      if (rect.left < frame.left || rect.right > frame.right || rect.top < frame.top || rect.bottom > frame.bottom) {
        return false
      }
    }
    return true
  }, { labels: expectedTooltips, minTileZoom: minZoom })
}

function encryptChannelText(secretHex, senderTimestamp, text) {
  const key = Buffer.from(secretHex, 'hex')
  const body = Buffer.from(text, 'utf8')
  const plain = Buffer.alloc(Math.ceil((5 + body.length) / 16) * 16)
  plain.writeUInt32LE(senderTimestamp, 0)
  plain[4] = 0
  body.copy(plain, 5)
  const cipher = createCipheriv('aes-128-ecb', key, null)
  cipher.setAutoPadding(false)
  const encrypted = Buffer.concat([cipher.update(plain), cipher.final()])
  const mac = createHmac('sha256', key).update(encrypted).digest().subarray(0, 2)
  const hash = createHash('sha256').update(key).digest()[0]
  return [...Buffer.concat([Buffer.of(hash), mac, encrypted])]
}

function directWirePayload(destHash, srcHash, text) {
  const plainLen = 5 + Buffer.byteLength(text, 'utf8')
  const cipherLen = Math.ceil(Math.max(1, plainLen) / 16) * 16
  return [destHash, srcHash, 0xaa, 0xbb, ...new Array(cipherLen).fill(0)]
}

test('incoming messages show plain hop counts in chat, clickable hops in Message details, and only path repeaters on the Map', async (t) => {
  const server = await createServer({ server: { host: '127.0.0.1', port: 0 }, logLevel: 'silent' })
  t.after(() => server.close())
  await server.listen()
  const browser = await chromium.launch({ channel: 'chrome' })
  t.after(() => browser.close())
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } })
  page.setDefaultTimeout(10000)
  await page.route('https://tile.openstreetmap.org/**', (route) => route.fulfill({
    contentType: 'image/png',
    body: tileImage,
  }))

  const secretHex = '8b3387e9c5cdea6ac9e5edbaa115cd72'
  await page.addInitScript(({ secretHex }) => {
    const encode = new TextEncoder()
    const capability = new Uint8Array(82)
    capability.set([13, 14, 40, 1])

    const self = new Uint8Array(72)
    self.set([5, 1])
    self.fill(0xab, 4, 36)
    const selfView = new DataView(self.buffer)
    selfView.setInt32(36, Math.round(39.95 * 1e6), true)
    selfView.setInt32(40, Math.round(-90.05 * 1e6), true)
    self.set(encode.encode('Base Radio'), 58)

    const makeContact = (name, type, prefix, lat, lon) => {
      const frame = new Uint8Array(148)
      frame[0] = 3
      frame.fill(0x11, 1, 33)
      frame.set(prefix, 1)
      frame.set([type, 0, 255], 33)
      frame.set(encode.encode(name), 100)
      const view = new DataView(frame.buffer)
      view.setInt32(136, Math.round(lat * 1e6), true)
      view.setInt32(140, Math.round(lon * 1e6), true)
      return frame
    }
    const contacts = [
      makeContact('Alice', 1, [0xcd, 0x01, 0x02, 0x03, 0x04, 0x05], 40.10, -90.20),
      makeContact('Amber', 1, [0xa1, 0x99], 40.08, -90.18),
      makeContact('Hilltop', 2, [0xa1, 0x11], 40.05, -90.15),
      makeContact('Unrelated Relay', 2, [0xe4, 0x44], 40.03, -90.12),
    ]

    const slot = new Uint8Array(50)
    slot.set([18, 0])
    slot.set(encode.encode('Public'), 2)
    slot.set(Uint8Array.from(secretHex.match(/../g), (part) => parseInt(part, 16)), 34)

    const queued = []
    let controller
    const emit = (bytes) => controller.enqueue(Uint8Array.of(0x3e, bytes.length, 0, ...bytes))
    window.emitRouteFixture = emit
    window.queueRouteReceipt = (frame) => queued.push(frame)

    const port = Object.assign(new EventTarget(), {
      readable: new ReadableStream({ start(incoming) { controller = incoming } }),
      writable: new WritableStream({
        write(packet) {
          const command = packet[3]
          if (command === 22) emit(capability)
          else if (command === 1) emit(self)
          else if (command === 4) {
            emit([2, contacts.length, 0, 0, 0])
            contacts.forEach(emit)
            emit([4, 0, 0, 0, 0])
          } else if (command === 31) emit(slot)
          else if (command === 10) emit(queued.shift() ?? [10])
          else throw new Error(`Unexpected command ${command}`)
        },
      }),
      async open() {},
      async close() {},
    })
    Object.defineProperty(navigator, 'serial', { value: { async requestPort() { return port } } })
  }, { secretHex })

  const baseUrl = server.resolvedUrls.local[0]
  await page.goto(`${baseUrl}#settings`)
  await page.getByLabel('Show message path details').check()

  // Seed a cached discovery repeater ("Valley" 0xb2...) before connecting so Message details resolves both contact and discovery hops
  await page.evaluate(async () => {
    const { openRadioStorage, radioKeyFromPublicKey } = await import('/src/storage/index.ts')
    const storage = await openRadioStorage()
    try {
      await storage.update(radioKeyFromPublicKey('ab'.repeat(32)), {
        discovery: {
          upsert: [{
            publicKey: 'b222'.padEnd(64, '2'),
            name: 'Valley',
            type: 2,
            heardAt: 1000,
            latitude: 40.00,
            longitude: -90.10,
          }],
        },
      })
    } finally {
      storage.close()
    }
  })

  await page.getByRole('link', { name: 'Chats' }).click()
  await openWorkspaceMenu(page, 'Radio connection')
  await page.getByRole('button', { name: 'Connect USB' }).click()
  await page.getByLabel('New chat').selectOption({ label: 'Alice' })

  const dmDirectText = 'Hello direct!'
  const dmFloodText = 'Queued flood DM'
  const dmWire = directWirePayload(0xab, 0xcd, dmFloodText)
  const channelText = 'Bob: Channel route check'
  const channelTs = 1703123500
  const channelWire = encryptChannelText(secretHex, channelTs, channelText)
  const unknownHopText = 'Cara: Unknown repeater hop'
  const unknownHopTs = channelTs + 2
  const unknownHopWire = encryptChannelText(secretHex, unknownHopTs, unknownHopText)

  await page.evaluate(({ dmDirectText, dmFloodText, dmWire, channelText, channelTs, channelWire, unknownHopText, unknownHopTs, unknownHopWire }) => {
    const encode = new TextEncoder()
    const tsBytes = (ts) => [ts & 255, (ts >> 8) & 255, (ts >> 16) & 255, ts >>> 24]
    // Even if an encrypted TXT_MSG 0x88 packet is observed, flood DM hop hashes remain unset
    window.emitRouteFixture([0x88, 24, 192, 0x09, 2, 0xa1, 0xb2, ...dmWire])
    window.emitRouteFixture([0x88, 20, 195, 0x15, 2, 0xa1, 0xb2, ...channelWire])
    // Hop 0xcd shares Alice's 1-byte prefix, but Alice is a chat contact (role 1), not a repeater
    window.emitRouteFixture([0x88, 18, 194, 0x15, 1, 0xcd, ...unknownHopWire])
    window.queueRouteReceipt([16, 24, 0, 0, 0xcd, 0x01, 0x02, 0x03, 0x04, 0x05, 0xff, 0, ...tsBytes(1703123485), ...encode.encode(dmDirectText)])
    window.queueRouteReceipt([16, 24, 0, 0, 0xcd, 0x01, 0x02, 0x03, 0x04, 0x05, 2, 0, ...tsBytes(1703123490), ...encode.encode(dmFloodText)])
    window.queueRouteReceipt([17, 20, 0, 0, 0, 2, 0, ...tsBytes(channelTs), ...encode.encode(channelText)])
    window.queueRouteReceipt([17, 16, 0, 0, 0, 2, 0, ...tsBytes(channelTs + 1), ...encode.encode('Eve: Offline queued')])
    window.queueRouteReceipt([17, 18, 0, 0, 0, 1, 0, ...tsBytes(unknownHopTs), ...encode.encode(unknownHopText)])
    window.emitRouteFixture([0x83])
  }, { dmDirectText, dmFloodText, dmWire, channelText, channelTs, channelWire, unknownHopText, unknownHopTs, unknownHopWire })

  // 1. Chat rows show plain `n hops` text with zero `.chat-path-button` elements and no `Show route on map` menu item
  await page.getByRole('button', { name: /Public/ }).click()
  const publicRegion = page.getByRole('region', { name: 'Conversation with Public' })
  await publicRegion.getByText('Channel route check', { exact: true }).waitFor()
  assert.equal(await page.locator('.chat-path-button').count(), 0)

  const channelRow = publicRegion.locator('.chat-message').filter({ hasText: 'Channel route check' })
  await channelRow.locator('.chat-message-footer').getByText('2 hops', { exact: true }).waitFor()
  assert.equal(await channelRow.getByText(/Hilltop|Valley/).count(), 0)

  await channelRow.click({ button: 'right', position: { x: 20, y: 16 } })
  const contextMenu = page.getByRole('group', { name: 'Channel message context actions' })
  await contextMenu.getByRole('button', { name: 'Message details', exact: true }).waitFor()
  assert.equal(await contextMenu.getByRole('button', { name: 'Show route on map', exact: true }).count(), 0)
  await contextMenu.getByRole('button', { name: 'Message details', exact: true }).click()

  // 2. Message details shows no duplicate summary line and hops are directly clickable as inline links
  const detailsDialog = page.getByRole('dialog', { name: 'Message details' })
  await detailsDialog.getByText('2 path hops · 1-byte path hashes · SNR 5 dB', { exact: true }).waitFor()
  assert.equal(await detailsDialog.getByText('2 hops · 1-byte hashes', { exact: true }).count(), 0)

  const detailHops = detailsDialog.getByRole('list', { name: 'Message path hops' })
  const hilltopHop = detailHops.getByRole('button', { name: 'a1 · Hilltop', exact: true })
  const valleyHop = detailHops.getByRole('button', { name: 'b2 · Valley', exact: true })
  await hilltopHop.waitFor()
  await valleyHop.waitFor()
  const hopBorder = await hilltopHop.evaluate((element) => getComputedStyle(element).borderTopWidth)
  assert.equal(hopBorder, '0px')

  // Non-repeater contacts sharing a hop prefix neither make a known repeater ambiguous nor resolve unknown repeaters
  assert.equal(await detailsDialog.getByText(/Amber|Ambiguous/).count(), 0)

  // Clicking a hop directly (without clicking Show path on map) opens the repeater-only path map
  await hilltopHop.click()
  await page.waitForFunction(() => window.location.hash === '#map')

  // 3. Path map shows ONLY the repeaters used by the path and nothing else
  const displayedRoute = page.getByRole('region', { name: 'Displayed route' })
  await displayedRoute.getByRole('heading', { name: 'Message path', exact: true }).waitFor()
  await displayedRoute.getByText('Hilltop', { exact: true }).waitFor()
  await displayedRoute.getByText('Valley', { exact: true }).waitFor()
  assert.equal(await displayedRoute.getByText('Base Radio', { exact: true }).count(), 0)
  assert.equal(await displayedRoute.getByText('Alice', { exact: true }).count(), 0)
  assert.equal(await displayedRoute.getByText('Unrelated Relay', { exact: true }).count(), 0)

  await page.locator('.leaflet-overlay-pane path[stroke="#6047a6"][stroke-width="4"]').first().waitFor()
  assert.equal(await page.locator('.leaflet-overlay-pane path[stroke="#6047a6"][stroke-width="3"]').count(), 2)
  await page.locator('.path-hop-tooltip', { hasText: '1. Hilltop' }).waitFor()
  await page.locator('.path-hop-tooltip', { hasText: '2. Valley' }).waitFor()
  await assertRouteFitsMap(page, ['1. Hilltop', '2. Valley'])

  // No unrelated node pins, clusters, self pin, or node sidebar controls appear on the path map
  assert.equal(await page.locator('.node-pin').count(), 0)
  assert.equal(await page.locator('.node-cluster').count(), 0)
  assert.equal(await page.locator('.self-pin').count(), 0)
  assert.equal(await page.locator('.map-node-list').count(), 0)
  assert.equal(await page.getByRole('combobox', { name: 'Node source' }).count(), 0)

  await page.getByRole('button', { name: 'Fit points', exact: true }).click()
  await assertRouteFitsMap(page, ['1. Hilltop', '2. Valley'])
  assert.equal(await page.locator('.node-pin').count(), 0)

  // Clearing the displayed path restores the full node map
  await displayedRoute.getByRole('button', { name: 'Clear displayed path', exact: true }).click()
  await page.locator('.map-node-list').waitFor()
  await page.locator('.node-pin').first().waitFor()
  assert.equal(await page.locator('.path-hop-tooltip').count(), 0)

  // 4. Unknown repeater hop matching a chat contact's prefix stays unresolved and unmappable
  await page.getByRole('link', { name: 'Chats' }).click()
  await page.getByRole('button', { name: /Public/ }).click()
  const unknownHopRow = publicRegion.locator('.chat-message').filter({ hasText: 'Unknown repeater hop' })
  await unknownHopRow.click({ button: 'right', position: { x: 20, y: 16 } })
  await contextMenu.getByRole('button', { name: 'Message details', exact: true }).click()
  await detailsDialog.getByRole('list', { name: 'Message path hops' }).getByText('cd · Unknown node', { exact: true }).waitFor()
  assert.equal(await detailsDialog.getByText(/Alice/).count(), 0)
  assert.equal(await detailsDialog.locator('.path-hop-link').count(), 0)
  assert.equal(await detailsDialog.getByRole('button', { name: 'Show path on map', exact: true }).isDisabled(), true)
  await detailsDialog.getByRole('button', { name: 'Close', exact: true }).click()

  // 5. Direct and flood DM rows show plain hop text (when present) and keep details strictly in Message details
  await page.getByRole('button', { name: /Alice/ }).click()
  const aliceRegion = page.getByRole('region', { name: 'Conversation with Alice' })
  await aliceRegion.getByText(dmFloodText, { exact: true }).waitFor()
  assert.equal(await aliceRegion.locator('.chat-path-button').count(), 0)

  const floodDmRow = aliceRegion.locator('.chat-message').filter({ hasText: dmFloodText })
  await floodDmRow.locator('.chat-message-footer').getByText('2 hops', { exact: true }).waitFor()
  await floodDmRow.click({ button: 'right', position: { x: 20, y: 16 } })
  const dmMenu = page.getByRole('group', { name: 'Message actions' })
  assert.equal(await dmMenu.getByRole('button', { name: 'Show route on map', exact: true }).count(), 0)
  await dmMenu.getByRole('button', { name: 'Message details', exact: true }).click()
  await detailsDialog.getByText('Hop list unavailable (not included in radio receipt).', { exact: true }).waitFor()
  await detailsDialog.getByRole('button', { name: 'Close', exact: true }).click()

  const directDmRow = aliceRegion.locator('.chat-message').filter({ hasText: dmDirectText })
  assert.equal(await directDmRow.locator('.chat-path-button').count(), 0)
  assert.equal(await directDmRow.getByText(/Direct|hop/).count(), 0)

  // 5. Channels view also opens repeater-only path map on hop click, and Main navigation Map link resets to full map
  await page.getByRole('link', { name: 'Channels' }).click()
  await page.getByRole('button', { name: /Public/ }).first().click()
  const channelsRow = page.locator('.channels-section .chat-message').filter({ hasText: 'Channel route check' })
  await channelsRow.click({ button: 'right', position: { x: 20, y: 16 } })
  await page.getByRole('group', { name: 'Channel message context actions' })
    .getByRole('button', { name: 'Message details', exact: true }).click()
  await detailsDialog.getByRole('list', { name: 'Message path hops' })
    .getByRole('button', { name: 'b2 · Valley', exact: true }).click()
  await page.waitForFunction(() => window.location.hash === '#map')
  await displayedRoute.getByRole('heading', { name: 'Message path', exact: true }).waitFor()
  assert.equal(await page.locator('.node-pin').count(), 0)
  await assertRouteFitsMap(page, ['1. Hilltop', '2. Valley'])

  await page.getByRole('navigation', { name: 'Main navigation' }).getByRole('link', { name: 'Map' }).click()
  await page.locator('.map-node-list').waitFor()
})

test('clicking a message route after visiting Map at world zoom zooms the hidden map to fit the route', async (t) => {
  const server = await createServer({ server: { host: '127.0.0.1', port: 0 }, logLevel: 'silent' })
  t.after(() => server.close())
  await server.listen()
  const browser = await chromium.launch({ channel: 'chrome' })
  t.after(() => browser.close())
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } })
  page.setDefaultTimeout(10000)
  await page.route('https://tile.openstreetmap.org/**', (route) => route.fulfill({
    contentType: 'image/png',
    body: tileImage,
  }))

  const secretHex = '8b3387e9c5cdea6ac9e5edbaa115cd72'
  const wideWestName = 'W'.repeat(31)
  const wideEastName = 'M'.repeat(31)
  await page.addInitScript(({ secretHex, wideWestName, wideEastName }) => {
    const encode = new TextEncoder()
    const capability = new Uint8Array(82)
    capability.set([13, 14, 40, 1])

    const self = new Uint8Array(72)
    self.set([5, 1])
    self.fill(0xab, 4, 36)
    const selfView = new DataView(self.buffer)
    selfView.setInt32(36, Math.round(39.95 * 1e6), true)
    selfView.setInt32(40, Math.round(-90.05 * 1e6), true)
    self.set(encode.encode('Base Radio'), 58)

    const makeContact = (name, type, prefix, lat, lon) => {
      const frame = new Uint8Array(148)
      frame[0] = 3
      frame.fill(0x11, 1, 33)
      frame.set(prefix, 1)
      frame.set([type, 0, 255], 33)
      frame.set(encode.encode(name), 100)
      const view = new DataView(frame.buffer)
      view.setInt32(136, Math.round(lat * 1e6), true)
      view.setInt32(140, Math.round(lon * 1e6), true)
      return frame
    }
    const contacts = [
      makeContact('Hilltop', 2, [0xa1, 0x11], 40.05, -90.15),
      makeContact('Valley', 2, [0xb2, 0x22], 40.00, -90.10),
      makeContact(wideWestName, 2, [0xc3, 0x33], 40.00, -90.44),
      makeContact(wideEastName, 2, [0xd4, 0x44], 40.00, -90.00),
    ]

    const slot = new Uint8Array(50)
    slot.set([18, 0])
    slot.set(encode.encode('Public'), 2)
    slot.set(Uint8Array.from(secretHex.match(/../g), (part) => parseInt(part, 16)), 34)

    const queued = []
    let controller
    const emit = (bytes) => controller.enqueue(Uint8Array.of(0x3e, bytes.length, 0, ...bytes))
    window.emitRouteFixture = emit
    window.queueRouteReceipt = (frame) => queued.push(frame)

    const port = Object.assign(new EventTarget(), {
      readable: new ReadableStream({ start(incoming) { controller = incoming } }),
      writable: new WritableStream({
        write(packet) {
          const command = packet[3]
          if (command === 22) emit(capability)
          else if (command === 1) emit(self)
          else if (command === 4) {
            emit([2, contacts.length, 0, 0, 0])
            contacts.forEach(emit)
            emit([4, 0, 0, 0, 0])
          } else if (command === 31) emit(slot)
          else if (command === 10) emit(queued.shift() ?? [10])
          else throw new Error(`Unexpected command ${command}`)
        },
      }),
      async open() {},
      async close() {},
    })
    Object.defineProperty(navigator, 'serial', { value: { async requestPort() { return port } } })
  }, { secretHex, wideWestName, wideEastName })

  const baseUrl = server.resolvedUrls.local[0]
  await page.goto(`${baseUrl}#settings`)
  await page.getByLabel('Show message path details').check()

  // Visit #map first so MapWorkspace is mounted at world zoom 2 before returning to #chats
  await page.getByRole('navigation', { name: 'Main navigation' }).getByRole('link', { name: 'Map' }).click()
  await page.waitForFunction(() => [...document.querySelectorAll('.node-map .leaflet-tile')].some((tile) =>
    tile.src && tile.naturalWidth > 0 && new URL(tile.src).pathname.startsWith('/2/')))

  // Return to Chats so MapWorkspace remains mounted inside a hidden 0x0 container at world zoom 2
  await page.getByRole('navigation', { name: 'Main navigation' }).getByRole('link', { name: 'Chats' }).click()
  await page.waitForFunction(() => {
    const map = document.querySelector('.node-map')
    if (!map) return false
    const rect = map.getBoundingClientRect()
    return rect.width === 0 && rect.height === 0
  })

  await openWorkspaceMenu(page, 'Radio connection')
  await page.getByRole('button', { name: 'Connect USB' }).click()
  await page.getByLabel('New chat').selectOption({ label: 'Public' })

  const twoHopText = 'Bob: Two hop route'
  const twoHopTs = 1703123600
  const twoHopWire = encryptChannelText(secretHex, twoHopTs, twoHopText)
  const oneHopText = 'Dan: Single hop route'
  const oneHopTs = twoHopTs + 2
  const oneHopWire = encryptChannelText(secretHex, oneHopTs, oneHopText)
  const wideHopText = 'Eve: Wide label route'
  const wideHopTs = twoHopTs + 4
  const wideHopWire = encryptChannelText(secretHex, wideHopTs, wideHopText)

  await page.evaluate(({ twoHopText, twoHopTs, twoHopWire, oneHopText, oneHopTs, oneHopWire, wideHopText, wideHopTs, wideHopWire }) => {
    const encode = new TextEncoder()
    const tsBytes = (ts) => [ts & 255, (ts >> 8) & 255, (ts >> 16) & 255, ts >>> 24]
    window.emitRouteFixture([0x88, 20, 195, 0x15, 2, 0xa1, 0xb2, ...twoHopWire])
    window.emitRouteFixture([0x88, 18, 196, 0x15, 1, 0xa1, ...oneHopWire])
    window.emitRouteFixture([0x88, 19, 197, 0x15, 2, 0xc3, 0xd4, ...wideHopWire])
    window.queueRouteReceipt([17, 20, 0, 0, 0, 2, 0, ...tsBytes(twoHopTs), ...encode.encode(twoHopText)])
    window.queueRouteReceipt([17, 18, 0, 0, 0, 1, 0, ...tsBytes(oneHopTs), ...encode.encode(oneHopText)])
    window.queueRouteReceipt([17, 19, 0, 0, 0, 2, 0, ...tsBytes(wideHopTs), ...encode.encode(wideHopText)])
    window.emitRouteFixture([0x83])
  }, { twoHopText, twoHopTs, twoHopWire, oneHopText, oneHopTs, oneHopWire, wideHopText, wideHopTs, wideHopWire })

  await page.getByRole('button', { name: /Public/ }).click()
  const publicRegion = page.getByRole('region', { name: 'Conversation with Public' })
  const twoHopRow = publicRegion.locator('.chat-message').filter({ hasText: 'Two hop route' })
  await twoHopRow.waitFor()

  // Clicking a hop from Chats zooms the previously hidden world-view map to fit the 2-hop route
  await twoHopRow.click({ button: 'right', position: { x: 20, y: 16 } })
  const contextMenu = page.getByRole('group', { name: 'Channel message context actions' })
  await contextMenu.getByRole('button', { name: 'Message details', exact: true }).click()
  const detailsDialog = page.getByRole('dialog', { name: 'Message details' })
  await detailsDialog.getByRole('list', { name: 'Message path hops' })
    .getByRole('button', { name: 'a1 · Hilltop', exact: true }).click()
  await page.waitForFunction(() => window.location.hash === '#map')
  await assertRouteFitsMap(page, ['1. Hilltop', '2. Valley'])

  // Clear route, zoom all the way back out to world view (zoom <= 2), hide Map again, and verify Show path on map also zooms in
  await page.getByRole('region', { name: 'Displayed route' })
    .getByRole('button', { name: 'Clear displayed path', exact: true }).click()
  const mapRegion = page.locator('.node-map')
  const mapBox = await mapRegion.boundingBox()
  await page.mouse.move(mapBox.x + mapBox.width / 2, mapBox.y + mapBox.height / 2)
  await page.mouse.wheel(0, 1100)
  await page.waitForFunction(() => [...document.querySelectorAll('.node-map .leaflet-tile')].some((tile) => {
    if (!tile.src || tile.naturalWidth === 0) return false
    const match = /^\/(\d+)\//.exec(new URL(tile.src).pathname)
    return match && Number(match[1]) <= 2
  }))
  await page.getByRole('navigation', { name: 'Main navigation' }).getByRole('link', { name: 'Chats' }).click()
  await page.waitForFunction(() => {
    const map = document.querySelector('.node-map')
    if (!map) return false
    const rect = map.getBoundingClientRect()
    return rect.width === 0 && rect.height === 0
  })
  await twoHopRow.click({ button: 'right', position: { x: 20, y: 16 } })
  await contextMenu.getByRole('button', { name: 'Message details', exact: true }).click()
  await detailsDialog.getByRole('button', { name: 'Show path on map', exact: true }).click()
  await page.waitForFunction(() => window.location.hash === '#map')
  await assertRouteFitsMap(page, ['1. Hilltop', '2. Valley'])

  // Verify a 1-hop route also zooms in cleanly with its tooltip inside the map frame
  await page.getByRole('navigation', { name: 'Main navigation' }).getByRole('link', { name: 'Chats' }).click()
  const oneHopRow = publicRegion.locator('.chat-message').filter({ hasText: 'Single hop route' })
  await oneHopRow.click({ button: 'right', position: { x: 20, y: 16 } })
  await contextMenu.getByRole('button', { name: 'Message details', exact: true }).click()
  await detailsDialog.getByRole('list', { name: 'Message path hops' })
    .getByRole('button', { name: 'a1 · Hilltop', exact: true }).click()
  await page.waitForFunction(() => window.location.hash === '#map')
  await assertRouteFitsMap(page, ['1. Hilltop'])

  // Verify wide 31-character repeater names ~0.44° apart fit completely inside a ~500px map without clipping
  await page.getByRole('navigation', { name: 'Main navigation' }).getByRole('link', { name: 'Chats' }).click()
  await page.setViewportSize({ width: 500, height: 800 })
  const wideHopRow = publicRegion.locator('.chat-message').filter({ hasText: 'Wide label route' })
  await wideHopRow.scrollIntoViewIfNeeded()
  await wideHopRow.click({ button: 'right', position: { x: 20, y: 16 } })
  await contextMenu.getByRole('button', { name: 'Message details', exact: true }).click()
  await detailsDialog.getByRole('button', { name: 'Show path on map', exact: true }).click()
  await page.waitForFunction(() => window.location.hash === '#map')
  const narrowMapBox = await mapRegion.boundingBox()
  assert.ok(narrowMapBox && narrowMapBox.width <= 500, `Expected <=500px map width, got ${narrowMapBox?.width}`)
  await assertRouteFitsMap(page, [`1. ${wideWestName}`, `2. ${wideEastName}`], { minZoom: 8 })
})
