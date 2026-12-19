/** From desktop/: PLAYWRIGHT_MODULE=/path/to/playwright/index.mjs node tests/inspector-footer-browser.mjs */
import assert from 'node:assert/strict'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createServer } from 'vite'

const root = fileURLToPath(new URL('../', import.meta.url))
const server = await createServer({ root, server: { host: '127.0.0.1', port: 0 } })
let browser
try {
  await server.listen()
  const modulePath = process.env.PLAYWRIGHT_MODULE
  const { chromium } = await import(modulePath ? pathToFileURL(modulePath).href : 'playwright')
  browser = await chromium.launch({ channel: 'chrome', headless: true })
  const page = await browser.newPage({ viewport: { width: 860, height: 780 }, reducedMotion: 'reduce' })
  const errors = []
  page.on('pageerror', error => errors.push(error.message))
  page.setDefaultTimeout(6000)
  const url = `${server.resolvedUrls.local[0]}tests/fixtures/inspector-footer-browser.html`
  const load = (query = '') => page.goto(`${url}?${query}`)
  const footer = page.locator('.insp-foot')
  const sharing = page.locator('#skill-detail-share')
  const trigger = name => footer.getByRole('button', { name, exact: true })
  const getFixture = () => page.evaluate(() => ({
    ...window.inspectorFixture, switchAccount: undefined,
  }))
  const labels = () => footer.getByRole('button').allTextContents()

  for (const query of ['', 'team']) {
    await load(query)
    await trigger('Share to Team').waitFor()
    assert.deepEqual(await labels(), ['Share to Team', 'Open Folder', 'Submit to Store'])
    assert.equal(await page.getByRole('button', { name: 'Share to Team', exact: true }).count(), 1)
    assert.equal(await sharing.locator('.sh-panel').count(), 0)
    assert.deepEqual(await sharing.locator('.team-share-version').allTextContents(), ['v0.1.0', 'v0.2.0'])
    const rows = await sharing.locator('.team-share-row').evaluateAll(items => items.map(item => Math.round(item.getBoundingClientRect().height)))
    assert.deepEqual(rows, [48, 48])
    const overflow = sharing.getByRole('button', { name: 'Product Design options' })
    assert.deepEqual(await overflow.evaluate(button => {
      const style = getComputedStyle(button)
      return [style.borderTopWidth, style.boxShadow, style.backgroundColor, style.width]
    }), ['0px', 'none', 'rgba(0, 0, 0, 0)', '24px'])
    const push = sharing.getByRole('button', { name: 'Push to Product Design', exact: true })
    const pushStyle = () => push.evaluate(button => {
      const style = getComputedStyle(button)
      return { background: style.backgroundColor, color: style.color, width: style.width, height: style.height }
    })
    const idle = await pushStyle()
    assert.equal(idle.background, await sharing.locator('.team-share-version').first().evaluate(chip => getComputedStyle(chip).backgroundColor))
    assert.deepEqual([idle.width, idle.height], ['26px', '26px'])
    await push.hover()
    await page.waitForFunction(() => {
      const button = document.querySelector('.team-share-row .team-share-push')
      return button && getComputedStyle(button).backgroundColor === getComputedStyle(document.querySelector('.insp-head h2')).color
    })
    const hovered = await pushStyle()
    assert.equal(hovered.background, idle.color)
    const folder = await trigger('Open Folder').boundingBox()
    const store = await trigger('Submit to Store').boundingBox()
    assert.ok(Math.abs(folder.width - store.width) < 1)
    assert.equal(Math.round(store.x - folder.x - folder.width), 7)
    await sharing.getByRole('button', { name: 'Active keys · 1', exact: true }).click()
    assert.equal(await page.getByRole('tab', { name: 'Keys' }).getAttribute('aria-selected'), 'true')

    await trigger('Share to Team').click()
    const picker = page.getByRole('dialog', { name: 'Share to Team', exact: true })
    await picker.getByRole('checkbox', { name: 'Engineering', exact: true }).check()
    await picker.getByText('Design Review Guide', { exact: true }).waitFor()
    await picker.getByRole('button', { name: /^Share(?: · 1)?$/ }).click()
    await picker.waitFor({ state: 'hidden' })
    const queued = await getFixture()
    const share = queued.calls.find(call => call.command === 'operation_enqueue_share')
    assert.equal(share?.args.intent.source.skillId, queued.serverId)
    assert.equal(share?.args.intent.source.versionId, queued.releaseId)

    await trigger('Open Folder').click()
    let fixture = await getFixture()
    assert.equal(fixture.calls.find(call => call.command === 'open_skill_dir')?.args.skillId, fixture.localId)
    await page.locator('.insp-head').getByRole('button', { name: 'Manage skill' }).click()
    await page.getByRole('menuitem', { name: 'Manage Agents' }).click()
    const agents = page.getByRole('dialog', { name: 'Install Design Review Guide' })
    await agents.getByRole('button', { name: 'Cancel' }).click()
    await agents.waitFor({ state: 'hidden' })

    await trigger('Submit to Store').click()
    const dialog = page.getByRole('dialog', { name: 'Submit to Store', exact: true })
    const version = dialog.getByRole('button', { name: 'Release Version' })
    assert.match(await version.innerText(), /v0.2.0/)
    await version.click()
    await page.getByRole('option', { name: /v0\.1\.0/ }).click()
    await dialog.getByRole('textbox', { name: 'Review Notes' }).fill('Fixture review')
    await dialog.getByRole('button', { name: 'Submit for Review' }).click()
    await dialog.waitFor({ state: 'hidden' })
    fixture = await getFixture()
    const submission = fixture.requests.find(request => request.route === 'marketplace.submissions.create')
    assert.equal(submission?.params.skillId, fixture.serverId)
    assert.deepEqual(submission?.body.value, { versionId: fixture.previousId, note: 'Fixture review' })
    assert.ok(fixture.calls.some(call => call.command === 'get_skill_env_source_policy' && call.args.skillId === fixture.localId))
    if (query === 'team') assert.ok(fixture.requests.some(request => request.route === 'comments.list' && request.query.teamId))
  }
  console.log('PASS both official entries show the R26 footer and real controls use the same local source and owned server asset')

  await load('team&member')
  await trigger('Manage Agents').waitFor()
  assert.deepEqual(await labels(), ['Manage Agents', 'Folder', 'Manage'])
  assert.match(await sharing.innerText(), /0.1.0/)
  assert.equal(await page.getByRole('button', { name: 'Share to Team', exact: true }).count(), 0)
  assert.equal(await page.getByRole('button', { name: 'Submit to Store', exact: true }).count(), 0)
  assert.equal((await getFixture()).requests.filter(request => request.route === 'marketplace.mine').length, 0)

  await load('team&cloud')
  await trigger('Install to Device').waitFor()
  assert.deepEqual(await labels(), ['Install to Device'])
  assert.equal(await page.getByRole('button', { name: 'Share to Team', exact: true }).count(), 0)
  assert.equal(await page.getByRole('button', { name: 'Submit to Store', exact: true }).count(), 0)

  await load('team&cached')
  await trigger('Manage Agents').waitFor()
  assert.equal(await trigger('Share to Team').count(), 0)
  assert.equal(await trigger('Submit to Store').count(), 0)

  await load('team')
  await trigger('Share to Team').waitFor()
  await page.evaluate(() => window.inspectorFixture.switchAccount())
  await trigger('Share to Team').waitFor({ state: 'hidden' })
  assert.equal(await trigger('Submit to Store').count(), 0)
  console.log('PASS remote-only Skills, cache-only data, other authors and an account switch cannot acquire the author footer')

  for (const query of ['selfhost', 'team&selfhost']) {
    await load(query)
    await trigger('Share to Team').waitFor()
    assert.deepEqual(await labels(), ['Share to Team', 'Open Folder'])
    await trigger('Share to Team').click()
    const picker = page.getByRole('dialog', { name: 'Share to Team', exact: true })
    await picker.getByText('This server does not support exact version sharing.', { exact: true }).waitFor()
    assert.equal(await picker.getByRole('button', { name: 'Share', exact: true }).isDisabled(), true)
    await picker.getByRole('button', { name: 'Cancel', exact: true }).click()
    await picker.waitFor({ state: 'hidden' })
    await page.getByRole('button', { name: 'Manage skill' }).click()
    await page.getByRole('menuitem', { name: 'Publish to the official store' }).click()
    await page.locator('#skill-detail-store').getByRole('button', { name: 'Submit for review' }).click()
    const dialog = page.getByRole('dialog', { name: 'Submit to Store', exact: true })
    await dialog.getByRole('textbox', { name: 'Review Notes' }).fill('Self-host review')
    await dialog.getByRole('button', { name: 'Submit for Review' }).click()
    await dialog.waitFor({ state: 'hidden' })
    const fixture = await getFixture()
    assert.equal(fixture.calls.find(call => call.command === 'catalog_publish')?.args.input.sourceSkillId, fixture.serverId)
    assert.equal(fixture.requests.filter(request => request.route.startsWith('marketplace.')).length, 0)
  }
  assert.deepEqual(errors, [])
  console.log('PASS self-hosted entries with older capabilities retain the separate official Store session')
} finally {
  await browser?.close()
  await server.close()
}
