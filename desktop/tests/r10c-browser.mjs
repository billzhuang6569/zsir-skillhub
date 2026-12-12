/** Optional: R10C_PLAYWRIGHT_MODULE=/path/to/playwright/index.mjs node tests/r10c-browser.mjs [output-directory]. */
import assert from 'node:assert/strict'
import { build } from 'vite'
import react from '@vitejs/plugin-react'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join, resolve, extname } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { execFileSync } from 'node:child_process'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const output = resolve(process.argv[2] || join(tmpdir(), 'r10c-browser-results'))
const temporary = await mkdtemp(join(tmpdir(), 'r10c-rendered-'))
await mkdir(output, { recursive: true })
const { chromium } = await import(process.env.R10C_PLAYWRIGHT_MODULE ? pathToFileURL(resolve(process.env.R10C_PLAYWRIGHT_MODULE)).href : 'playwright')
const errors = []
const results = { source: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim(), fixture: 'Real TeamSharedPage, TeamSwitcher, TeamSpotlight, SkillLibraryList, UserProfileModal, VersionChip, ScrollStableWorkspace and production CSS; cached read-only fixture; native I/O and Inspector detail body excluded', measurements: [] }
let browser
let server
try {
  await build({ configFile: false, root, plugins: [
    { name: 'r10c-read-only-fixture', enforce: 'pre', resolveId(id) { if (id === 'r10c-fixture-io') return '\0r10c-fixture-io' }, load(id) { if (id === '\0r10c-fixture-io') return `export class ApiError extends Error{}; const offline=async()=>{throw new Error('Fixture offline cache')};export const apiGetTeams=offline,apiGetMySkills=offline,apiGetTeamSkills=offline,getLocalSkills=offline; export const sameSpace=(a,b)=>a?.spaceId===b?.spaceId&&a?.generation===b?.generation;export const getSkillEnvSourcePolicy=async()=>[];export const librarySyncStatus=async()=>({userId:'fixture-user',lastRun:null});export const currentSpace=async()=>({spaceId:'official',generation:1});export const authState=async()=>({});export const clearNativeAuthSession=async()=>null;export const openYitanAccountPortal=async()=>{};` }, transform(code, id) {
      if (id.endsWith('/pages/TeamSharedPage.tsx')) return code.replace(/from '\.\.\/lib\/(api|tauri)\.js'/g, "from 'r10c-fixture-io'")
      if (id.endsWith('/components/UserProfileModal.tsx')) return code.replace(/from '\.\.\/lib\/tauri\.js'/g, "from 'r10c-fixture-io'")
    } }, react(),
  ], define: { __SKILLHUB_DEV__: 'false' }, build: { outDir: temporary, emptyOutDir: true, rollupOptions: { input: resolve(root, 'tests/fixtures/r10c-browser.html') } } })
  server = createServer(async (request, response) => {
    try {
      const path = resolve(temporary, `.${new URL(request.url, 'http://fixture').pathname}`)
      if (!path.startsWith(temporary + '/')) throw new Error('Invalid path')
      const types = { '.html': 'text/html', '.css': 'text/css', '.js': 'application/javascript' }
      response.setHeader('Content-Type', types[extname(path)] || 'application/octet-stream')
      response.end(await readFile(path))
    } catch { response.writeHead(404); response.end() }
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  browser = await chromium.launch({ headless: true, ...(process.env.R10C_CHROMIUM ? { executablePath: process.env.R10C_CHROMIUM } : {}) })
  const page = await browser.newPage({ viewport: { width: 1500, height: 950 }, reducedMotion: 'reduce' })
  page.on('pageerror', error => errors.push(String(error)))
  await page.route('**/*', route => new URL(route.request().url()).hostname === '127.0.0.1' ? route.continue() : route.abort())
  const wait = () => page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
  const noNested = async () => assert.equal(await page.locator('button button').count(), 0, 'no nested buttons')
  const measure = async (label, action) => {
    const before = await page.locator('.skill-library-row[data-skill-id="skill-38"]').evaluate(row => ({ top: row.getBoundingClientRect().top, scroll: row.closest('.list-scroll').scrollTop }))
    await action()
    await wait()
    const after = await page.locator('.skill-library-row[data-skill-id="skill-38"]').evaluate(row => ({ top: row.getBoundingClientRect().top, scroll: row.closest('.list-scroll').scrollTop }))
    const rowDrift = Math.abs(after.top - before.top)
    results.measurements.push({ label, rowDrift, before, after })
    assert.ok(rowDrift <= 0.1, `${label}: ${rowDrift}px row drift`)
  }
  await page.goto(`http://127.0.0.1:${port}/tests/fixtures/r10c-browser.html`)
  await page.locator('.skill-library-row').first().waitFor()
  await page.locator('[data-test="close-inspector"]').click()
  await wait()
  for (const reducedMotion of ['reduce', 'no-preference']) for (const width of [1500, 1100]) {
    await page.emulateMedia({ reducedMotion })
    await page.setViewportSize({ width, height: 950 })
    await wait()
    await noNested()
    await page.locator('.team-shared-selector-trigger').click()
    const rail = await page.locator('.tp-pick-row').evaluateAll(rows => {
      const pins = rows.map(row => row.querySelector('.tp-pick-pin').getBoundingClientRect().left)
      const updates = rows.map(row => row.querySelector('.tp-pick-upd-slot').getBoundingClientRect().left)
      return { pinDrift: Math.max(...pins) - Math.min(...pins), updateDrift: Math.max(...updates) - Math.min(...updates) }
    })
    results.measurements.push({ label: `picker-${width}-${reducedMotion}`, ...rail })
    assert.deepEqual(rail, { pinDrift: 0, updateDrift: 0 })
    assert.equal(await page.locator('body > .team-picker-pop').count(), 1)
    await page.getByRole('textbox', { name: 'Search teams' }).fill('Team 7')
    assert.equal(await page.locator('.tp-pick-row').count(), 1)
    await page.getByRole('textbox', { name: 'Search teams' }).fill('')
    const pin = page.getByRole('button', { name: 'Pin team Design Ops', exact: true })
    if (await pin.getAttribute('aria-pressed') !== 'true') await pin.click()
    assert.equal(await page.getByRole('group', { name: 'Pinned', exact: true }).count(), 1)
    await page.keyboard.press('Escape')
    await page.locator('.skill-library-row[data-skill-id="skill-38"]').evaluate(row => row.scrollIntoView({ block: 'center' }))
    await wait()
    await measure(`open-${width}-${reducedMotion}`, () => page.locator('.skill-library-row[data-skill-id="skill-38"] .skill-top-name').click())
    const openOverflow = await page.locator('.team-portal-scroll').evaluate(node => node.scrollWidth - node.clientWidth)
    results.measurements.push({ label: `open-overflow-${width}-${reducedMotion}`, pixels: openOverflow })
    assert.equal(openOverflow, 0)
    await measure(`switch-${width}-${reducedMotion}`, () => page.locator('.skill-library-row[data-skill-id="skill-37"] .skill-top-name').click())
    await measure(`close-${width}-${reducedMotion}`, () => page.locator('[data-test="close-inspector"]').click())
    const overflow = await page.evaluate(() => ({ document: document.documentElement.scrollWidth - innerWidth, scrollport: document.querySelector('.team-portal-scroll').scrollWidth - document.querySelector('.team-portal-scroll').clientWidth }))
    results.measurements.push({ label: `overflow-${width}`, ...overflow })
    assert.deepEqual(overflow, { document: 0, scrollport: 0 })
    await page.locator('.team-portal-scroll').evaluate(node => { node.scrollTop = 0 })
    await wait()
    await page.screenshot({ path: join(output, `portal-${width}.jpg`), type: 'jpeg', quality: 85, animations: 'disabled' })
  }
  await page.getByRole('textbox', { name: 'Search team skills' }).fill('Ada')
  await page.locator('.tp-spotlight-bar').waitFor()
  assert.equal(await page.locator('.skill-library-row').count(), 20)
  await page.getByRole('button', { name: 'Clear search', exact: true }).click()
  await page.locator('.tp-cat-pill').filter({ hasText: /^Writing/ }).click()
  assert.equal(await page.locator('.skill-library-row').count(), 20)
  await page.locator('.tp-cat-pill').filter({ hasText: /^All/ }).click()
  const odometer = page.locator('.skill-library-row .ver-odo').first()
  await odometer.hover()
  const drum = odometer.locator('.ver-odo-drum')
  const versionLoop = await drum.evaluate(node => {
    const style = getComputedStyle(node)
    const animation = node.getAnimations().find(animation => animation.animationName === 'version-roll')
    if (!animation) throw new Error('Version loop did not start')
    animation.pause()
    const sample = time => { animation.currentTime = time; return new DOMMatrix(getComputedStyle(node).transform).m42 }
    return { name: style.animationName, duration: style.animationDuration, iterations: style.animationIterationCount, old: sample(660), oldAgain: sample(2860), next: sample(1760), nextAgain: sample(3960) }
  })
  assert.equal(versionLoop.name, 'version-roll')
  assert.equal(versionLoop.duration, '2.2s')
  assert.equal(versionLoop.iterations, 'infinite')
  assert.equal(versionLoop.old, -14)
  assert.equal(versionLoop.oldAgain, versionLoop.old)
  assert.equal(versionLoop.next, -28)
  assert.equal(versionLoop.nextAgain, versionLoop.next)
  results.measurements.push({ label: 'version-loop-two-cycles', ...versionLoop })
  assert.equal(await odometer.evaluate(node => getComputedStyle(node).color), 'rgb(85, 88, 198)')
  const avatar = page.locator('.tp-spot-row .skill-av.shared').first()
  const ringStyle = () => avatar.evaluate(node => { const style = getComputedStyle(node, '::after'); return { name: style.animationName, duration: style.animationDuration, iterations: style.animationIterationCount, inset: style.inset, padding: style.padding } })
  const ring = await ringStyle()
  assert.equal(ring.name, 'aura-spin')
  assert.equal(ring.duration, '8s')
  assert.equal(ring.iterations, 'infinite')
  await avatar.hover()
  assert.deepEqual(await ringStyle(), ring, 'hover preserves ring geometry and speed')
  results.measurements.push({ label: 'shared-avatar-loop', ...ring })
  await page.mouse.move(5, 5)
  await drum.evaluate(node => Promise.all(node.getAnimations().map(animation => animation.finished.catch(() => {}))))
  assert.equal(await drum.evaluate(node => getComputedStyle(node).animationName), 'none')
  assert.equal(await drum.evaluate(node => new DOMMatrix(getComputedStyle(node).transform).m42), 0, 'new version at rest')
  await odometer.hover()
  await page.emulateMedia({ reducedMotion: 'reduce' })
  assert.equal(await drum.evaluate(node => getComputedStyle(node).animationName), 'none')
  assert.equal((await ringStyle()).name, 'none')
  assert.notEqual(await odometer.locator('.ver-odo-reduced').evaluate(node => getComputedStyle(node).display), 'none')
  assert.equal(await odometer.locator('.ver-odo-window').evaluate(node => getComputedStyle(node).display), 'none')
  await page.locator('[data-test="personal"]').click()
  await page.evaluate(() => Promise.all(document.querySelector('.app-main').getAnimations({ subtree: true }).filter(animation => animation.effect.getTiming().iterations !== Infinity).map(animation => animation.finished.catch(() => {}))))
  await page.locator('.skill-library-row[data-skill-id="skill-38"]').evaluate(row => row.scrollIntoView({ block: 'center' }))
  await measure('personal-open', () => page.locator('.skill-library-row[data-skill-id="skill-38"] .skill-top-name').click())
  await measure('personal-close', () => page.locator('[data-test="close-inspector"]').click())
  for (const theme of ['light', 'dark']) {
    await page.evaluate(theme => { document.documentElement.dataset.theme = theme }, theme)
    await page.locator('[data-test="profile"]').click()
    const modal = page.locator('.profile-modal-card')
    const surface = await modal.evaluate(node => ({ color: getComputedStyle(node).backgroundColor, blur: getComputedStyle(node).backdropFilter, heroBackground: getComputedStyle(node.querySelector('.profile-hero')).backgroundColor, metricGap: getComputedStyle(node.querySelector('.profile-stat-grid')).columnGap }))
    assert.equal(surface.color, theme === 'light' ? 'rgb(255, 255, 255)' : 'rgb(23, 25, 33)')
    assert.equal(surface.blur, 'none')
    assert.equal(surface.heroBackground, 'rgba(0, 0, 0, 0)')
    results.measurements.push({ label: `account-${theme}`, ...surface })
    await noNested()
    await page.screenshot({ path: join(output, `account-${theme}.jpg`), type: 'jpeg', quality: 85, animations: 'disabled' })
    await page.keyboard.press('Escape')
  }
  await page.locator('[data-test="guest"]').click()
  await page.getByText('Local only · Not synced', { exact: true }).waitFor()
  assert.equal(await page.getByText('Sign in to unlock', { exact: true }).count(), 2)
  await page.screenshot({ path: join(output, 'account-guest.jpg'), type: 'jpeg', quality: 85, animations: 'disabled' })
  await noNested()
  assert.deepEqual(errors, [])
  results.pageErrors = errors
  results.exitCode = 0
  console.log(JSON.stringify(results, null, 2))
} catch (error) {
  results.exitCode = 1
  results.error = String(error)
  results.pageErrors = errors
  console.error(error)
  throw error
} finally {
  await writeFile(join(output, 'browser-results.json'), JSON.stringify(results, null, 2))
  await browser?.close()
  await new Promise(resolve => server ? server.close(resolve) : resolve())
  await rm(temporary, { recursive: true, force: true })
}
