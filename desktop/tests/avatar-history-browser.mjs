/**
 * From desktop/: node tests/avatar-history-browser.mjs [output-directory]
 * Playwright is loaded from PLAYWRIGHT_MODULE (absolute module entry path) or node_modules.
 * Pass --serve to open the same local fixture manually in Orca or Chrome.
 */
import assert from 'node:assert/strict'
import { mkdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import react from '@vitejs/plugin-react'
import { createServer } from 'vite'

const root = fileURLToPath(new URL('../', import.meta.url))
const color = { a: '#c36374', b: '#366f9b', c: '#1f8b71', d: '#9b7636', e: '#6f569b' }
const server = await createServer({
  root, configFile: false, plugins: [{
    name: 'avatar-history-fixture-images',
    configureServer(vite) {
      vite.middlewares.use('/fixture-images', (request, response) => {
        const fill = color[request.url?.split('.')[0]?.slice(1)] ?? '#aaa'
        response.setHeader('Content-Type', 'image/svg+xml')
        response.end(`<svg xmlns="http://www.w3.org/2000/svg" width="96" height="96"><rect width="96" height="96" fill="${fill}"/><circle cx="48" cy="48" r="24" fill="#fff" opacity=".45"/></svg>`)
      })
    },
  }, react()],
  define: { __SKILLHUB_DEV__: 'false' }, server: { host: '127.0.0.1', port: 0 },
})
await server.listen()
const url = `${server.resolvedUrls.local[0]}tests/fixtures/avatar-history-browser.html`
if (process.argv.includes('--serve')) {
  console.log(url)
} else {
  let browser
  try {
    const modulePath = process.env.PLAYWRIGHT_MODULE
    const { chromium } = await import(modulePath ? pathToFileURL(resolve(modulePath)).href : 'playwright')
    browser = await chromium.launch({ channel: 'chrome', headless: true })
    const output = resolve(process.argv[2] ?? join(tmpdir(), 'skillhub-849-browser'))
    await mkdir(output, { recursive: true })
    const page = await browser.newPage({ viewport: { width: 1100, height: 800 } })
    const errors = []
    page.on('pageerror', error => errors.push(error.message))
    page.setDefaultTimeout(6000)
    await page.goto(url)
    const dialog = page.getByRole('dialog', { name: 'Skill Avatar', exact: true })
    const trigger = page.getByRole('button', { name: 'Change avatar', exact: true })
    const choice = name => dialog.getByRole('radio', { name, exact: true })
    const button = name => dialog.getByRole('button', { name, exact: true })
    const confirm = button('Use this avatar')
    const preview = page.locator('.sh-avatar-preview-image')
    const imageLoads = (selector, name) => page.waitForFunction(({ selector, name }) => {
      const image = document.querySelector(selector)
      return image?.getAttribute('src') === `/fixture-images/${name}.png` && image.naturalWidth > 0
    }, { selector, name })
    const previewIs = name => imageLoads('.sh-avatar-preview-image img', name)
    const log = name => console.log(`PASS ${name}`)
    const enqueues = () => page.evaluate(() => window.historyQA.enqueues)
    await imageLoads('.sh-avatar-button img', 'a')
    await trigger.click()
    await choice('Current avatar').waitFor()
    await imageLoads('.avatar-history-choice[aria-label="Current avatar"] img', 'a')
    await imageLoads('.avatar-history-choice[aria-label="Previous avatar 1"] img', 'b')
    await imageLoads('.avatar-history-choice[aria-label="Previous avatar 2"] img', 'c')
    await choice('Previous avatar 1').click()
    await previewIs('b')
    await page.screenshot({ path: join(output, '01-en-light-preview.jpg'), quality: 90 })
    await button('Cancel').click()
    await dialog.waitFor({ state: 'hidden' })
    await page.waitForFunction(() => document.activeElement?.classList.contains('sh-avatar-button'))
    assert.equal((await enqueues()).length, 0)
    await trigger.click()
    await choice('Current avatar').click()
    await confirm.click()
    await dialog.waitFor({ state: 'hidden' })
    assert.equal((await enqueues()).length, 0)
    log('preview, cancel, focus return, settled current closes without enqueue')

    // R15 upload on A. Reopen while B is pending, preview A, then settle the upload.
    await trigger.click()
    await button('Upload Image').click()
    await page.getByRole('button', { name: 'Use image', exact: true }).click()
    await button('Save').click()
    await dialog.waitFor({ state: 'hidden' })
    await trigger.click()
    await choice('Current avatar').waitFor()
    assert.match(await preview.locator('img').getAttribute('src'), /^data:image\//)
    await choice('Current avatar').click()
    await previewIs('a')
    assert.equal(await confirm.isDisabled(), true)
    assert.equal((await enqueues())[0].intent.type, 'setAvatar')
    await page.evaluate(() => window.historyQA.settle())
    await page.waitForFunction(() => document.querySelector('.avatar-history-choice[aria-checked="true"]')?.ariaLabel === 'Previous avatar 1')
    await previewIs('a')
    await imageLoads('.avatar-history-choice[aria-label="Current avatar"] img', 'b')
    assert.equal(await choice('Previous avatar 1').evaluate(node => node === document.activeElement), true)
    await confirm.click()
    await dialog.waitFor({ state: 'hidden' })
    let operations = await enqueues()
    assert.deepEqual(operations[1].intent, {
      type: 'selectAvatarHistory', target: { type: 'author', skillId: 'fixture-author' }, expectedRevision: 5,
      historyId: await page.evaluate(() => window.historyQA.a.id),
    })
    assert.equal(Object.hasOwn(operations[1], 'payload'), false)
    log('R15 in-flight upload reopens; A preview survives B settling and submits the new exact revision')

    // R16 enqueue A while B is current, then preview B until A settles.
    await trigger.click()
    await choice('Current avatar').waitFor()
    await previewIs('a')
    await choice('Current avatar').click()
    await previewIs('b')
    assert.equal(await confirm.isDisabled(), true)
    await page.evaluate(() => window.historyQA.settle(window.historyQA.a.id))
    await page.waitForFunction(() => document.querySelector('.avatar-history-choice[aria-checked="true"]')?.ariaLabel === 'Previous avatar 1')
    await previewIs('b')
    await confirm.click()
    await dialog.waitFor({ state: 'hidden' })
    operations = await enqueues()
    assert.equal(operations[2].intent.historyId, await page.evaluate(() => window.historyQA.b.id))
    assert.equal(operations[2].intent.expectedRevision, 6)
    await page.evaluate(() => window.historyQA.settle())
    log('R16 in-flight selection reopens; preview, focus and current marker stay independent')

    await page.emulateMedia({ reducedMotion: 'reduce' })
    await page.setViewportSize({ width: 620, height: 720 })
    await page.evaluate(() => { document.documentElement.dataset.theme = 'dark'; window.historyQA.setLanguage('zh-CN') })
    await page.getByRole('button', { name: '更换头像', exact: true }).click()
    const rail = page.getByRole('radiogroup', { name: '历史头像', exact: true })
    await rail.getByRole('radio', { name: '当前头像', exact: true }).focus()
    await page.keyboard.press('End')
    assert.equal(await rail.getByRole('radio', { name: '默认头像', exact: true }).getAttribute('aria-checked'), 'true')
    assert.equal(await preview.getAttribute('data-skill-avatar'), 'placeholder')
    assert.ok(await rail.evaluate(node => node.scrollLeft > 0 && node.scrollWidth > node.clientWidth))
    await page.screenshot({ path: join(output, '02-zh-dark-default.jpg'), quality: 90 })
    await page.keyboard.press('Home')
    await page.keyboard.press('ArrowRight')
    assert.equal(await rail.getByRole('radio', { name: '历史头像 1', exact: true }).getAttribute('aria-checked'), 'true')
    await page.keyboard.press('End')
    await page.getByRole('button', { name: '使用此头像', exact: true }).click()
    await rail.waitFor({ state: 'hidden' })
    operations = await enqueues()
    assert.equal(operations[3].intent.type, 'selectAvatarHistory')
    assert.equal(operations[3].intent.historyId, await page.evaluate(() => window.historyQA.initialItems.at(-1).id))
    assert.equal(Object.hasOwn(operations[3], 'payload'), false)
    await page.evaluate(() => window.historyQA.settle(window.historyQA.initialItems.at(-1).id))
    log('zh-CN, dark, 620px, reduced motion, keyboard and horizontal overflow; default writes history only')

    await page.reload()
    await trigger.click()
    await choice('Previous avatar 1').click()
    await confirm.click()
    await dialog.waitFor({ state: 'hidden' })
    await page.evaluate(() => window.historyQA.settle(window.historyQA.a.id, 'needsAttention'))
    await page.getByRole('button', { name: 'Review avatar selection', exact: true }).click()
    await dialog.getByText('The current avatar changed. Choose an avatar again.').waitFor()
    await previewIs('a')
    assert.equal((await enqueues()).length, 1)
    await choice('Previous avatar 1').click()
    await confirm.click()
    await dialog.waitFor({ state: 'hidden' })
    assert.equal((await enqueues())[1].intent.expectedRevision, 5)
    log('conflict rolls back to the confirmed avatar and requires a new explicit choice')

    await page.reload()
    await trigger.click()
    await choice('Current avatar').waitFor()
    await page.evaluate(() => { window.historyQA.setEmpty() })
    await page.keyboard.press('Escape')
    await dialog.waitFor({ state: 'hidden' })
    await trigger.click()
    await page.waitForFunction(() => window.historyQA.requests.filter(item => item.route === 'skill-avatars.history.get').length >= 2)
    await dialog.waitFor()
    assert.equal(await dialog.getByRole('radiogroup').count(), 0)
    await button('Cancel').click()
    await dialog.waitFor({ state: 'hidden' })
    const requests = () => page.evaluate(() => window.historyQA.requests.filter(item => item.route === 'skill-avatars.history.get').length)
    const reads = await requests()
    for (const queued of [true, false]) {
      await page.evaluate(queued => window.historyQA.setServer(false, queued), queued)
      await imageLoads('.sh-avatar-button img', 'a')
      await trigger.click()
      await button('Upload Image').waitFor()
      await previewIs('a')
      assert.equal(await dialog.getByRole('radiogroup').count(), 0)
      assert.equal(await requests(), reads)
      await page.keyboard.press('Escape')
      await dialog.waitFor({ state: 'hidden' })
    }
    assert.equal((await enqueues()).length, 0)
    log('empty history and older self-hosted servers leave upload visible with zero history IPC')

    await page.reload()
    await trigger.waitFor()
    await page.evaluate(() => window.historyQA.setDelay())
    await trigger.click()
    await page.waitForFunction(() => window.historyQA.requests.some(item => item.route === 'skill-avatars.history.get'))
    await page.evaluate(() => { window.historyQA.switchAccount('another-owner'); window.historyQA.releaseRead(); window.historyQA.switchAccount('fixture-owner') })
    await dialog.waitFor({ state: 'hidden' })
    assert.equal((await enqueues()).length, 0)
    log('old history response discarded across a same-Space A → B → A switch')

    await page.goto(`${url}?cold=1`)
    await trigger.click()
    await choice('Current avatar').click()
    assert.equal(await confirm.isDisabled(), true)
    await page.evaluate(() => window.historyQA.releaseJobs())
    await previewIs('a')
    assert.equal(await confirm.isDisabled(), true)
    await page.evaluate(() => window.historyQA.settle())
    await page.waitForFunction(() => document.querySelector('.avatar-history-choice[aria-checked="true"]')?.ariaLabel === 'Previous avatar 1')
    await previewIs('a')
    await confirm.click()
    await dialog.waitFor({ state: 'hidden' })
    assert.equal((await enqueues())[0].intent.expectedRevision, 5)
    assert.equal((await enqueues())[0].intent.historyId, await page.evaluate(() => window.historyQA.a.id))
    log('cold restart waits for the recovered write and preserves the chosen preview')

    await page.goto(`${url}?surfaces=1`)
    const personalImages = ['.skill-library-row:first-child .skill-av img', '.sidebar-quick-avatar img',
      '.skill-card:not(.marketplace) .skill-cat-icon img', '.insp-head .skill-av img']
    await Promise.all(personalImages.map(selector => imageLoads(selector, 'a')))
    const storeImages = '.skill-card.marketplace .skill-cat-icon img, .skill-library-row:nth-child(2) .skill-av img, .sidebar-quick-item:nth-child(2) .sidebar-quick-avatar img'
    assert.equal(await page.locator(storeImages).count(), 0)
    await page.evaluate(() => window.historyQA.setMediaSpace({ spaceId: 'selfhost-other', generation: 2 }))
    await page.waitForFunction(selectors => selectors.every(selector => !document.querySelector(selector)), personalImages)
    await page.evaluate(() => window.historyQA.setMediaSpace(window.historyQA.space))
    await Promise.all(personalImages.map(selector => imageLoads(selector, 'a')))
    await trigger.click()
    await choice('Previous avatar 1').click()
    await confirm.click()
    await dialog.waitFor({ state: 'hidden' })
    await page.evaluate(() => window.historyQA.settle())
    await page.waitForFunction(() => sessionStorage.getItem('fixture-avatar:selfhost-fixture:fixture-owner')?.startsWith('https://fixture.example.test/skillhub/media/bb/'))
    await Promise.all(personalImages.map(selector => imageLoads(selector, 'b')))
    assert.equal(await page.locator(storeImages).count(), 0)

    await page.goto(`${url}?surfaces=1&restart=1`)
    await Promise.all(personalImages.map(selector => imageLoads(selector, 'b')))
    await page.evaluate(() => window.historyQA.switchAccount('another-owner'))
    await page.waitForFunction(selectors => selectors.every(selector => !document.querySelector(selector)), personalImages)
    assert.equal(await page.locator(storeImages).count(), 0)
    log('saved avatar loads in My Skills, card, sidebar and local detail, survives restart and stays isolated from Store and former account')

    await page.goto(`${url}?imported=1`)
    await trigger.click()
    await button('Upload Image').click()
    await page.getByRole('button', { name: 'Use image', exact: true }).click()
    await button('Save').click()
    await dialog.waitFor({ state: 'hidden' })
    const draft = (await enqueues())[0]
    assert.deepEqual(draft.intent, { type: 'setAvatar', target: { type: 'local', skillId: 'fixture-skill',
      avatarLocalId: '00000000-0000-4000-8000-000000000864' }, expectedRevision: null })
    const localPreview = () => page.waitForFunction(() => document.querySelector('.sh-avatar-button img')?.getAttribute('src')?.startsWith('data:image/'))
    await localPreview()
    await page.evaluate(() => window.historyQA.bindImport(false))
    await localPreview()
    assert.equal(await trigger.isEnabled(), true)
    assert.equal((await enqueues()).length, 1)
    await page.goto(`${url}?imported=1&draftRestart=1`)
    await localPreview()
    await page.evaluate(() => window.historyQA.switchAccount('another-owner'))
    await page.waitForFunction(() => !document.querySelector('.sh-avatar-button img'))
    await page.evaluate(() => window.historyQA.switchAccount('fixture-owner'))
    await localPreview()
    await page.evaluate(() => window.historyQA.replaceLocalIdentity())
    await page.waitForFunction(() => !document.querySelector('.sh-avatar-button img'))
    await page.goto(`${url}?imported=1&draftRestart=1`)
    await localPreview()
    await page.evaluate(() => window.historyQA.bindImport(true))
    await localPreview()
    assert.equal(await page.evaluate(() => window.historyQA.jobs[0].clientOperationId), draft.clientOperationId)
    assert.equal((await enqueues()).length, 0)
    await page.evaluate(() => window.historyQA.settle())
    await imageLoads('.sh-avatar-button img', 'b')
    await page.evaluate(() => { window.historyQA.refreshOperationJobs(); window.historyQA.refreshOperationJobs() })
    assert.deepEqual(await page.evaluate(() => window.historyQA.noticeIds()), [`operation:${draft.clientOperationId}`])
    await page.evaluate(() => window.historyQA.bindImport(true, 'fixture-author'))
    await trigger.click()
    await choice('Current avatar').waitFor()
    await previewIs('b')
    log('real Inspector saves before inventory, restores the original crop at startup, isolates replaced identity, and resumes after binding under the same operation ID')
    assert.deepEqual(errors, [])
    console.log(`Screenshots ${output}`)
  } finally {
    await browser?.close()
    await server.close()
  }
}
