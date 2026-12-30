export async function openWorkspaceMenu(page, name) {
  const summary = page.getByLabel(name, { exact: true })
  if (!await summary.evaluate((element) => element.parentElement.open)) await summary.click()
}

export async function selectCachedRadio(page, value) {
  await openWorkspaceMenu(page, 'Radio connection')
  await page.getByRole('combobox', { name: 'Cached radio' }).selectOption(value)
}

export async function syncMessages(page) {
  await openWorkspaceMenu(page, 'Radio connection')
  await page.locator('.connection-area').getByRole('button', { name: /Sync messages|Retry saving/ }).click()
}
