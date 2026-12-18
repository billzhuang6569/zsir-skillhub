/** From desktop/: PLAYWRIGHT_MODULE=/path/to/playwright/index.mjs node tests/team-share-browser.mjs */
import assert from 'node:assert/strict'
import { fileURLToPath, pathToFileURL } from 'node:url'
import react from '@vitejs/plugin-react'
import { createServer } from 'vite'

const root = fileURLToPath(new URL('../', import.meta.url))
const server = await createServer({ root, configFile: false, plugins: [react()],
  define: { __SKILLHUB_DEV__: 'false' }, server: { host: '127.0.0.1', port: 0 } })
let browser
try {
  await server.listen()
  const { chromium } = await import(process.env.PLAYWRIGHT_MODULE ? pathToFileURL(process.env.PLAYWRIGHT_MODULE).href : 'playwright')
  browser = await chromium.launch({ channel: 'chrome', headless: true })
  const page = await browser.newPage()
  page.setDefaultTimeout(6000)
  const errors = []
  page.on('pageerror', error => errors.push(error.message))
  const dialog = page.getByRole('dialog')
  const share = dialog.getByRole('button', { name: 'Share', exact: true })
  const id = suffix => `00000000-0000-4000-8000-0000000000${suffix}`
  const enqueues = () => page.evaluate(() => window.shareFixture.enqueues)
  const open = () => page.getByRole('button', { name: 'Open team sharing' }).click()
  const select = () => dialog.getByRole('radio', { name: 'Fixture team', exact: true }).check()
  const load = async (query = '') => {
    await page.goto(`${server.resolvedUrls.local[0]}tests/fixtures/team-share-browser.html?${query}`)
    await open()
    await select()
  }

  await load('refresh')
  await dialog.getByText('Could not verify sharing status.', { exact: true }).waitFor()
  assert.equal(await share.isDisabled(), true)
  await dialog.getByRole('button', { name: 'Retry verification' }).click()
  // Reopening with a profile-only rename keeps the same saved Git and exact entry.
  await dialog.getByRole('button', { name: 'Cancel' }).click()
  await page.evaluate(() => window.shareFixture.rename())
  await open()
  await select()
  await dialog.getByText('Renamed title', { exact: true }).waitFor()
  await share.click()
  await dialog.waitFor({ state: 'hidden' })
  const [prepare, pin] = await enqueues()
  assert.deepEqual(prepare.intent, {
    type: 'prepareVersion', localSkillId: 'fixture', versionLabel: '0.1.0',
    target: { type: 'libraryEntry', entryId: id('02'), expectedRevision: 12, expectedAuthorSkillId: null,
      sharePreparation: { teamId: id('04'), membershipId: id('05'), previousSkillId: id('03') } },
  })
  assert.deepEqual(prepare.payload, { type: 'savedVersion', expectedGitHash: 'a'.repeat(40), expectedReceiptId: undefined })
  assert.deepEqual(pin.intent, {
    type: 'shareVersion', teamId: id('04'), membershipId: id('05'), expectedShareRevision: 0,
    source: { type: 'prepared', operationId: prepare.clientOperationId, expectedSkillId: undefined,
      previousShare: { skillId: id('03'), expectedShareRevision: 9 } },
  })
  console.log('PASS actual dialog retries inventory, reopens with saved name, freezes the exact pending share')

  for (const [mode, reason] of [
    ['missing', /missing from your account library/],
    ['shared', 'Already shared'],
    ['old', /Update the server/],
    ['unpublished', /Publish this saved version/],
  ]) {
    await load(mode)
    await dialog.getByText(reason, { exact: typeof reason === 'string' }).waitFor()
    assert.equal(await share.isDisabled(), true)
    assert.equal(await dialog.getByRole('checkbox').count(), 0)
    assert.deepEqual(await enqueues(), [])
  }
  await load('slow')
  await page.evaluate(() => { window.shareFixture.switchAccount(); window.shareFixture.releaseRead() })
  await dialog.waitFor({ state: 'hidden' })
  assert.deepEqual(await enqueues(), [])
  await load('batch')
  await dialog.getByText('A saved version could not be verified.', { exact: true }).waitFor()
  await share.click()
  await dialog.waitFor({ state: 'hidden' })
  assert.equal((await enqueues()).length, 2)
  console.log('PASS actual dialog blocks missing, already shared and old-server entries, fences account change, and submits only the eligible row in a batch')

  await load('author')
  assert.equal(await dialog.getByRole('checkbox').count(), 0)
  await share.click()
  await dialog.waitFor({ state: 'hidden' })
  assert.deepEqual((await enqueues())[0].intent.target, { type: 'existingAuthor', skillId: id('03') })
  await load('join')
  assert.equal(await share.isDisabled(), true)
  await dialog.getByRole('checkbox', { name: 'Add selected local Skills to my account library' }).check()
  await share.click()
  await dialog.waitFor({ state: 'hidden' })
  assert.deepEqual((await enqueues())[0].intent.target, { type: 'createLibraryEntry' })
  await load('bound')
  await page.waitForFunction(() => !Array.from(document.querySelectorAll('button')).find(button => button.textContent === 'Share')?.disabled)
  await dialog.getByRole('button', { name: 'Cancel' }).click()
  await page.evaluate(() => window.shareFixture.offline())
  await open()
  await select()
  await share.click()
  await dialog.waitFor({ state: 'hidden' })
  assert.deepEqual((await enqueues())[0].intent.source, { type: 'formal', skillId: id('03'), versionId: id('07') })
  assert.equal((await enqueues()).length, 1)
  await load()
  await page.waitForFunction(() => !Array.from(document.querySelectorAll('button')).find(button => button.textContent === 'Share')?.disabled)
  await dialog.getByRole('button', { name: 'Cancel' }).click()
  await page.evaluate(() => window.shareFixture.offline())
  await open()
  await select()
  await dialog.getByText('Connect to verify sharing status.', { exact: true }).waitFor()
  assert.equal(await share.isDisabled(), true)
  assert.deepEqual(await enqueues(), [])
  assert.deepEqual(errors, [])
  console.log('PASS actual dialog distinguishes an existing author from explicit consent to join')
  console.log('PASS actual dialog reopens offline with a verified bound asset and cached membership, and blocks an unbound asset')
} finally {
  await browser?.close()
  await server.close()
}
