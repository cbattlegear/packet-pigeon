import assert from 'node:assert/strict'
import test from 'node:test'
import { chromium } from 'playwright-core'
import { createServer } from 'vite'

const tileImage = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLttAAAAABJRU5ErkJggg==', 'base64')

test('Fit points shows antimeridian and worldwide node sets on OpenStreetMap', async (t) => {
  const server = await createServer({ server: { host: '127.0.0.1', port: 0 }, logLevel: 'silent' })
  t.after(() => server.close())
  await server.listen()
  const browser = await chromium.launch({ channel: 'chrome' })
  t.after(() => browser.close())
  const page = await browser.newPage({ viewport: { width: 320, height: 800 } })
  page.setDefaultTimeout(8000)
  await page.route('https://tile.openstreetmap.org/**', (route) => route.fulfill({
    contentType: 'image/png',
    body: tileImage,
  }))
  const tile = page.waitForRequest('https://tile.openstreetmap.org/**')
  await page.goto(`${server.resolvedUrls.local[0]}#map`)
  const map = page.getByRole('region', { name: 'Node and terrain map' })
  await tile
  await map.getByRole('link', { name: 'OpenStreetMap contributors' }).waitFor()
  assert.equal(await page.getByRole('combobox', { name: 'Base map' }).count(), 0)
  const fit = page.getByRole('button', { name: 'Fit points' })
  const dateLine = [
    ['Date line east', 10, 170], ['Date line west', 10, -170],
  ]

  async function importNodes(label, nodes, publicSnapshot = false) {
    const records = nodes.map(([name, lat, lon], index) => {
      const publicKey = String(index + 1).repeat(64)
      return publicSnapshot ? { public_key: publicKey, adv_name: name, type: 2, adv_lat: lat, adv_lon: lon }
        : { publicKey, name, role: 2, position: { lat, lon } }
    })
    await page.getByLabel(label, { exact: true }).setInputFiles({
      name: 'nodes.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(records)),
    })
    await page.getByText(`${nodes.length} nodes loaded.`, { exact: true }).waitFor()
  }

  async function assertPointsFit(nodes) {
    await fit.click()
    await page.waitForFunction((names) => {
      const map = document.querySelector('[aria-label="Node and terrain map"]')
      if (!map) return false
      const frame = map.getBoundingClientRect()
      return names.every((name) => {
        const pin = Array.from(map.querySelectorAll('[title]')).find((element) => element.getAttribute('title') === name)
        if (!pin) return false
        const bounds = pin.getBoundingClientRect()
        return bounds.width > 0 && bounds.height > 0
          && bounds.left >= frame.left && bounds.right <= frame.right
          && bounds.top >= frame.top && bounds.bottom <= frame.bottom
      })
    }, nodes.map(([name]) => name))
  }

  await page.getByText('Node data and public map', { exact: true }).click()
  await importNodes('Import local or discovered nodes', dateLine)
  await page.getByRole('button', { name: /Date line east/ }).click()
  assert.equal(await map.getByTitle('Date line west', { exact: true }).count(), 0)
  await assertPointsFit(dateLine)

  const worldwide = [
    ['Far north', 84, -160], ['Far south', -83, 164], ['Atlantic', 18, -48], ['Pacific', -4, 139],
  ]
  await importNodes('Import public snapshot', worldwide, true)
  await assertPointsFit(worldwide)
  await page.setViewportSize({ width: 1280, height: 800 })
  await assertPointsFit(worldwide)
})

test('tile warnings follow the visible area and retry its OpenStreetMap tiles', async (t) => {
  const server = await createServer({ server: { host: '127.0.0.1', port: 0 }, logLevel: 'silent' })
  t.after(() => server.close())
  await server.listen()
  const browser = await chromium.launch({ channel: 'chrome' })
  t.after(() => browser.close())
  const page = await browser.newPage({ viewport: { width: 660, height: 680 } })
  page.setDefaultTimeout(8000)
  let outage = false
  const failedTile = '/2/0/1.png'
  let failOne = true
  await page.route('https://tile.openstreetmap.org/**', (route) => {
    const path = new URL(route.request().url()).pathname
    if (outage || (failOne && path === failedTile)) return route.fulfill({ status: 503 })
    return route.fulfill({ contentType: 'image/png', body: tileImage })
  })
  await page.goto(`${server.resolvedUrls.local[0]}#map`)
  const map = page.getByRole('region', { name: 'Node and terrain map' })
  const partial = page.getByText('Some map tiles didn’t load.', { exact: true })
  const unavailable = page.getByText('Map tiles couldn’t load.', { exact: true })
  const retry = page.getByRole('button', { name: 'Retry map tiles' })
  await partial.waitFor()
  assert.equal(await unavailable.count(), 0)

  // Pan away from the failed tile at the same zoom.
  const viewport = await map.boundingBox()
  const centerX = viewport.x + viewport.width / 2
  const centerY = viewport.y + viewport.height / 2
  await page.mouse.move(centerX, centerY)
  await page.mouse.down()
  await page.mouse.move(centerX - 150, centerY, { steps: 8 })
  await page.mouse.up()
  await partial.waitFor({ state: 'detached' })
  assert.equal(await retry.count(), 0)

  await map.getByTitle('Zoom in', { exact: true }).click()
  await page.waitForFunction(() => !document.querySelector('.leaflet-zoom-anim') &&
    [...document.querySelectorAll('.leaflet-tile')].some((tile) => new URL(tile.src).pathname.startsWith('/3/') && tile.naturalWidth > 0))
  assert.equal(await retry.count(), 0)

  // A complete failure has its own notice. Retrying redraws the same zoom level.
  outage = true
  failOne = false
  const outageRequest = page.waitForRequest('https://tile.openstreetmap.org/4/**')
  await map.getByTitle('Zoom in', { exact: true }).click()
  await outageRequest
  await unavailable.waitFor()
  assert.equal(await partial.count(), 0)
  outage = false
  const retryRequest = page.waitForRequest('https://tile.openstreetmap.org/4/**')
  await retry.click()
  await retryRequest
  await page.waitForFunction(() => [...document.querySelectorAll('.leaflet-tile')].some((tile) =>
    new URL(tile.src).pathname.startsWith('/4/') && tile.naturalWidth > 0))
  await retry.waitFor({ state: 'detached' })
  await map.getByRole('link', { name: 'OpenStreetMap contributors' }).waitFor()
})
