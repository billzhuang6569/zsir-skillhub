/** Real production pages/components on a Vite dev server; deterministic native/API transports. */
import assert from 'node:assert/strict'
import { createServer } from 'vite'
import react from '@vitejs/plugin-react'
import ts from 'typescript'
import { mkdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const output = process.argv[2] || join(tmpdir(), 'feat-r13-polish-ui')
await mkdir(output, { recursive: true })
const { chromium } = await import(pathToFileURL(process.env.R10C_PLAYWRIGHT_MODULE || '/tmp/r10c-browser/node_modules/playwright/index.mjs').href)
const results = { checks: [], errors: [], screenshots: [], environment: 'system Chrome channel: chrome; Vite; real pages and CSS; simulated native/API transports; no production writes' }
const server = await createServer({ configFile: false, root, plugins: [{ name: 'r13-native-api-fixture', enforce: 'pre',
  resolveId(id) { if (id === '@tauri-apps/api/core') return '\0r13-native' },
  load(id) { if (id === '\0r13-native') return 'export const invoke=(command,args)=>window.fixtureInvoke(command,args);export const isTauri=()=>false;export const convertFileSrc=path=>path;export const transformCallback=()=>1;export class Resource{};export class Channel{};' },
  transform(code, id) {
    if (id.endsWith('/lib/api.ts')) {
      const ast = ts.createSourceFile(id, code, ts.ScriptTarget.Latest, true)
      const fn = ast.statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === 'apiResponse')
      return code.slice(0, fn.body.pos) + ' { return new Response(JSON.stringify(window.fixtureApi(path, options)), {status:200,headers:{"Content-Type":"application/json"}}) }' + code.slice(fn.body.end)
    }
  },
}, react()], define: { __SKILLHUB_DEV__: 'false', __REACT300_REPRO__: 'false' }, optimizeDeps: { exclude: ['@tauri-apps/api', '@tauri-apps/plugin-opener'] }, server: { host: '127.0.0.1', port: 0 } })
let browser, page
try {
  await server.listen()
  browser = await chromium.launch({ channel: 'chrome', headless: true })
  page = await browser.newPage({ viewport: { width: 1440, height: 1000 } })
  page.on('pageerror', error => results.errors.push(`pageerror: ${error}`))
  page.on('console', message => { if (message.type() === 'error') results.errors.push(`console.error: ${message.text()}`) })
  page.setDefaultTimeout(15000)
  await page.addInitScript(() => { window.__TAURI_INTERNALS__ = { invoke: (command, args) => window.fixtureInvoke(command, args), metadata: { currentWindow: { label: 'main' }, currentWebview: { label: 'main' } } } })
  await page.route('**/*', route => new URL(route.request().url()).hostname === '127.0.0.1' ? route.continue() : route.abort())
  const settle = () => page.evaluate(() => Promise.all(document.getAnimations().filter(animation => animation.effect.getTiming().iterations !== Infinity).map(animation => animation.finished.catch(() => {}))))
  const check = name => { results.checks.push(name); console.log(`PASS: ${name}`) }
  const clean = async () => {
    assert.deepEqual(results.errors, [])
    const overflow = await page.evaluate(() => [...document.querySelectorAll('.app-shell,.app-main,.batch-bar,.submit-store-modal,.settings-group')].filter(node => node.clientWidth > 0 && node.scrollWidth > node.clientWidth + 2).map(node => ({ class: node.className, width: node.clientWidth, scroll: node.scrollWidth })))
    assert.deepEqual(overflow, [], 'no horizontal overflow')
  }
  const screenshot = async name => { await settle(); await clean(); const path = join(output, name); await page.screenshot({ path }); results.screenshots.push(path) }
  const nav = async view => { await page.locator(`[data-nav="${view}"]`).click(); await settle() }
  const openStore = async (id = 'skill-0') => {
    await page.locator('.submit-store-modal').waitFor({ state: 'detached' })
    await page.locator('.cat-pill.is-all').click(); await settle()
    await page.evaluate(id => { const state = window.fixtureStore.getState(), skill = state.skills.find(item => item.name === `skill-${String(id.split('-')[1]).padStart(2, '0')}`); state.openSkillSheet(skill?.id ?? id, 'profile') }, id)
    await page.locator('.detail-sheet h2').filter({ hasText: `Skill ${id.split('-')[1]}` }).waitFor()
    await page.locator('.marketplace-share-actions .btn-obsidian').click()
    await page.locator('.submit-store-modal').waitFor(); await settle()
  }
  await page.goto(`${server.resolvedUrls.local[0]}tests/fixtures/app-motion-browser.html?r13=1`)
  await nav('skills'); await page.waitForFunction(() => !document.querySelector('.cat-add-btn')?.disabled)
  // A single selected Skill keeps its Inspector and category strip; second selection takes the same slot.
  const rows = page.locator('.skill-library-row')
  await rows.first().click(); await settle()
  assert.equal(await page.locator('.batch-bar').count(), 0)
  assert.equal(await page.locator('.cat-slot-layer').evaluate(node => node.inert), false)
  assert.equal(await page.locator('.detail-sheet').count(), 1)
  await screenshot('01-skills-single-no-batch.png')
  const slotHeight = await page.locator('.skills-batch-slot').evaluate(node => node.getBoundingClientRect().height)
  await rows.nth(1).click({ modifiers: ['Meta'] }); await settle()
  assert.equal(await page.locator('.batch-count').count(), 1)
  assert.equal(await page.locator('.skills-batch-slot').evaluate(node => node.getBoundingClientRect().height), slotHeight)
  for (const width of [1180, 1440]) {
    await page.setViewportSize({ width, height: 1000 }); await settle()
    for (const label of await page.locator('.batch-btn-label,.batch-quick-label').all()) assert.equal(await label.isVisible(), true)
    await clean()
  }
  await screenshot('02-skills-multi-batch-parity.png')
  await rows.nth(1).click({ modifiers: ['Meta'] }); await settle()
  await page.locator('.batch-bar').waitFor({ state: 'detached' })
  assert.equal(await page.locator('.batch-bar').count(), 0)
  assert.equal(await page.locator('.cat-slot-layer').evaluate(node => node.inert), false)
  assert.equal(await page.locator('.skills-batch-slot').evaluate(node => node.getBoundingClientRect().height), slotHeight)
  await rows.nth(1).click({ modifiers: ['Meta'] }); await settle()
  check('single/multiple selection threshold, Inspector, full desktop labels, pinned 44px slot and 0px height drift')
  await page.getByRole('button', { name: 'Clear selection', exact: true }).click(); await settle()
  await page.getByRole('button', { name: 'Close inspector', exact: true }).click(); await settle()
  // Real pointer arbitration and persistence after server refresh/navigation/reload.
  const first = page.locator('.cat-label').first(), box = await first.boundingBox()
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2); await page.mouse.down()
  await page.waitForTimeout(180); assert.equal(await page.locator('.holding-reveal').count(), 0)
  await page.mouse.up(); await first.click(); await settle()
  await page.locator('.cat-pill.is-all').click()
  const hold = await page.locator('.cat-label').first().boundingBox()
  await page.mouse.move(hold.x + hold.width / 2, hold.y + hold.height / 2); await page.mouse.down()
  await page.waitForTimeout(380); assert.equal(await page.locator('.holding-reveal').count(), 1)
  await page.waitForTimeout(480); assert.equal(await page.locator('.cat-slot-layer.is-editing').count(), 1)
  await page.mouse.up(); await page.keyboard.press('Escape')
  const before = await page.locator('[data-category-id]').evaluateAll(nodes => nodes.map(node => node.dataset.categoryId))
  const from = await page.locator('.cat-label').first().boundingBox(), to = await page.locator('.cat-label').nth(1).boundingBox()
  await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2); await page.mouse.down()
  await page.mouse.move(to.x + to.width - 5, to.y + to.height / 2, { steps: 8 }); await page.mouse.up(); await settle()
  const after = await page.locator('[data-category-id]').evaluateAll(nodes => nodes.map(node => node.dataset.categoryId))
  assert.notDeepEqual(after, before); assert.equal(await page.locator('.cat-slot-layer.is-editing').count(), 0)
  await page.reload(); await page.waitForFunction(() => document.querySelectorAll('[data-category-id]').length === 3)
  assert.deepEqual(await page.locator('[data-category-id]').evaluateAll(nodes => nodes.map(node => node.dataset.categoryId)), after)
  check('real pointer 300ms silence, 800ms hold, direct drag cancellation and cached order after reload')
  await nav('team-skills'); await page.locator('.tp-taxonomy-bar [data-category-id]').first().waitFor()
  assert.notDeepEqual(await page.locator('.tp-taxonomy-bar [data-category-id]').evaluateAll(nodes => nodes.map(node => node.dataset.categoryId)), after)
  const teamFrom = await page.locator('.tp-taxonomy-bar .cat-label').first().boundingBox(), teamTo = await page.locator('.tp-taxonomy-bar .cat-label').nth(1).boundingBox()
  await page.mouse.move(teamFrom.x + teamFrom.width / 2, teamFrom.y + teamFrom.height / 2); await page.mouse.down()
  await page.mouse.move(teamTo.x + teamTo.width - 5, teamTo.y + teamTo.height / 2, { steps: 8 }); await page.mouse.up(); await settle()
  await page.waitForFunction(() => window.fixtureRequests.some(item => item.path === '/api/teams/team-0/management' && item.method === 'PATCH' && item.body.taxonomy.operations.some(op => op.type === 'reorderCategories')))
  assert.deepEqual(await page.locator('.tp-taxonomy-bar [data-category-id]').evaluateAll(nodes => nodes.map(node => node.dataset.categoryId)), after)
  check('team categories use their own cached order and preserve the team portal')
  await nav('skills'); await openStore()
  await page.locator('.ss-keys-box').waitFor()
  assert.equal(await page.locator('.ss-privacy-banner,.marketplace-disclosure').count(), 0)
  await page.getByRole('switch', { name: 'Also share linked keys with a team', exact: true }).click()
  await screenshot('03-submit-store-with-keys.png')
  await page.locator('.ss-ver-trigger').click(); await page.locator('.ss-ver-menu').getByRole('option').nth(1).click()
  assert.match(await page.locator('.ss-ver-trigger').innerText(), /0.3.0/)
  await page.locator('#ss-note').fill('Review this writing workflow.')
  await page.getByRole('button', { name: 'Submit for Review', exact: true }).click()
  await page.waitForFunction(() => window.fixtureCommandArgs.some(item => item.command === 'put_team_key'))
  const submitted = await page.evaluate(() => window.fixtureRequests.find(item => item.path.endsWith('/submissions') && item.method === 'POST'))
  assert.deepEqual(Object.keys(submitted.body).sort(), ['note', 'versionId'])
  assert.equal(submitted.body.versionId, 'release-0')
  assert.equal((await page.evaluate(() => window.fixtureCommandArgs.find(item => item.command === 'put_team_key'))).args.key, 'FAL_KEY')
  check('custom real-version selector and actual team sharing command; Store payload contains only version ID and note')
  await page.evaluate(() => { window.fixtureConfig.noPersonalKeys = true; window.fixtureStore.getState().closeSheet() })
  await page.locator('.detail-sheet').waitFor({ state: 'detached' })
  await openStore(); await screenshot('04-submit-store-no-keys.png')
  assert.equal(await page.locator('.ss-keys-box').count(), 0)
  await page.getByRole('button', { name: 'Close', exact: true }).click()
  await page.evaluate(() => { window.fixtureConfig.noPersonalKeys = false; window.fixtureStore.getState().closeSheet() }); await nav('settings')
  await page.locator('#settings-agents').scrollIntoViewIfNeeded(); await settle()
  assert.equal(await page.locator('.agents-unified-card').count(), 1)
  assert.equal(await page.getByRole('button', { name: 'Default Agents · This Device', exact: true }).count(), 0)
  await screenshot('05-settings-merged-agents.png')
  await page.getByRole('switch', { name: 'Default on sync: Claude Code', exact: true }).click()
  await page.waitForFunction(() => window.fixtureCommandArgs.some(item => item.command === 'deployment_set_policy'))
  assert.equal(await page.getByRole('switch', { name: 'Default on sync: Claude Code', exact: true }).getAttribute('aria-checked'), 'true')
  await page.locator('.agents-undetected-toggle').click(); assert.equal(await page.locator('.agents-undetected-inner').getByRole('switch').isEnabled(), false)
  await page.locator('#settings-help').scrollIntoViewIfNeeded(); await settle()
  await page.waitForFunction(() => document.querySelector('.about-brand-row .chip')?.textContent === 'v0.36.0')
  assert.match(await page.locator('.about-card').innerText(), /Copyright Reserved by @一探究竟的小庄Sir & 北京超光子文化传媒有限公司/)
  assert.equal(await page.locator('.about-brand-row').evaluate(node => getComputedStyle(node).flexDirection), 'row')
  await screenshot('06-settings-about.png')
  check('unified Agent policy read/write, collapsed disabled missing rows and horizontal About brand with real version')
  for (const theme of ['light', 'dark']) for (const language of ['en', 'zh-CN']) {
    await page.evaluate(({ theme, language }) => { document.documentElement.dataset.theme = theme; window.fixtureStore.getState().setLanguage(language) }, { theme, language })
    await page.locator('#settings-help').scrollIntoViewIfNeeded(); await screenshot(`06-settings-about-${theme}-${language}.png`)
    await page.locator('#settings-agents').scrollIntoViewIfNeeded(); await screenshot(`05-settings-agents-${theme}-${language}.png`)
    await nav('skills'); await page.locator('.cat-pill.is-all').click(); await settle()
    await rows.first().click(); await screenshot(`01-skills-single-${theme}-${language}.png`)
    assert.equal(await page.locator('.batch-bar').count(), 0)
    await rows.nth(1).click({ modifiers: ['Meta'] }); await screenshot(`02-skills-multi-${theme}-${language}.png`)
    for (const label of await page.locator('.batch-btn-label,.batch-quick-label').all()) assert.equal(await label.isVisible(), true)
    await page.locator('.batch-bar-acts .batch-btn').last().click(); await settle()
    await openStore()
    await page.locator('.ss-keys-box').waitFor(); await screenshot(`03-submit-store-${theme}-${language}.png`)
    await page.locator('.submit-store-modal .modal-head button').click()
    await page.evaluate(() => { window.fixtureConfig.noPersonalKeys = true; window.fixtureStore.getState().closeSheet() })
    await page.locator('.detail-sheet').waitFor({ state: 'detached' }); await openStore()
    await screenshot(`04-submit-store-no-keys-${theme}-${language}.png`)
    assert.equal(await page.locator('.ss-keys-box').count(), 0)
    await page.locator('.submit-store-modal .modal-head button').click()
    await page.evaluate(() => { window.fixtureConfig.noPersonalKeys = false; window.fixtureStore.getState().closeSheet() }); await nav('settings')
  }
  check('Pearl/Obsidian × English/Chinese screenshots, 0 console/page errors and 0 horizontal overflow')
  await clean()
} catch (error) {
  results.failure = String(error.stack ?? error)
  if (page) { await page.screenshot({ path: join(output, 'failure.png') }); await writeFile(join(output, 'failure.html'), await page.content()); console.log((await page.locator('body').innerText()).slice(-5000)); console.log(JSON.stringify(await page.evaluate(() => ({ skill: window.fixtureStore.getState().skills[0], server: window.fixtureStore.getState().serverInfo, errors: window.fixtureRequests.slice(-10) })))) }
  console.error(error)
  process.exitCode = 1
} finally {
  await writeFile(join(output, 'browser-results.json'), JSON.stringify(results, null, 2) + '\n')
  await browser?.close(); await server.close()
}
