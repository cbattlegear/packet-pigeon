import { openWorkspaceMenu } from './workspace-menu.mjs'
import assert from 'node:assert/strict'
import { createCipheriv, createHash, createHmac } from 'node:crypto'
import { test } from 'node:test'
import { chromium } from 'playwright-core'
import { createServer } from 'vite'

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

test('incoming multi-hop messages display hop paths in Chats and Channels and open the route on the Map', async (t) => {
  const server = await createServer({ server: { host: '127.0.0.1', port: 0 }, logLevel: 'silent' })
  t.after(() => server.close())
  await server.listen()
  const browser = await chromium.launch({ channel: 'chrome' })
  t.after(() => browser.close())
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } })
  page.setDefaultTimeout(10000)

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
      makeContact('Hilltop', 2, [0xa1, 0x11], 40.05, -90.15),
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

  // Seed a cached discovery repeater ("Valley" 0xb2...) before connecting so Chats resolves both contact and discovery hops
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
  await page.getByRole('button', { name: 'Alice' }).waitFor()

  const dmDirectText = 'Hello direct!'
  const dmFloodText = 'Queued flood DM'
  const dmWire = directWirePayload(0xab, 0xcd, dmFloodText)
  const channelText = 'Bob: Channel route check'
  const channelTs = 1703123500
  const channelWire = encryptChannelText(secretHex, channelTs, channelText)

  await page.evaluate(({ dmDirectText, dmFloodText, dmWire, channelText, channelTs, channelWire }) => {
    const encode = new TextEncoder()
    const tsBytes = (ts) => [ts & 255, (ts >> 8) & 255, (ts >> 16) & 255, ts >>> 24]
    // Even if an encrypted TXT_MSG 0x88 packet is observed, flood DM hop hashes remain unset
    window.emitRouteFixture([0x88, 24, 192, 0x09, 2, 0xa1, 0xb2, ...dmWire])
    window.emitRouteFixture([0x88, 20, 195, 0x15, 2, 0xa1, 0xb2, ...channelWire])
    window.queueRouteReceipt([16, 24, 0, 0, 0xcd, 0x01, 0x02, 0x03, 0x04, 0x05, 0xff, 0, ...tsBytes(1703123485), ...encode.encode(dmDirectText)])
    window.queueRouteReceipt([16, 24, 0, 0, 0xcd, 0x01, 0x02, 0x03, 0x04, 0x05, 2, 0, ...tsBytes(1703123490), ...encode.encode(dmFloodText)])
    window.queueRouteReceipt([17, 20, 0, 0, 0, 2, 0, ...tsBytes(channelTs), ...encode.encode(channelText)])
    window.queueRouteReceipt([17, 16, 0, 0, 0, 2, 0, ...tsBytes(channelTs + 1), ...encode.encode('Eve: Offline queued')])
    window.emitRouteFixture([0x83])
  }, { dmDirectText, dmFloodText, dmWire, channelText, channelTs, channelWire })

  // 1. Channel message in Chats displays correlated multi-hop trail, right-click menu, Message details, and Map route
  await page.getByRole('button', { name: /Public/ }).click()
  const publicRegion = page.getByRole('region', { name: 'Conversation with Public' })
  await publicRegion.getByText('Channel route check', { exact: true }).waitFor()
  const pathButton = publicRegion.getByRole('button', { name: '2 hops · Hilltop → Valley', exact: true })
  await pathButton.waitFor()
  assert.equal(await pathButton.getAttribute('title'), 'Show route on map')

  const channelRow = publicRegion.locator('.chat-message').filter({ hasText: 'Channel route check' })
  await channelRow.click({ button: 'right', position: { x: 20, y: 16 } })
  const contextMenu = page.getByRole('group', { name: 'Channel message context actions' })
  await contextMenu.getByRole('button', { name: 'Show route on map', exact: true }).waitFor()
  await contextMenu.getByRole('button', { name: 'Message details', exact: true }).click()

  const detailsDialog = page.getByRole('dialog', { name: 'Message details' })
  await detailsDialog.getByText('2 hops · 1-byte hashes', { exact: true }).waitFor()
  const detailHops = detailsDialog.getByRole('list', { name: 'Message path hops' })
  await detailHops.getByText(/a1 · Hilltop/).waitFor()
  await detailHops.getByText(/b2 · Valley/).waitFor()
  await detailsDialog.getByRole('button', { name: 'Close', exact: true }).click()

  await pathButton.click()
  await page.waitForFunction(() => window.location.hash === '#map')
  const displayedRoute = page.getByRole('region', { name: 'Displayed route' })
  await displayedRoute.getByRole('heading', { name: 'Message route · Public (Bob)', exact: true }).waitFor()
  for (const label of ['Hilltop', 'Valley', 'Base Radio']) {
    await displayedRoute.getByText(label, { exact: true }).waitFor()
  }
  await page.locator('.leaflet-overlay-pane path[stroke="#6047a6"][stroke-width="4"]').first().waitFor()

  // 2. Direct DM maps endpoint-to-endpoint, while multi-hop receipts without hop hashes explain unavailability in Message details
  await page.getByRole('link', { name: 'Chats' }).click()
  await page.getByRole('button', { name: /Alice/ }).click()
  const aliceRegion = page.getByRole('region', { name: 'Conversation with Alice' })
  await aliceRegion.getByText(dmFloodText, { exact: true }).waitFor()

  const floodDmRow = aliceRegion.locator('.chat-message').filter({ hasText: dmFloodText })
  const floodDmButton = floodDmRow.getByRole('button', { name: '2 hops', exact: true })
  assert.equal(await floodDmButton.getAttribute('title'), 'View path details')
  await floodDmButton.click()
  await detailsDialog.getByText('Hop list unavailable (not included in radio receipt).', { exact: true }).waitFor()
  await detailsDialog.getByRole('button', { name: 'Close', exact: true }).click()

  const directDmRow = aliceRegion.locator('.chat-message').filter({ hasText: dmDirectText })
  const directDmButton = directDmRow.getByRole('button', { name: 'Direct', exact: true })
  assert.equal(await directDmButton.getAttribute('title'), 'Show route on map')
  await directDmButton.click()
  await page.waitForFunction(() => window.location.hash === '#map')
  await displayedRoute.getByRole('heading', { name: 'Message route · Alice', exact: true }).waitFor()
  for (const label of ['Alice', 'Base Radio']) {
    await displayedRoute.getByText(label, { exact: true }).waitFor()
  }

  // 3. Channels view also maps correlated channel hop routes
  await page.getByRole('link', { name: 'Channels' }).click()
  await page.getByRole('button', { name: /Public/ }).first().click()
  const channelPathButton = page.getByRole('button', { name: '2 hops · Hilltop → Valley', exact: true })
  await channelPathButton.click()
  await page.waitForFunction(() => window.location.hash === '#map')
  await displayedRoute.getByRole('heading', { name: 'Message route · Public (Bob)', exact: true }).waitFor()
})
