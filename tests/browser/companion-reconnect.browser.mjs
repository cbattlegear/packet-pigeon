import { openWorkspaceMenu } from './workspace-menu.mjs'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { chromium } from 'playwright-core'
import { createServer } from 'vite'

test('USB refresh requires an explicit reopen without sending a handshake first', async (t) => {
  const server = await createServer({ server: { host: '127.0.0.1', port: 0 }, logLevel: 'silent' })
  t.after(() => server.close())
  await server.listen()
  const browser = await chromium.launch({ channel: 'chrome' })
  t.after(() => browser.close())
  const context = await browser.newContext()
  await context.addInitScript(() => {
    const fixture = { restorationReads: 0, choices: 0, scans: 0, opens: 0, resets: 0, commands: [] }
    window.connectionFixture = fixture
    const storageGetItem = Storage.prototype.getItem
    Storage.prototype.getItem = function (key) {
      if (key === 'packet-pigeon:companion-connection') fixture.restorationReads++
      return storageGetItem.call(this, key)
    }
    let incoming
    const encoder = new TextEncoder()
    const emit = (bytes) => incoming.enqueue(Uint8Array.of(0x3e, bytes.length, 0, ...bytes))
    const port = Object.assign(new EventTarget(), {
      readable: new ReadableStream({ start(controller) { incoming = controller } }),
      writable: new WritableStream({ write(packet) {
        const command = [...packet.slice(3)]
        fixture.commands.push(command)
        if (command[0] === 22) {
          if (sessionStorage.getItem('packet-pigeon:only-ok')) {
            emit([0])
            return
          }
          emit([0])
          emit(Uint8Array.of(13, 14, 100, 0, ...new Uint8Array(78)))
        } else if (command[0] === 1) {
          emit(Uint8Array.of(
            5, 1, 0, 0, ...new Uint8Array(32).fill(0xab),
            ...new Uint8Array(22), ...encoder.encode('Browser Refresh Fixture'),
          ))
        } else if (command[0] === 4) {
          emit([2, 0, 0, 0, 0])
          emit([4, 0, 0, 0, 0])
        } else if (command[0] === 10) {
          emit([10])
        } else {
          throw Error(`Unexpected command ${command[0]}`)
        }
      } }),
      async open() {
        fixture.opens++
        fixture.resets++
      },
      async close() {},
      getInfo() { return { usbVendorId: 1, usbProductId: 2 } },
    })
    Object.defineProperty(navigator, 'serial', {
      configurable: true,
      value: {
        async requestPort() { fixture.choices++; return port },
        async getPorts() {
          fixture.scans++
          return sessionStorage.getItem('packet-pigeon:hide-port') ? [] : [port]
        },
      },
    })
  })
  const page = await context.newPage()
  page.setDefaultTimeout(8000)
  await page.goto(server.resolvedUrls.local[0])
  await openWorkspaceMenu(page, 'Radio connection')
  await page.getByRole('button', { name: 'Connect USB' }).click()
  await page.getByText('Browser Refresh Fixture · USB', { exact: true }).waitFor()
  assert.equal(await page.evaluate(() => window.connectionFixture.choices), 1)
  assert(await page.evaluate(() => localStorage.getItem('packet-pigeon:companion-connection')))

  await page.reload()
  await page.waitForFunction(() => window.connectionFixture.restorationReads >= 1)
  await page.getByText('Connect radio', { exact: true }).waitFor()
  assert.equal(await page.getByRole('alert').count(), 0)
  assert.equal(await page.evaluate(() => window.connectionFixture.choices), 0)
  assert.equal(await page.evaluate(() => window.connectionFixture.scans), 0)
  assert.equal(await page.evaluate(() => window.connectionFixture.opens), 0)
  assert.equal(await page.evaluate(() => window.connectionFixture.resets), 0)
  assert.deepEqual(await page.evaluate(() => window.connectionFixture.commands), [])
  await openWorkspaceMenu(page, 'Radio connection')
  await page.getByRole('button', { name: 'Connect USB' }).waitFor()
  await page.getByRole('button', { name: 'Connect USB' }).click()

  await page.getByText('Browser Refresh Fixture · USB', { exact: true }).waitFor()
  assert.equal(await page.evaluate(() => window.connectionFixture.choices), 1)
  assert.equal(await page.evaluate(() => window.connectionFixture.opens), 1)
  assert.equal(await page.evaluate(() => window.connectionFixture.resets), 1)
  assert.deepEqual(await page.evaluate(() => window.connectionFixture.commands.slice(0, 3).map(([code]) => code)), [22, 1, 4])

  await openWorkspaceMenu(page, 'Radio connection')
  await page.getByRole('button', { name: 'Disconnect', exact: true }).click()
  await page.getByText('Connect radio', { exact: true }).waitFor()
  assert.equal(await page.evaluate(() => localStorage.getItem('packet-pigeon:companion-connection')), null)
  await page.reload()
  await page.getByText('Connect radio', { exact: true }).waitFor()
  assert.equal(await page.evaluate(() => window.connectionFixture.scans), 0)
  assert.deepEqual(await page.evaluate(() => window.connectionFixture.commands), [])

  await page.evaluate(() => {
    sessionStorage.setItem('packet-pigeon:only-ok', 'yes')
    window.location.hash = 'contacts'
  })
  await page.reload()
  await page.getByRole('combobox', { name: 'Cached radio' }).getByRole('option', { name: /Browser Refresh Fixture/ })
    .waitFor({ state: 'attached' })
  await openWorkspaceMenu(page, 'Radio connection')
  await page.getByRole('button', { name: 'Connect USB' }).click()
  await page.getByText(/Could not read radio capabilities over USB.*OK \(0x00\) without the requested data/).waitFor()
  await page.getByRole('combobox', { name: 'Cached radio' }).waitFor()
  assert.deepEqual(await page.evaluate(() => window.connectionFixture.commands), [[22, 3]])
  assert.equal(await page.evaluate(() => window.connectionFixture.opens), 1)
})
