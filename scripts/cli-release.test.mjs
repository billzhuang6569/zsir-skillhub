import test from 'node:test'
import assert from 'node:assert/strict'
import { generateKeyPairSync, sign, createHash } from 'node:crypto'
import { mkdtempSync, writeFileSync, readFileSync, rmSync, mkdirSync, existsSync, readlinkSync, symlinkSync, renameSync, chmodSync, lstatSync, readdirSync } from 'node:fs'
import { tmpdir, homedir, arch } from 'node:os'
import { resolve, join } from 'node:path'
import { spawn, execFile, execFileSync } from 'node:child_process'
import { promisify } from 'node:util'
import { createServer } from 'node:http'
import { pathToFileURL } from 'node:url'
import { generateManifest, verifyManifest, verifyArtifact, validateManifest } from './cli-release.mjs'

const run = promisify(execFile)
const installer = resolve('scripts/install-cli.sh')
const { privateKey, publicKey } = generateKeyPairSync('ed25519')
const pem = publicKey.export({ type: 'spki', format: 'pem' })
const secret = privateKey.export({ type: 'pkcs8', format: 'pem' })
function elf(machine) {
  const bytes = Buffer.alloc(64)
  Buffer.from('7f454c460201', 'hex').copy(bytes)
  bytes.writeUInt16LE(machine, 18)
  return bytes
}
function writableFixtureTree(path) {
  const stat = lstatSync(path)
  if (stat.isSymbolicLink()) return
  chmodSync(path, stat.isDirectory() ? 0o700 : 0o600)
  if (stat.isDirectory()) for (const entry of readdirSync(path)) writableFixtureTree(join(path, entry))
}
function fixture(directory, version = '1.2.3') {
  const artifacts = {}, notices = {}
  for (const [platform, machine] of [['linux-x86_64', 62], ['linux-aarch64', 183]]) {
    artifacts[platform] = join(directory, `skillhub-${platform}`)
    writeFileSync(artifacts[platform], elf(machine))
    notices[platform] = join(directory, `NOTICES-${platform}.txt`)
    writeFileSync(notices[platform], 'fixture license notices')
  }
  return generateManifest({ version, channel: 'stable', publishedAt: '2026-12-11T00:00:00Z', minGlibc: '2.17', publicKeyVersion: 'test-v1', baseUrl: 'https://skills.example.com/cli', artifacts, notices, privateKey: secret })
}
test('Ed25519 manifest and artifact: valid bytes, tampering, wrong key/version/architecture', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cli-manifest-'))
  try {
    const f = fixture(dir), m = verifyManifest(f.bytes, f.signature, pem, 'test-v1')
    const bytes = readFileSync(join(dir, 'skillhub-linux-x86_64'))
    verifyArtifact(m, 'linux-x86_64', bytes, pem)
    assert.throws(() => verifyManifest(Buffer.concat([f.bytes, Buffer.from(' ')]), f.signature, pem, 'test-v1'), /signature/)
    assert.throws(() => verifyManifest(f.bytes, Buffer.alloc(64).toString('base64'), pem, 'test-v1'), /signature/)
    assert.throws(() => verifyManifest(f.bytes, f.signature, generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'pem' }), 'test-v1'), /signature/)
    assert.throws(() => verifyManifest(f.bytes, f.signature, pem, 'untrusted'), /version/)
    assert.throws(() => verifyArtifact(m, 'linux-aarch64', bytes, pem), /verification/)
    bytes[63]++
    assert.throws(() => verifyArtifact(m, 'linux-x86_64', bytes, pem), /verification/)
    const parsed = JSON.parse(f.bytes)
    parsed.artifacts['linux-x86_64'].url = 'http://skills.example.com/cli/skillhub-linux-x86_64'
    assert.throws(() => validateManifest(parsed), /artifact/)
    parsed.artifacts['linux-x86_64'].url = 'https://skills.example.com/cli/skillhub-linux-x86_64'
    parsed.version = '1.2'
    assert.throws(() => validateManifest(parsed), /manifest/)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('release command generates and verifies detached manifest plus binary signatures', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cli-release-command-'))
  try {
    fixture(dir)
    writeFileSync(join(dir, 'private.pem'), secret, { mode: 0o600 })
    writeFileSync(join(dir, 'public.pem'), pem)
    const command = resolve('scripts/cli-release.mjs'), output = join(dir, 'manifest.json')
    const options = ['generate', '--version', '1.2.3', '--channel', 'stable', '--published-at', '2026-12-11T00:00:00Z', '--min-glibc', '2.17', '--public-key-version', 'test-v1', '--base-url', 'https://skills.example.com/cli', '--private-key', join(dir, 'private.pem'), '--output', output]
    for (const p of ['linux-x86_64', 'linux-aarch64']) options.push(`--${p}`, join(dir, `skillhub-${p}`), `--${p}-notices`, join(dir, `NOTICES-${p}.txt`))
    execFileSync(process.execPath, [command, ...options])
    const verify = ['verify', '--manifest', output, '--signature', output + '.sig', '--public-key', join(dir, 'public.pem'), '--public-key-version', 'test-v1', '--platform', 'linux-x86_64', '--artifact', join(dir, 'skillhub-linux-x86_64')]
    assert.match(execFileSync(process.execPath, [command, ...verify], { encoding: 'utf8' }), /CLI_RELEASE_VERIFIED version=1.2.3/)
    writeFileSync(join(dir, 'skillhub-linux-x86_64'), Buffer.alloc(64))
    assert.throws(() => execFileSync(process.execPath, [command, ...verify], { stdio: 'pipe' }), /Command failed/)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('GNU Linux normal-user installer signed HTTP lifecycle and failure isolation', { skip: process.platform !== 'linux', timeout: 120000 }, async t => {
  // Under HOME so all parent directories meet the real ownership policy.
  const dir = mkdtempSync(join(homedir(), '.cli-installer-test-'))
  const home = join(dir, 'home'), root = join(home, '.local/share/skillhub-cli'), bin = join(home, '.local/bin')
  mkdirSync(home, { recursive: true })
  mkdirSync(join(home, '.skillhub/library'), { recursive: true })
  mkdirSync(join(home, '.skillhub/keys'), { recursive: true })
  writeFileSync(join(home, '.skillhub/library/user-skill.md'), 'user asset')
  writeFileSync(join(home, '.skillhub/keys/private.key'), 'user private key')
  writeFileSync(join(home, '.skillhub/config.json'), '{"space":"user workspace"}')
  const trusted = join(dir, 'trusted.pem')
  writeFileSync(trusted, pem)
  const bodies = new Map()
  let slowRequest
  const slow = new Promise(resolve => { slowRequest = resolve })
  const server = createServer((req, res) => {
    if (req.url === '/offline') { res.destroy(); return }
    if (req.url === '/slow') { res.writeHead(200, { 'Content-Length': '10000000' }); res.write('x'); slowRequest(); return }
    if (req.url === '/truncated') { res.writeHead(200, { 'Content-Length': '10000000' }); res.end('short'); return }
    const bytes = bodies.get(req.url)
    if (!bytes) { res.writeHead(404); res.end(); return }
    res.end(bytes)
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${server.address().port}`
  const target = `linux-${arch() === 'arm64' ? 'aarch64' : 'x86_64'}`
  const common = ['--install-dir', root, '--bin-dir', bin]
  const installArgs = [...common, '--public-key', trusted, '--public-key-version', 'test-v1', '--allow-local-source']
  const env = { ...process.env, HOME: home, DISPLAY: ':99', WAYLAND_DISPLAY: 'wayland-test', DBUS_SESSION_BUS_ADDRESS: 'fixture' }
  // urllib otherwise inherits CI proxy settings even for this fixture.
  env.NO_PROXY = env.no_proxy = '127.0.0.1,localhost'
  async function invoke(extra, success = true) {
    try {
      const result = await run('sh', [installer, ...installArgs, ...extra], { env })
      assert.ok(success, `unexpected installer success: ${result.stdout}`)
      return result.stdout
    } catch (error) {
      if (success || error.code === 'ERR_ASSERTION') throw error
      return error.stderr
    }
  }
  async function publish(v, label = v, mutate = () => {}) {
    const source = join(dir, `fixture-${v}.c`), binary = join(dir, `fixture-${v}`)
    writeFileSync(source, `#include <stdio.h>\n#include <stdlib.h>\nint main(void) { if(getenv("DISPLAY") || getenv("WAYLAND_DISPLAY") || getenv("DBUS_SESSION_BUS_ADDRESS")) return 4; puts("skillhub ${v}"); return 0; }\n`)
    await run('cc', [source, '-o', binary])
    const artifacts = {}
    for (const [p, machine] of [['linux-x86_64', 62], ['linux-aarch64', 183]]) {
      artifacts[p] = join(dir, `skillhub-${label}-${p}`)
      writeFileSync(artifacts[p], p === target ? readFileSync(binary) : elf(machine))
    }
    const generated = fixture(dir) // protocol shape is shared with the generator tests
    const m = JSON.parse(generated.bytes)
    m.version = v
    for (const [p, path] of Object.entries(artifacts)) {
      const bytes = readFileSync(path), filename = path.split('/').at(-1)
      const notices = m.artifacts[p].notices
      notices.url = `${base}/NOTICES-${p}.txt`
      bodies.set(`/NOTICES-${p}.txt`, readFileSync(join(dir, `NOTICES-${p}.txt`)))
      m.artifacts[p] = { url: `${base}/${filename}`, filename, size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex'), signature: sign(null, bytes, privateKey).toString('base64'), notices }
      bodies.set(`/${filename}`, bytes)
    }
    mutate(m)
    const bytes = Buffer.from(JSON.stringify(m))
    bodies.set(`/${label}.json`, bytes)
    bodies.set(`/${label}.json.sig`, Buffer.from(sign(null, bytes, privateKey).toString('base64')))
    return `${base}/${label}.json`
  }
  const state = () => JSON.parse(readFileSync(join(root, 'state.json')))
  const current = () => readlinkSync(join(root, 'current'))
  const assertData = () => {
    assert.equal(readFileSync(join(home, '.skillhub/library/user-skill.md'), 'utf8'), 'user asset')
    assert.equal(readFileSync(join(home, '.skillhub/keys/private.key'), 'utf8'), 'user private key')
    assert.equal(readFileSync(join(home, '.skillhub/config.json'), 'utf8'), '{"space":"user workspace"}')
  }
  try {
    const old = await publish('1.0.0'), next = await publish('2.0.0')
    await t.test('install then upgrade keeps previous binary and user data', async () => {
      await invoke(['--manifest', old])
      assert.equal(state().highWater, '1.0.0')
      await invoke(['--manifest', next])
      assert.equal(state().highWater, '2.0.0')
      assert.match(readlinkSync(join(root, 'previous')), /1\.0\.0/)
      assertData()
    })
    const before = current()
    await t.test('reject damaged manifest bytes and signature before downloading', async () => {
      bodies.set('/tampered.json', Buffer.concat([bodies.get('/2.0.0.json'), Buffer.from(' ')]))
      bodies.set('/tampered.json.sig', bodies.get('/2.0.0.json.sig'))
      assert.match(await invoke(['--manifest', `${base}/tampered.json`], false), /signature rejected/)
      bodies.set('/tampered.json', bodies.get('/2.0.0.json'))
      bodies.set('/tampered.json.sig', Buffer.from(Buffer.alloc(64).toString('base64')))
      assert.match(await invoke(['--manifest', `${base}/tampered.json`], false), /signature rejected/)
      assert.equal(current(), before)
    })
    await t.test('reject wrong trust anchor, channel, key version and glibc', async () => {
      const untrusted = join(dir, 'untrusted.pem')
      writeFileSync(untrusted, generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'pem' }))
      assert.match(await invoke(['--manifest', next, '--public-key', untrusted], false), /signature rejected/)
      assert.match(await invoke(['--manifest', next, '--channel', 'preview'], false), /channel/)
      assert.match(await invoke(['--manifest', next, '--public-key-version', 'unknown'], false), /key version/)
      const high = await publish('3.0.0', 'glibc', m => { m.minGlibc = '999.0' })
      assert.match(await invoke(['--manifest', high], false), /glibc/)
      const missingTimestamp = await publish('3.0.0', 'missing-timestamp', m => { delete m.publishedAt })
      assert.match(await invoke(['--manifest', missingTimestamp], false), /publication timestamp/)
      const booleanSchema = await publish('3.0.0', 'boolean-schema', m => { m.schemaVersion = true })
      assert.match(await invoke(['--manifest', booleanSchema], false), /schema/)
      assert.equal(current(), before)
    })
    await t.test('reject modified artifact bytes, size, signature and wrong ELF architecture', async () => {
      for (const mode of ['bytes', 'size', 'signature', 'architecture']) {
        const url = await publish('3.0.0', mode, m => {
          const a = m.artifacts[target]
          if (mode === 'size') a.size++
          if (mode === 'signature') a.signature = Buffer.alloc(64).toString('base64')
          if (mode === 'architecture') {
            const bytes = elf(target === 'linux-x86_64' ? 183 : 62)
            bodies.set('/' + a.filename, bytes)
            a.size = bytes.length; a.sha256 = createHash('sha256').update(bytes).digest('hex'); a.signature = sign(null, bytes, privateKey).toString('base64')
          }
          if (mode === 'bytes') bodies.set('/' + a.filename, Buffer.alloc(a.size))
        })
        const error = await invoke(['--manifest', url], false)
        assert.match(error, /size|SHA-256|signature rejected|architecture mismatch/, mode)
        assert.equal(current(), before)
      }
    })
    await t.test('reject unauthorized downgrade; explicit downgrade retains high water', async () => {
      assert.match(await invoke(['--manifest', old], false), /Downgrade rejected/)
      await invoke(['--manifest', old, '--allow-downgrade'])
      assert.equal(state().highWater, '2.0.0')
      await invoke(['--manifest', next])
    })
    await t.test('offline and interrupted downloads leave original command available', async () => {
      assert.match(await invoke(['--manifest', `${base}/offline`], false), /installer/)
      const broken = await publish('3.0.0', 'truncated-download', m => { m.artifacts[target].url = `${base}/truncated`; m.artifacts[target].filename = 'truncated' })
      // Use a valid architecture-bearing URL for the truncated transfer.
      const parsed = JSON.parse(bodies.get('/truncated-download.json'))
      const filename = `truncated-${target}`
      parsed.artifacts[target].url = `${base}/${filename}`; parsed.artifacts[target].filename = filename
      bodies.set('/' + filename, Buffer.from('short'))
      const bytes = Buffer.from(JSON.stringify(parsed))
      bodies.set('/truncated-download.json', bytes); bodies.set('/truncated-download.json.sig', Buffer.from(sign(null, bytes, privateKey).toString('base64')))
      await invoke(['--manifest', broken], false)
      const child = spawn('sh', [installer, ...installArgs, '--manifest', `${base}/slow`], { env, stdio: 'ignore' })
      const exited = new Promise(resolve => child.on('exit', resolve))
      await slow
      child.kill('SIGTERM')
      await exited
      assert.equal(current(), before)
      const commandEnv = { ...env }
      for (const name of ['DISPLAY', 'WAYLAND_DISPLAY', 'DBUS_SESSION_BUS_ADDRESS']) delete commandEnv[name]
      assert.equal((await run(join(bin, 'skillhub'), ['--version'], { env: commandEnv })).stdout.trim(), 'skillhub 2.0.0')
      assertData()
    })
    await t.test('explicit rollback restores previous and retains high water', async () => {
      await invoke(['--rollback'])
      assert.match(current(), /1\.0\.0/)
      assert.equal(state().highWater, '2.0.0')
      assert.match(await invoke(['--manifest', old], false), /Downgrade/)
      await invoke(['--manifest', next])
    })
    await t.test('journal recovery restores an interrupted pointer switch', async () => {
      const oldState = state(), newState = { ...oldState, current: oldState.previous, previous: oldState.current }
      writeFileSync(join(root, 'transaction.json'), JSON.stringify({ old: oldState, new: newState }))
      rmSync(join(root, 'current')); symlinkSync('versions/' + newState.current, join(root, 'current'))
      await invoke(['--manifest', next])
      assert.equal(current(), before)
      assert.ok(!existsSync(join(root, 'transaction.json')))
    })
    await t.test('replaced shim or modified binary blocks uninstall without deleting user files', async () => {
      rmSync(join(bin, 'skillhub')); writeFileSync(join(bin, 'skillhub'), 'user command')
      assert.match(await invoke(['--uninstall'], false), /replaced shim/)
      assert.equal(readFileSync(join(bin, 'skillhub'), 'utf8'), 'user command')
      rmSync(join(bin, 'skillhub')); symlinkSync(join(root, 'current/skillhub'), join(bin, 'skillhub'))
      const path = join(root, 'versions', state().previous, 'skillhub'), saved = readFileSync(path)
      writeFileSync(path, 'user modified')
      assert.match(await invoke(['--uninstall'], false), /modified/)
      writeFileSync(path, saved)
      assertData()
    })
    await t.test('unsafe data paths, symlinked versions and unowned files are preserved', async () => {
      assert.match(await invoke(['--uninstall', '--bin-dir', join(home, '.skillhub/bin')], false), /paths must be separate/)
      const versions = join(root, 'versions'), savedVersions = join(dir, 'saved-versions')
      renameSync(versions, savedVersions); symlinkSync(savedVersions, versions)
      assert.match(await invoke(['--uninstall'], false), /Replaced versions directory/)
      assert.ok(existsSync(join(savedVersions, state().current, 'skillhub')))
      rmSync(versions); renameSync(savedVersions, versions)
      const extra = join(root, 'versions', state().current, 'user.txt')
      writeFileSync(extra, 'keep me')
      assert.match(await invoke(['--uninstall'], false), /Unowned content/)
      assert.equal(readFileSync(extra, 'utf8'), 'keep me')
      rmSync(extra)
      const orphan = join(root, 'user.txt')
      writeFileSync(orphan, 'keep me too')
      assert.match(await invoke(['--uninstall'], false), /Unowned install content/)
      rmSync(orphan)
      const pending = join(root, 'state.new')
      writeFileSync(pending, 'user pending metadata')
      assert.match(await invoke(['--manifest', next], false), /Unowned install content/)
      assert.equal(readFileSync(pending, 'utf8'), 'user pending metadata')
      rmSync(pending)
      const unownedStage = join(root, '.skillhub-download-unowned')
      mkdirSync(unownedStage, { mode: 0o700 }); writeFileSync(join(unownedStage, 'user.txt'), 'keep staged user content')
      assert.match(await invoke(['--uninstall'], false), /Unowned installer staging/)
      assert.equal(readFileSync(join(unownedStage, 'user.txt'), 'utf8'), 'keep staged user content')
      rmSync(unownedStage, { recursive: true })
      const parent = join(home, 'readonly-parent'), customRoot = join(parent, 'cli'), customBin = join(home, 'custom-bin')
      mkdirSync(customRoot, { recursive: true, mode: 0o700 }); chmodSync(parent, 0o555)
      try {
        await invoke(['--manifest', next, '--install-dir', customRoot, '--bin-dir', customBin])
        assert.ok(existsSync(join(customBin, 'skillhub')))
        await invoke(['--uninstall', '--install-dir', customRoot, '--bin-dir', customBin])
        assert.ok(!existsSync(join(customBin, 'skillhub')))
      } finally { chmodSync(parent, 0o700) }
      assertData()
    })
    await t.test('safe uninstall preserves assets keys and configuration; purge requires two explicit flags', async () => {
      assert.match(await invoke(['--uninstall', '--purge-data'], false), /confirm-purge-data/)
      await invoke(['--uninstall'])
      assert.ok(!existsSync(join(bin, 'skillhub')))
      assert.ok(!existsSync(join(root, 'state.json')))
      assert.ok(!existsSync(join(root, 'versions')))
      assertData()
      await invoke(['--manifest', next])
      await invoke(['--uninstall', '--purge-data', '--confirm-purge-data'])
      assert.ok(!existsSync(join(home, '.skillhub')))
    })
  } finally {
    server.closeAllConnections()
    await new Promise(resolve => server.close(resolve))
    rmSync(dir, { recursive: true, force: true })
  }
})

test('real standalone candidate upgrades a seeded old release and preserves user data', {
  skip: process.platform !== 'linux' || !process.env.SKILLHUB_TEST_CLI,
  timeout: 120000,
}, async () => {
  const dir = mkdtempSync(join(homedir(), '.cli-real-test-'))
  try {
    const home = join(dir, 'home'), root = join(home, '.local/share/skillhub-cli'), bin = join(home, '.local/bin')
    mkdirSync(join(home, '.skillhub/keys'), { recursive: true })
    chmodSync(join(home, '.skillhub'), 0o700)
    const asset = join(home, '.skillhub/user-skill.md'), key = join(home, '.skillhub/keys/user.key')
    writeFileSync(asset, 'preserved asset'); writeFileSync(key, 'preserved key')
    const trusted = join(dir, 'trusted.pem'); writeFileSync(trusted, pem)
    const env = { ...process.env, HOME: home }
    for (const name of ['DISPLAY', 'WAYLAND_DISPLAY', 'DBUS_SESSION_BUS_ADDRESS', 'DBUS_SYSTEM_BUS_ADDRESS']) delete env[name]
    const result = await run(process.env.SKILLHUB_TEST_CLI, ['--version'], { env })
    const version = result.stdout.trim().match(/^skillhub (\d+\.\d+\.\d+)$/)?.[1]
    assert.ok(version, 'actual CLI must report its release version')
    const source = join(dir, 'old.c'), old = join(dir, 'old')
    writeFileSync(source, '#include <stdio.h>\nint main(void){puts("skillhub 0.0.1");return 0;}\n')
    await run('cc', [source, '-o', old])
    const target = `linux-${arch() === 'arm64' ? 'aarch64' : 'x86_64'}`
    const common = [installer, '--install-dir', root, '--bin-dir', bin]
    async function installVersion(v, binary, upgrade = false) {
      const artifacts = {}, notices = {}
      for (const [p, machine] of [['linux-x86_64', 62], ['linux-aarch64', 183]]) {
        artifacts[p] = join(dir, `skillhub-${v}-${p}`)
        writeFileSync(artifacts[p], p === target ? readFileSync(binary) : elf(machine))
        notices[p] = join(dir, `NOTICES-${p}.txt`)
        writeFileSync(notices[p], process.env.SKILLHUB_TEST_NOTICES ? readFileSync(process.env.SKILLHUB_TEST_NOTICES) : 'fixture license notices')
      }
      const generated = generateManifest({ version: v, channel: 'stable', publishedAt: '2026-12-11T00:00:00Z', minGlibc: '2.17', publicKeyVersion: 'test-v1', baseUrl: 'https://skills.example.com/cli', artifacts, notices, privateKey: secret })
      const manifest = JSON.parse(generated.bytes)
      for (const p of Object.keys(artifacts)) {
        manifest.artifacts[p].url = pathToFileURL(artifacts[p]).href
        manifest.artifacts[p].notices.url = pathToFileURL(notices[p]).href
      }
      const bytes = Buffer.from(JSON.stringify(manifest)), path = join(dir, `${v}.json`)
      writeFileSync(path, bytes); writeFileSync(path + '.sig', sign(null, bytes, privateKey).toString('base64'))
      const installed = await run('sh', [...common, ...(upgrade ? ['--upgrade'] : []), '--manifest', pathToFileURL(path).href, '--public-key', trusted, '--public-key-version', 'test-v1', '--allow-local-source'], { env })
      assert.match(installed.stdout, /CLI ready/)
    }
    for (const [v, binary] of [['0.0.1', old], [version, process.env.SKILLHUB_TEST_CLI]]) await installVersion(v, binary)
    const status = JSON.parse((await run(join(bin, 'skillhub'), ['status', '--json'], { env })).stdout)
    assert.equal(status.data.distribution, 'standalone')
    assert.equal(status.data.cliVersion, version)
    const shimTarget = readlinkSync(join(bin, 'skillhub'))
    for (const action of ['install', 'repair', 'repair']) {
      const manager = JSON.parse((await run(join(bin, 'skillhub'), ['manager', action, '--apply', '--json'], { env })).stdout)
      assert.equal(manager.ok, true)
      assert.equal(manager.data.manager.valid, true)
      assert.equal(readlinkSync(join(bin, 'skillhub')), shimTarget, 'Manager must preserve the installer atomic chain')
      assert.ok(existsSync(join(home, '.skillhub/runtime/bin/yitan-skillhub-runtime')))
    }
    const upgraded = await run('sh', [...common, '--upgrade', '--manifest', pathToFileURL(join(dir, `${version}.json`)).href, '--public-key', trusted, '--public-key-version', 'test-v1', '--allow-local-source'], { env })
    assert.match(upgraded.stdout, /CLI ready/)
    assert.equal(readlinkSync(join(bin, 'skillhub')), shimTarget)
    await run('sh', [...common, '--rollback'], { env })
    assert.equal((await run(join(bin, 'skillhub'), ['--version'], { env })).stdout.trim(), 'skillhub 0.0.1')
    await installVersion(version, process.env.SKILLHUB_TEST_CLI, true)
    const parts = version.split('.').map(Number), futureVersion = `${parts[0]}.${parts[1]}.${parts[2] + 1}`
    const future = join(dir, 'future'), futureSource = join(dir, 'future.c')
    // Synthetic future release tests a real forward atomic switch after Manager
    // installation; it is not a second published/functional CLI candidate.
    writeFileSync(futureSource, `#include <stdio.h>\nint main(void){puts("skillhub ${futureVersion}");return 0;}\n`)
    await run('cc', [futureSource, '-o', future])
    await installVersion(futureVersion, future, true)
    assert.equal((await run(join(bin, 'skillhub'), ['--version'], { env })).stdout.trim(), `skillhub ${futureVersion}`)
    assert.equal(readlinkSync(join(bin, 'skillhub')), shimTarget)
    assert.ok(existsSync(join(home, '.skillhub/system-skills/yitan-skillhub-manager/SKILL.md')))
    await run('sh', [...common, '--uninstall'], { env })
    assert.ok(!existsSync(join(bin, 'skillhub')))
    assert.equal(readFileSync(asset, 'utf8'), 'preserved asset')
    assert.equal(readFileSync(key, 'utf8'), 'preserved key')
  } finally {
    writableFixtureTree(dir)
    rmSync(dir, { recursive: true, force: true })
  }
})
