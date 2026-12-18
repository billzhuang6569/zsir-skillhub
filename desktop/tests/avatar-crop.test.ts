import { fixtureSpace } from './helpers/space.ts'
import type { SpaceHandle } from '../src/lib/tauri.ts'
import { serverFixture } from './helpers/server-ipc.ts'
/**
 * Custom Skill avatars (#214): the pure crop geometry, who may change an avatar,
 * and the upload / restore flows against a mocked native bridge and HTTP — the
 * request reuses the avatar registration, and late responses are dropped.
 */
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { readFileSync } from './helpers/english-ui-source.ts'
import { registerHooks } from 'node:module'
import { dirname, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { Children, isValidElement, type ReactElement, type ReactNode } from 'react'
import * as jsxRuntime from 'react/jsx-runtime'
import ts from 'typescript'
import {
  CROP_OUTPUT, CROP_VIEWPORT, MAX_ZOOM, clampOffset, coverTransform, cropRect, cropToCanvas, encodeAvatar, panTransform,
  sourceTooSmall, zoomTransform, type CropCanvas,
} from '../src/lib/avatar-crop.ts'
import type { LocalSkill } from '../src/store/index.ts'

const hooks = registerHooks({ resolve(specifier, context, nextResolve) {
  if (context.parentURL?.includes('/desktop/src/') && specifier.startsWith('.') && specifier.endsWith('.js')) {
    const candidate = new URL(specifier.replace(/\.js$/, '.ts'), context.parentURL)
    if (existsSync(fileURLToPath(candidate))) return nextResolve(candidate.href, context)
  }
  return nextResolve(specifier, context)
} })
const avatars = await import('../src/lib/skill-avatars.ts')
const { useStore } = await import('../src/store/index.ts')

const { ApiError } = await import('../src/lib/api.ts')
hooks.deregister()

const desktopRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const source = (path: string): string => readFileSync(resolve(desktopRoot, path), 'utf8')
const near = (actual: number, expected: number): void => assert.ok(Math.abs(actual - expected) < 1e-9, `${actual} ≈ ${expected}`)

test('cover: the short side fills the viewfinder and the image is centred, for landscape, portrait, square and extreme ratios', () => {
  const landscape = coverTransform(1200, 800)
  near(landscape.scale, CROP_VIEWPORT / 800)
  near(landscape.y, 0)
  near(landscape.x, (CROP_VIEWPORT - 1200 * landscape.scale) / 2)
  const portrait = coverTransform(600, 1800)
  near(portrait.scale, CROP_VIEWPORT / 600)
  near(portrait.x, 0)
  assert.ok(portrait.y < 0)
  assert.deepEqual(coverTransform(512, 512), { scale: CROP_VIEWPORT / 512, x: 0, y: 0 })
  const panorama = coverTransform(8000, 256)
  near(panorama.scale, CROP_VIEWPORT / 256)
  assert.deepEqual(cropRect(panorama, 8000, 256), { sx: (8000 - 256) / 2, sy: 0, size: 256 })
})

test('panning and zooming never uncover the background, and zoom stays within 1×–3×', () => {
  const start = coverTransform(1200, 800)
  const farLeft = panTransform(start, 1200, 800, 10_000, 10_000)
  assert.deepEqual({ x: farLeft.x, y: farLeft.y }, { x: 0, y: 0 })
  const farRight = panTransform(start, 1200, 800, -10_000, -10_000)
  near(farRight.x, CROP_VIEWPORT - 1200 * start.scale)
  near(farRight.y, 0) // the short side already fits exactly
  assert.deepEqual(clampOffset({ scale: start.scale, x: 5, y: -999 }, 1200, 800), { scale: start.scale, x: 0, y: 0 })
  const nudged = panTransform(start, 1200, 800, 1, 0)
  near(nudged.x - start.x, 1) // arrow keys move one pixel
  const zoomed = zoomTransform(start, 1200, 800, 10)
  near(zoomed.scale, start.scale * MAX_ZOOM)
  const back = zoomTransform(zoomed, 1200, 800, 0.2)
  near(back.scale, start.scale)
  assert.ok(back.x <= 0 && back.x >= CROP_VIEWPORT - 1200 * back.scale)
  // Zooming keeps the source pixel under the anchor in place.
  const anchor = { x: 100, y: 120 }
  const sourceX = (anchor.x - start.x) / start.scale
  const twice = zoomTransform(start, 1200, 800, 2, anchor)
  near((anchor.x - twice.x) / twice.scale, sourceX)
  const rect = cropRect(twice, 1200, 800)
  near(rect.size, CROP_VIEWPORT / twice.scale)
  assert.ok(rect.sx >= 0 && rect.sy >= 0 && rect.sx + rect.size <= 1200 && rect.sy + rect.size <= 800)
})

test('the crop is drawn edge to edge into a 512×512 canvas with high-quality smoothing', () => {
  const calls: number[][] = []
  const context = { imageSmoothingEnabled: false, imageSmoothingQuality: 'low' as 'low' | 'medium' | 'high',
    drawImage: (_image: never, ...args: number[]): void => { calls.push(args) } }
  const canvas: CropCanvas = { width: 0, height: 0, getContext: () => context }
  const transform = zoomTransform(coverTransform(1600, 900), 1600, 900, 1.5)
  const result = cropToCanvas({ image: true }, 1600, 900, transform, () => canvas)
  assert.equal(result.width, CROP_OUTPUT)
  assert.equal(result.height, CROP_OUTPUT)
  assert.equal(context.imageSmoothingQuality, 'high')
  const [sx, sy, sw, sh, dx, dy, dw, dh] = calls[0]!
  assert.deepEqual([dx, dy, dw, dh], [0, 0, CROP_OUTPUT, CROP_OUTPUT])
  assert.equal(sw, sh)
  assert.ok(sx! >= 0 && sy! >= 0 && sx! + sw! <= 1600 && sy! + sh! <= 900)
  assert.throws(() => cropToCanvas({}, 10, 10, coverTransform(10, 10), () => ({ width: 0, height: 0, getContext: () => null })))
})

test('WebP 0.9 output, JPEG 0.9 where the engine cannot write WebP; originals under 256px are refused', async () => {
  const requested: Array<[string, number]> = []
  const webp = await encodeAvatar({ toBlob: (done, type, quality) => { requested.push([type, quality]); done(new Blob(['x'], { type })) } })
  assert.equal(webp.mimeType, 'image/webp')
  assert.deepEqual(requested, [['image/webp', 0.9]])
  // Engines without WebP encoding hand back PNG (or nothing) for the WebP request.
  const fallback = await encodeAvatar({ toBlob: (done, type) => done(new Blob(['x'], { type: type === 'image/webp' ? 'image/png' : type })) })
  assert.equal(fallback.mimeType, 'image/jpeg')
  assert.equal(sourceTooSmall(255, 4000), true)
  assert.equal(sourceTooSmall(256, 256), false)
  const dialog = source('src/components/AvatarCropDialog.tsx')
  assert.match(dialog, /createImageBitmap\(blob, \{ imageOrientation: 'from-image' \}\)/)
  assert.match(dialog, /Image is too small\. Minimum size is 256×256/)
  assert.match(dialog, /'Use image'/)
})

const ownLocal = {
  id: 'managed', name: 'sample', displayName: 'Sample', description: 'Sample skill', localPath: '/fixture/sample',
  version: '0.1.0', latestVersion: '0.1.0', labels: [], sources: [], agents: {}, installed: false, isOwn: true,
  installCount: 0, acquisitionSource: 'local', compatibleAgents: [], sharedTo: {}, envDeps: [], versions: [],
  avatarLocalId: 'device-id', avatarStatus: 'pending', avatarAccountUserId: 'owner', fitScenarios: ['weekly report'],
  libraryAccountId: 'owner', libraryEntryId: 'entry-id',
} as unknown as LocalSkill

test('only the owner of a Skill that may generate an avatar can change it: never system, team, store Skills or guests', () => {
  assert.equal(avatars.canChangeSkillAvatar(ownLocal, 'owner'), true)
  assert.equal(avatars.canChangeSkillAvatar(ownLocal, null), false)
  assert.equal(avatars.canChangeSkillAvatar({ ...ownLocal, isSystem: true }, 'owner'), false)
  assert.equal(avatars.canChangeSkillAvatar({ ...ownLocal, teamSharedFrom: 'team-1' }, 'owner'), false)
  assert.equal(avatars.canChangeSkillAvatar({ ...ownLocal, id: 'market:listing' }, 'owner'), false)
  assert.equal(avatars.canChangeSkillAvatar({ ...ownLocal, acquisitionSource: 'marketplace' } as LocalSkill, 'owner'), false)
  const cloud = { ...ownLocal, serverId: 'cloud-id', serverOwnerId: 'owner', serverAccessValidatedForUserId: 'owner' }
  assert.equal(avatars.canChangeSkillAvatar(cloud, 'owner'), true)
  assert.equal(avatars.canChangeSkillAvatar({ ...cloud, serverOwnerId: 'someone-else' }, 'owner'), false)
  const sheet = source('src/components/SkillDetailSheet.tsx')
  assert.match(sheet, /if \(!currentUser \|\| \(!queued && !legacy\)\) return statusOnly \? null : icon/)
  assert.match(sheet, /aria-label="Change avatar"/)
  assert.match(sheet, /<Icon name="camera" size=\{10\} \/>/)
  assert.match(sheet, /function SkillAvatarControl\(/)
})

test('responses are applied only for the same account, space and open sheet', () => {
  const request = { userId: 'owner', space: fixtureSpace('t1'), skillId: 'managed', sheetOpen: () => true }
  const state = { currentUserId: 'owner', space: fixtureSpace('t1'), skill: { id: 'managed', avatarAccountUserId: 'owner' } }
  assert.equal(avatars.customAvatarResponseIsCurrent(request, state), true)
  assert.equal(avatars.customAvatarResponseIsCurrent(request, { ...state, currentUserId: 'other' }), false)
  assert.equal(avatars.customAvatarResponseIsCurrent(request, { ...state, space: fixtureSpace('t2') }), false)
  assert.equal(avatars.customAvatarResponseIsCurrent({ ...request, sheetOpen: () => false }, state), false)
  assert.equal(avatars.customAvatarResponseIsCurrent(request, { ...state, skill: undefined }), false)
  assert.equal(avatars.customAvatarResponseIsCurrent(request, { ...state, skill: { id: 'managed', avatarAccountUserId: 'other' } }), false)
})

test('the inspector mounts the owner avatar control in its header and connects the upload and restore dialogs', async () => {
  const sheet = source('src/components/SkillDetailSheet.tsx')
  const header = sheet.slice(sheet.indexOf('<div className="insp-head"'), sheet.indexOf('<h2 title={heroTitle}'))
  assert.match(header, /isStoreDrawer\s*\? <SkillAvatarIcon[^>]*size=\{32\}/)
  assert.match(header, /: <SkillAvatarControl[^>]*skill=\{skill\}/)
  assert.match(sheet, /<SkillAvatarControl[^>]*skill=\{skill\} statusOnly/)
  const component = sheet.slice(sheet.indexOf('function SkillAvatarControl('), sheet.indexOf('export { ProfileTab }'))
  const compiled = ts.transpileModule(component, { compilerOptions: { jsx: ts.JsxEmit.ReactJSX, module: ts.ModuleKind.CommonJS } }).outputText
  const space = fixtureSpace('avatar-inspector')
  const skill = { ...ownLocal, serverId: 'cloud-id', serverOwnerId: 'owner', serverAccessValidatedForUserId: 'owner',
    avatarSource: 'custom' as const, avatarStatus: 'ready' as const }
  const account = { currentUser: { id: 'owner' }, authSpace: space }
  const state: unknown[] = []
  const calls: string[] = []
  let index = 0
  let mounted = false
  let avatarUpload = true
  let avatarSelection = false
  const picked = { mimeType: 'image/png', dataBase64: 'image' }
  const bindings = {
    require: () => jsxRuntime,
    exports: {},
    useI18n: () => undefined,
    useSpaceCapabilities: () => ({ avatarUpload, avatarSelection }),
    useStore: Object.assign((selector: (value: typeof account) => unknown) => selector(account), { getState: () => account }),
    readAuthSpace: () => space,
    useMotionPresence: () => true,
    useInspectorDismiss: () => true,
    useState: (initial: unknown) => {
      const position = index++
      if (!(position in state)) state[position] = initial
      return [state[position], (next: unknown) => { state[position] = next }]
    },
    useRef: (initial: unknown) => {
      const position = index++
      if (!(position in state)) state[position] = { current: initial }
      return state[position]
    },
    useLayoutEffect: (effect: () => void) => { if (!mounted) { mounted = true; effect() } },
    useEffect: () => undefined,
    SkillAvatarIcon: 'skill-avatar', Icon: 'svg', MotionPresence: 'presence',
    FocusTrapDialog: 'avatar-dialog', AvatarCropDialog: 'crop-dialog', ConfirmModal: 'confirm-dialog',
    canChangeSkillAvatar: avatars.canChangeSkillAvatar,
    avatarSelectionTarget: () => avatarSelection ? { type: 'author', skillId: 'cloud-id' } : null,
    useSkillAvatarDisplay: () => ({}),
    usePendingAvatarJob: () => undefined,
    useOperationJobsReady: () => true,
    useSessionEpoch: () => 0,
    isTeamDetailSkill: () => false,
    avatarPreviewUrl: () => 'data:image/png;base64,fixture',
    saveAvatarSelection: async (_skill: LocalSkill, image?: unknown) => { calls.push(image ? 'queued-upload' : 'queued-restore') },
    pickAvatarSource: async () => { calls.push('pick'); return picked },
    uploadCustomSkillAvatar: async () => { calls.push('upload'); return { status: 'applied' } },
    restoreGeneratedSkillAvatar: async () => { calls.push('restore'); return { status: 'applied' } },
    toast: (message: string) => calls.push(message),
  }
  const renderAvatar = new Function(...Object.keys(bindings), `${compiled}\nreturn SkillAvatarControl`)(...Object.values(bindings)) as
    (props: { skill: LocalSkill; statusOnly?: boolean }) => ReactNode
  const render = (statusOnly = false): ReactNode => { index = 0; return renderAvatar({ skill, statusOnly }) }
  type Element = ReactElement<{ children?: ReactNode; [name: string]: unknown }>
  const find = (tree: ReactNode, type: string, match: (props: Element['props']) => boolean = () => true): Element | undefined => {
    for (const node of Children.toArray(tree)) {
      if (!isValidElement<Element['props']>(node)) continue
      if (node.type === type && match(node.props)) return node
      const nested = find(node.props.children, type, match)
      if (nested) return nested
    }
  }
  const invoke = async (node: Element | undefined, handler: string, data?: unknown): Promise<void> => {
    const callback = node?.props[handler]
    assert.ok(typeof callback === 'function', handler)
    callback(data)
    await new Promise((done) => setImmediate(done))
  }

  account.currentUser.id = 'other'
  assert.equal(find(render(), 'button'), undefined)
  assert.equal(find(render(), 'skill-avatar')?.props.size, 32)
  account.currentUser.id = 'owner'
  avatarUpload = false
  assert.equal(find(render(), 'button'), undefined)
  avatarUpload = true
  await invoke(find(render(), 'button', props => props['aria-label'] === 'Change avatar'), 'onClick')
  const dialog = find(render(), 'avatar-dialog')
  assert.ok(dialog)
  await invoke(find(dialog, 'button', props => Children.toArray(props.children).includes('Upload Image')), 'onClick')
  const crop = find(render(), 'crop-dialog')
  assert.equal(crop?.props.source, picked)
  await invoke(crop, 'onConfirm', image)
  assert.deepEqual(calls, ['pick', 'upload', 'Avatar updated'])
  await invoke(find(render(true), 'button', props => props.children === 'Restore default'), 'onClick')
  const confirm = find(render(true), 'confirm-dialog')
  assert.equal(confirm?.props.title, 'Restore default avatar?')
  await invoke(confirm, 'onConfirm')
  assert.deepEqual(calls, ['pick', 'upload', 'Avatar updated', 'restore', 'Restored default avatar'])

  avatarSelection = true
  calls.length = 0
  await invoke(find(render(), 'button', props => props['aria-label'] === 'Change avatar'), 'onClick')
  await invoke(find(render(), 'button', props => Children.toArray(props.children).includes('Upload Image')), 'onClick')
  await invoke(find(render(), 'crop-dialog'), 'onConfirm', image)
  assert.deepEqual(calls, ['pick'])
  assert.equal(find(render(), 'skill-avatar', props => props.size === 84)?.props.previewUrl, 'data:image/png;base64,fixture')
  await invoke(find(render(), 'button', props => props.children === 'Save'), 'onClick')
  assert.deepEqual(calls, ['pick', 'queued-upload'])
  assert.equal(find(render(), 'avatar-dialog'), undefined)
  await invoke(find(render(true), 'button', props => props.children === 'Restore default'), 'onClick')
  assert.equal(find(render(true), 'skill-avatar', props => props.size === 84)?.props.avatarUrl, null)
  await invoke(find(render(true), 'button', props => props.children === 'Save'), 'onClick')
  assert.deepEqual(calls, ['pick', 'queued-upload', 'queued-restore'])
})

type Sent = { url: string; method: string; body: Record<string, unknown> | null }
let spaceSeq = 0
async function withBridge(respond: (sent: Sent) => Promise<Response>, run: (sent: Sent[], cached: unknown[], space: SpaceHandle) => Promise<void>): Promise<void> {
  const originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window')
  const originalFetch = serverFixture.fetch
  const sent: Sent[] = []
  const cached: unknown[] = []
  Object.defineProperty(globalThis, 'window', { configurable: true, value: {
    __TAURI_INTERNALS__: { invoke: async (command: string, args: Record<string, unknown>): Promise<unknown> => {
      if (['current_space', 'server_request', 'cancel_server_request'].includes(command)) return serverFixture.invoke(command, args)
      if (command === 'cache_skill_avatar') { cached.push(args); return undefined }
      if (command === 'ensure_skill_avatar_identity') return 'device-id'
      throw new Error(`Unexpected native command: ${command}`)
    } },
  } })
  serverFixture.fetch = (async (input: unknown, init?: RequestInit): Promise<Response> => {
    const request = { url: String(input), method: init?.method ?? 'GET', body: init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : null }
    sent.push(request)
    return respond(request)
  }) as typeof fetch
  const space = fixtureSpace(`fixture.jwt.custom.${++spaceSeq}`)
  setSpace(space)
  useStore.setState({ currentUser: { id: 'owner', email: 'owner@example.invalid', displayName: 'Owner' } as never, skills: [{ ...ownLocal }] })
  try { await run(sent, cached, space) } finally {
    serverFixture.fetch = originalFetch
    if (originalWindow) Object.defineProperty(globalThis, 'window', originalWindow)
    else delete (globalThis as { window?: unknown }).window
  }
}
const json = (body: unknown, status = 200, headers: Record<string, string> = {}): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } })
const image = { mimeType: 'image/webp' as const, dataBase64: 'UklGRg==' }
const CUSTOM_URL = 'https://picem-media.whatonearth.work/public/app/ast/custom.webp'

test('upload sends exactly the avatar registration plus the image, then updates the store and the account cache', async () => {
  await withBridge(async () => json({ localSkillId: 'entry-id', skillId: null, avatarUrl: CUSTOM_URL, avatarStatus: 'ready', avatarSource: 'custom' }), async (sent, cached, space) => {
    const outcome = await avatars.uploadCustomSkillAvatar(ownLocal, image, 'owner', space, () => true)
    assert.equal(outcome.status, 'applied')
    assert.equal(sent.length, 1)
    assert.match(sent[0]!.url, /\/skill-avatars\/local\/custom$/)
    assert.equal(sent[0]!.method, 'POST')
    const { image: sentImage, ...registration } = sent[0]!.body!
    assert.deepEqual(sentImage, image)
    const expected = avatars.avatarRegistration(ownLocal, { stableId: 'entry-id', aliasLocalIds: ['device-id'] })
    // Same fields and values as the ensure body (JSON drops the absent skillId).
    assert.deepEqual(registration, JSON.parse(JSON.stringify(expected)))
    assert.deepEqual(cached, [{ space, skillId: 'managed', accountUserId: 'owner', avatarUrl: CUSTOM_URL, avatarStatus: 'ready' }])
    assert.deepEqual(useStore.getState().skills[0], { ...ownLocal, avatarUrl: CUSTOM_URL, avatarStatus: 'ready', avatarSource: 'custom', avatarAccountUserId: 'owner' })
  })
  // The ensure call in the avatar pass is built by the same function.
  assert.match(source('src/lib/skill-avatars.ts'), /avatar = await apiEnsureSkillAvatar\(avatarRegistration\(skill, identity\), space, signal\)/)
})

test('a response that arrives after an account switch or after the sheet closed is dropped', async () => {
  let release: (response: Response) => void = () => undefined
  await withBridge(() => new Promise<Response>((done) => { release = done }), async (_sent, cached, space) => {
    const pending = avatars.uploadCustomSkillAvatar(ownLocal, image, 'owner', space, () => true)
    await new Promise((done) => setImmediate(done))
    useStore.setState({ currentUser: { id: 'other', email: 'other@example.invalid', displayName: 'Other' } as never })
    release(json({ avatarUrl: CUSTOM_URL, avatarStatus: 'ready', avatarSource: 'custom' }))
    assert.deepEqual(await pending, { status: 'stale' })
    assert.deepEqual(cached, [])
    assert.equal(useStore.getState().skills[0]?.avatarUrl, undefined)
  })
  let open = true
  await withBridge(() => new Promise<Response>((done) => { release = done }), async (_sent, cached, space) => {
    const pending = avatars.uploadCustomSkillAvatar(ownLocal, image, 'owner', space, () => open)
    await new Promise((done) => setImmediate(done))
    open = false
    release(json({ avatarUrl: CUSTOM_URL, avatarStatus: 'ready', avatarSource: 'custom' }))
    assert.deepEqual(await pending, { status: 'stale' })
    assert.deepEqual(cached, [])
  })
})

test('restore keeps the custom image when the quota is full, and words each failure for the user', async () => {
  const custom = { ...ownLocal, avatarUrl: CUSTOM_URL, avatarStatus: 'ready', avatarSource: 'custom' as const }
  await withBridge(async () => json({ error: '头像生成额度已达上限，请稍后重试', code: 'AVATAR_DAILY_QUOTA' }, 429, { 'retry-after': '3600' }), async (sent, _cached, space) => {
    useStore.setState({ skills: [custom] })
    await assert.rejects(avatars.restoreGeneratedSkillAvatar(custom, 'owner', space, () => true), (error: unknown) => {
      assert.equal(avatars.customAvatarErrorMessage(error, 'restore'), 'Could not restore the default avatar. Your current avatar was kept; try again later')
      return true
    })
    assert.match(sent[0]!.url, /\/skill-avatars\/local\/entry-id\/custom$/)
    assert.equal(sent[0]!.method, 'DELETE')
    assert.deepEqual(useStore.getState().skills[0], custom)
  })
  const rate = new ApiError('http', 'Too many uploads', { status: 429, code: 'AVATAR_CUSTOM_RATE_LIMITED', retryAfterSeconds: 42 })
  assert.equal(avatars.customAvatarErrorMessage(rate, 'upload'), 'Too many uploads. Try again in 42 seconds')
  assert.equal(avatars.customAvatarErrorMessage(new ApiError('http', 'x', { status: 503 }), 'upload'), 'Avatar service is unavailable. Try again later')
  assert.equal(avatars.customAvatarErrorMessage(new ApiError('network', 'fetch failed'), 'upload'), 'Avatar service is unavailable. Try again later')
  assert.equal(avatars.customAvatarErrorMessage(new ApiError('http', 'x', { status: 400, code: 'AVATAR_IMAGE_DIMENSIONS' }), 'upload'), 'Image is too small; minimum size is 256×256')
  const sheet = source('src/components/SkillDetailSheet.tsx')
  assert.match(sheet, /<span>Custom avatar<\/span>/)
  assert.match(sheet, />Restore default<\/button>/)
  assert.doesNotMatch(sheet, /生成额度|头像生成中|头像生成失败/)
})

test('pick_avatar_source is the only new native command and is registered with a typed wrapper', () => {
  assert.match(source('src/lib/tauri.ts'), /invoke<AvatarSource \| null>\('pick_avatar_source'\)/)
  assert.match(source('src-tauri/src/lib.rs'), /avatar_upload::pick_avatar_source,/)
  const rust = source('src-tauri/src/avatar_upload.rs')
  assert.match(rust, /const MAX_AVATAR_SOURCE_BYTES: u64 = 10 \* 1024 \* 1024;/)
  assert.match(rust, /read_avatar_file_limited\(path, MAX_AVATAR_SOURCE_BYTES\)/)
})

function setSpace(space: SpaceHandle): void { useStore.setState({ authSpace: space }); serverFixture.space = space }
