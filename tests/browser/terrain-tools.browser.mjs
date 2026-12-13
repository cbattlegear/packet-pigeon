import assert from 'node:assert/strict'
import test from 'node:test'
import { chromium } from 'playwright-core'
import { createServer } from 'vite'
import { openWorkspaceMenu } from './workspace-menu.mjs'

test('Tools puts the calculator first and returns to it after picking a point on the map', async (t) => {
  const server = await createServer({ server: { host: '127.0.0.1', port: 0 }, logLevel: 'silent' })
  t.after(() => server.close())
  await server.listen()
  const browser = await chromium.launch({ channel: 'chrome' })
  t.after(() => browser.close())
  const page = await browser.newPage({ viewport: { width: 390, height: 840 }, colorScheme: 'dark' })
  page.setDefaultTimeout(8000)
  await page.route('https://api.open-meteo.com/v1/elevation?*', (route) => {
    const { searchParams } = new URL(route.request().url())
    const count = searchParams.get('latitude').split(',').length
    return route.fulfill({ json: { elevation: Array(count).fill(400) }, headers: { 'access-control-allow-origin': '*' } })
  })
  await page.goto(`${server.resolvedUrls.local[0]}#map`)
  const map = page.getByRole('region', { name: 'Node and terrain map' })
  await map.waitFor()
  await openWorkspaceMenu(page, 'More')
  await page.getByRole('link', { name: 'Terrain & coverage', exact: true }).click()
  const calculator = page.getByRole('region', { name: 'Line of sight and coverage' })
  await calculator.waitFor()
  assert.ok(await calculator.evaluate((element) => element.getBoundingClientRect().top < innerHeight / 2))
  await calculator.getByRole('radio', { name: 'Line of sight', exact: true }).focus()
  await page.keyboard.press('ArrowRight')
  assert.ok(await calculator.getByRole('radio', { name: 'Antenna coverage', exact: true }).isChecked())
  await calculator.getByRole('button', { name: 'Calculate coverage' }).waitFor()
  await calculator.getByText('Line of sight', { exact: true }).click()
  await calculator.getByRole('button', { name: 'Pick start on map' }).click()
  await map.click({ position: { x: 155, y: 150 } })
  const start = calculator.getByLabel('Start latitude')
  assert.notEqual(await start.inputValue(), '')
  assert.ok(await calculator.evaluate((element) => document.activeElement === element))
  await start.fill('47')
  await calculator.getByLabel('Start longitude').fill('-97')
  await calculator.getByLabel('End latitude').fill('47.01')
  await calculator.getByLabel('End longitude').fill('-97')
  const calculate = calculator.getByRole('button', { name: 'Calculate line of sight' })
  assert.ok(await calculate.evaluate((element) => {
    const style = getComputedStyle(element)
    const surface = getComputedStyle(document.documentElement).backgroundColor
    return style.color !== style.backgroundColor && style.backgroundColor !== surface
  }))
  await calculate.click()
  await calculator.getByRole('img', { name: 'Terrain profile with an overlaid line between the two antennas' }).waitFor()
  await calculator.getByRole('button', { name: 'View path on map' }).click()
  const back = page.getByRole('button', { name: 'Back to calculator' })
  assert.ok(await back.evaluate((element) => {
    const { top, bottom } = element.getBoundingClientRect()
    const header = document.querySelector('.app-header').getBoundingClientRect()
    return top >= header.bottom && bottom <= innerHeight
  }))
  await back.click()
  assert.equal(await start.inputValue(), '47')
  assert.ok(await calculator.evaluate((element) => document.activeElement === element))
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
})
