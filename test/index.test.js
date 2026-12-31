const test = require('brittle')
const path = require('path')
const fsp = require('fs/promises')
const Corestore = require('corestore')
const Hyperdrive = require('hyperdrive')
const Hyperswarm = require('hyperswarm')
const { platform, arch, isWindows } = require('which-runtime')
const pearBuild = require('pear-build')
const bareBuild = require('bare-build')
const helper = require('./helper')
const Updater = require('..')

const host = platform + '-' + arch
const windowsHost = 'win32-' + arch
const windowsAppOption = 'win32' + arch.charAt(0).toUpperCase() + arch.slice(1) + 'App'

let testnet
const unhookTestnet = test.hook('create testnet', async () => {
  testnet = await helper.createTestnet()
})

test('checkMinVersion uses the same checkout as the payload', async (t) => {
  const { updater, payload, publish } = await createReplicatedUpdater(t, { checkMinVersion: true })
  const required = []
  updater.on('minver-required', (update) => required.push(update))

  await publish('1.0.1', { '/pear.json': '{"updates":{"minver":"1.0.0"}}' })
  await updater._update()
  t.is(updater.nextVersion, '1.0.1', 'the minimum version is inclusive')

  await publish('1.1.1', { '/pear.json': '{"updates":{"minver":"1.1.0"}}' })
  const incompatible = updater.drive.checkout(updater.drive.version)
  t.teardown(() => incompatible.close())
  const readMinver = updater._readMinver.bind(updater)
  updater._readMinver = async (checkout) => {
    updater._readMinver = readMinver
    await publish('1.1.2') // drive appends after the checkout was pinned
    return readMinver(checkout)
  }

  await updater._update()
  t.alike(required, [{ minver: '1.1.0', version: '1.0.0' }])
  t.is(updater.nextVersion, '1.0.1')
  t.is(await fsp.readFile(path.join(updater.next, payload), 'utf8'), '1.0.1')
  t.absent(await incompatible.has(payload), 'incompatible payload was not downloaded')

  await updater._update()
  t.is(updater.nextVersion, '1.1.2', 'a checkout without pear.json is eligible')

  await publish('1.1.3', { '/pear.json': '{"updates":{"minver":"invalid"}}' })
  await updater._update()
  t.is(updater.nextVersion, '1.1.3', 'an unparseable minver is treated as no minver')
})

test('a failed pear.json read stops the update and closes the checkout', async (t) => {
  const { updater, publish } = await createReplicatedUpdater(t)
  await publish('1.1.1', { '/pear.json': '{"updates":{"minver":"1.1.0"}}' })

  const checkout = updater.drive.checkout(updater.drive.version)
  const get = checkout.get.bind(checkout)
  const failure = new Error('read failed')
  checkout.get = (file) => (file === '/pear.json' ? Promise.reject(failure) : get(file))
  updater.drive.checkout = () => checkout

  const errors = []
  updater.on('error', (err) => errors.push(err))
  await updater._debouncedUpdate()
  t.alike(errors, [failure])
  t.ok(checkout.closed)
  t.absent(updater.updated)
})

test('minimum version checks can be opted out of', async (t) => {
  const { updater, publish } = await createReplicatedUpdater(t, { checkMinVersion: false })
  await publish('1.1.1', { '/pear.json': '{"updates":{"minver":"1.1.0"}}' })
  await updater._update()
  t.is(updater.nextVersion, '1.1.1')
})

test('should prefetch the latest version on first run', async function (t) {
  const appName = `updater-${host}`
  const prefix = `/by-arch/${host}/app/${appName}`
  const staged = await helper.createTmpFixture(t, {
    '/package.json': JSON.stringify({ version: '1.0.0' }),
    [`${prefix}/bundle.txt`]: 'first run payload'
  })

  const stager = await helper.createStager(t, { testnet })
  await stager.stage(staged)
  await stager.seed()

  const dir = await t.tmp()
  const store = new Corestore(path.join(dir, 'pear-runtime/corestore'))
  t.teardown(() => store.close())

  const updater = new Updater({
    bundled: true,
    dir,
    name: appName,
    store,
    upgrade: stager.link,
    version: '1.0.0',
    delay: 0
  })
  await updater.ready()
  t.teardown(() => updater.close())

  await helper.createReplicator(t, { bootstrap: stager.bootstrap, updater })

  await helper.waitFor(async () => {
    if (updater.drive.core.length < stager.drive.version) return false
    return await updater.drive.has(prefix)
  })
})

test('should prefetch the latest version after partial metadata sync', async function (t) {
  const appName = `updater-${host}`
  const prefix = `/by-arch/${host}/app/${appName}`
  const staged = await helper.createTmpFixture(t, {
    '/package.json': JSON.stringify({ version: '1.0.0' }),
    [`${prefix}/bundle.txt`]: 'partial sync payload'
  })

  const stager = await helper.createStager(t, { testnet })
  await stager.stage(staged)
  await stager.seed()

  const dir = await t.tmp()
  {
    const store = new Corestore(path.join(dir, 'pear-runtime/corestore'))
    const drive = new Hyperdrive(store, stager.drive.key)
    await drive.ready()

    const swarm = new Hyperswarm({ bootstrap: stager.bootstrap })
    swarm.on('connection', (connection) => store.replicate(connection))

    const discovery = swarm.join(drive.core.discoveryKey, {
      client: true,
      server: false
    })
    await discovery.flushed()

    await drive.update()
    await drive.db.core.download({ start: 0, length: 1 }).done()

    await discovery.destroy()
    await swarm.destroy()
    await drive.close()
    await store.close()
  }

  const store = new Corestore(path.join(dir, 'pear-runtime/corestore'))
  t.teardown(() => store.close())

  const updater = new Updater({
    bundled: true,
    dir,
    name: appName,
    store,
    upgrade: stager.link,
    version: '1.0.0',
    delay: 0
  })
  await updater.ready()
  t.teardown(() => updater.close())

  await helper.createReplicator(t, { bootstrap: stager.bootstrap, updater })

  await helper.waitFor(async () => {
    if (updater.drive.core.length < stager.drive.version) return false
    return await updater.drive.has(prefix)
  })
})

test('should continue updating when prefetch fails', async function (t) {
  const staging = await helper.createTmpFixture(t, {
    '/package.json': JSON.stringify({ version: '1.0.1' }),
    [`/by-arch/${host}/app/test.txt`]: 'v2'
  })

  const stager = await helper.createStager(t, { testnet })
  await stager.stage(staging)
  await stager.seed()

  const dir = await t.tmp()
  const store = new Corestore(path.join(dir, 'corestore'))
  t.teardown(() => store.close())

  const updater = new Updater({
    dir,
    bundled: true,
    version: '1.0.0',
    upgrade: stager.link,
    name: 'test.txt',
    store,
    delay: 0
  })
  await updater.ready()
  t.teardown(() => updater.close())

  const prefetchError = new Error('prefetch failed')
  updater._prefetchLatest = async function () {
    throw prefetchError
  }

  updater.on('error', noop)
  const updated = new Promise((resolve) => updater.once('updated', resolve))

  await helper.createReplicator(t, { bootstrap: stager.bootstrap, updater })

  await updated

  t.is(updater.updated, true, 'update still completed')
})

test('should not prefetch before updating to a newer version', async function (t) {
  const staging = await helper.createTmpFixture(t, {
    '/package.json': JSON.stringify({ version: '1.0.1' }),
    [`/by-arch/${host}/app/test.txt`]: 'v2'
  })

  const stager = await helper.createStager(t, { testnet })
  await stager.stage(staging)
  await stager.seed()

  const dir = await t.tmp()
  const store = new Corestore(path.join(dir, 'corestore'))
  t.teardown(() => store.close())

  const updater = new Updater({
    dir,
    bundled: true,
    version: '1.0.0',
    upgrade: stager.link,
    name: 'test.txt',
    store,
    delay: 0
  })
  await updater.ready()
  t.teardown(() => updater.close())

  let prefetched = false
  updater._prefetchLatest = async function () {
    prefetched = true
  }

  const updated = new Promise((resolve) => updater.once('updated', resolve))

  await helper.createReplicator(t, { bootstrap: stager.bootstrap, updater })

  await updated

  t.is(prefetched, false, 'prefetch was skipped')
  t.is(updater.updated, true, 'update still completed')
})

test('should detect update when remote version is newer', async function (t) {
  const staging = await helper.createTmpFixture(t, {
    '/package.json': JSON.stringify({ version: '1.0.0' }),
    [`/by-arch/${host}/app/test.txt`]: 'v1'
  })

  const stager = await helper.createStager(t, { testnet })
  await stager.stage(staging)
  await stager.seed()

  const dir = await helper.createTmpFixture(t, { '/test.txt': 'v1' })
  const appFile = path.join(dir, 'test.txt')

  const store = new Corestore(path.join(dir, 'corestore'))
  t.teardown(() => store.close())

  const updater = new Updater({
    dir,
    app: appFile,
    version: '1.0.0',
    upgrade: stager.link,
    name: 'test.txt',
    store,
    delay: 0
  })
  await updater.ready()
  t.teardown(() => updater.close())

  await helper.createReplicator(t, { bootstrap: stager.bootstrap, updater })

  t.is(updater.updated, false)

  const progress = []
  updater.on('updating-progress', (stats) => progress.push(stats))
  const updated = new Promise((resolve) => updater.on('updated', resolve))

  const staging2 = await helper.createTmpFixture(t, {
    '/package.json': JSON.stringify({ version: '1.0.1' }),
    [`/by-arch/${host}/app/test.txt`]: 'v2'
  })

  await stager.stage(staging2)

  await updated

  t.ok(progress.length > 0, 'progress events were emitted')
  t.ok(
    progress.every((stats) => {
      return (
        typeof stats.download.bytes === 'number' &&
        typeof stats.download.blocks === 'number' &&
        typeof stats.download.speed === 'number' &&
        stats.download.progress >= 0 &&
        stats.download.progress <= 1
      )
    }),
    'progress events include download stats'
  )
  t.is(updater.updated, true)

  if (!isWindows) {
    await updater.applyUpdate()
    const content = await fsp.readFile(appFile, 'utf8')
    t.is(content, 'v2', 'file was swapped to new version')
  }
})

test('should apply update for Windows exe build', { skip: !isWindows }, async function (t) {
  t.timeout(120_000)

  const appName = 'updater-bare'
  const exeName = appName + '.exe'
  const app = await t.tmp()

  const v1Exe = await buildWindowsExe(app, appName, '1.0.0')
  const runDir = await t.tmp()
  const appFile = path.join(runDir, exeName)
  await fsp.copyFile(v1Exe, appFile)
  const v1 = await fsp.readFile(appFile)

  const staging = await t.tmp()
  await pearBuild({
    package: path.join(app, 'package.json'),
    [windowsAppOption]: v1Exe,
    target: staging
  }).done()

  const stager = await helper.createStager(t, { testnet })
  await stager.stage(staging)
  await stager.seed()

  const dir = await t.tmp()
  const store = new Corestore(path.join(dir, 'corestore'))
  t.teardown(() => store.close())

  const updater = new Updater({
    dir,
    app: appFile,
    version: '1.0.0',
    upgrade: stager.link,
    name: exeName,
    store,
    delay: 0
  })
  await updater.ready()
  t.teardown(() => updater.close())

  await helper.createReplicator(t, { bootstrap: stager.bootstrap, updater })

  t.is(updater.updated, false, 'initial matching version did not update')

  const updated = new Promise((resolve, reject) => {
    updater.once('updated', resolve)
    updater.once('error', reject)
  })

  const v2Exe = await buildWindowsExe(app, appName, '1.0.1')
  const v2 = await fsp.readFile(v2Exe)
  await fsp.rm(staging, { recursive: true, force: true })
  await pearBuild({
    package: path.join(app, 'package.json'),
    [windowsAppOption]: v2Exe,
    target: staging
  }).done()
  await stager.stage(staging)

  await updated
  await updater.applyUpdate()

  t.alike(await fsp.readFile(appFile), v2, 'exe was replaced with v2 build')
  t.alike(
    await fsp.readFile(path.join(runDir, `${appName}-1.0.0.exe`)),
    v1,
    'v1 exe was kept as versioned backup'
  )
  t.absent(await exists(path.join(runDir, `${appName}-1.0.1.exe`)), 'incoming exe was moved')
})

test('should detect update when app is a folder (like in MacOS)', async function (t) {
  const staging = await helper.createTmpFixture(t, {
    '/package.json': JSON.stringify({ version: '1.0.0' }),
    [`/by-arch/${host}/app/test.app/test.txt`]: 'v1'
  })

  const stager = await helper.createStager(t, { testnet })
  await stager.stage(staging)
  await stager.seed()

  const dir = await helper.createTmpFixture(t, { '/test.app/test.txt': 'v1' })
  const appDir = path.join(dir, 'test.app')
  const appFile = path.join(appDir, 'test.txt')

  const store = new Corestore(path.join(dir, 'corestore'))
  t.teardown(() => store.close())

  const updater = new Updater({
    dir,
    app: appDir,
    version: '1.0.0',
    upgrade: stager.link,
    name: 'test.app',
    store,
    delay: 0
  })
  await updater.ready()
  t.teardown(() => updater.close())

  await helper.createReplicator(t, { bootstrap: stager.bootstrap, updater })

  t.is(updater.updated, false)

  const updated = new Promise((resolve) => updater.on('updated', resolve))

  const staging2 = await helper.createTmpFixture(t, {
    '/package.json': JSON.stringify({ version: '1.0.1' }),
    [`/by-arch/${host}/app/test.app/test.txt`]: 'v2'
  })

  await stager.stage(staging2)

  await updated
  t.is(updater.updated, true)

  if (!isWindows) {
    await updater.applyUpdate()
    const content = await fsp.readFile(appFile, 'utf8')
    t.is(content, 'v2', 'file was swapped to new version')
  }
})

test('should not update when remote version is older', async function (t) {
  const staging = await helper.createTmpFixture(t, {
    '/package.json': JSON.stringify({ version: '1.0.0' }),
    [`/by-arch/${host}/app/test.txt`]: 'old'
  })

  const stager = await helper.createStager(t, { testnet })
  await stager.stage(staging)
  await stager.seed()

  const dir = await helper.createTmpFixture(t, { '/test.txt': 'current' })
  const appFile = path.join(dir, 'test.txt')

  const store = new Corestore(path.join(dir, 'corestore'))
  t.teardown(() => store.close())

  const updater = new Updater({
    dir,
    app: appFile,
    version: '2.0.0',
    upgrade: stager.link,
    name: 'test.txt',
    store,
    delay: 0
  })
  await updater.ready()
  t.teardown(() => updater.close())

  await helper.createReplicator(t, { bootstrap: stager.bootstrap, updater })

  await new Promise((resolve) => setTimeout(resolve, 3000))

  t.is(updater.updated, false, 'should not update to older version')

  if (!isWindows) {
    const content = await fsp.readFile(appFile, 'utf8')
    t.is(content, 'current', 'file unchanged')
  }
})

test('should emit error if update not found', async function (t) {
  t.plan(1)

  const dir = await helper.createTmpFixture(t, { '/test.txt': 'v1' })
  const appFile = path.join(dir, 'test.txt')

  const stager = await helper.createStager(t, { testnet })
  const store = new Corestore(path.join(dir, 'corestore'))
  t.teardown(() => store.close())

  const updater = new Updater({
    dir,
    app: appFile,
    version: '1.0.0',
    upgrade: stager.link,
    name: 'test.txt',
    store,
    delay: 0
  })
  await updater.ready()
  t.teardown(() => updater.close())

  const staging = await helper.createTmpFixture(t, {
    '/package.json': JSON.stringify({ version: '2.0.0' }),
    [`/by-arch/${host}/app/not_test.txt`]: 'v2'
  })

  await stager.stage(staging)
  await stager.seed()

  const updated = new Promise((resolve, reject) => {
    updater.on('error', reject)
    updater.on('updating', resolve)
  })

  await helper.createReplicator(t, { bootstrap: stager.bootstrap, updater })

  await t.exception(updated, /update not found/)
})

test('should update from prerelease to release', async function (t) {
  const staging = await helper.createTmpFixture(t, {
    '/package.json': JSON.stringify({ version: '1.0.0' }),
    [`/by-arch/${host}/app/test.txt`]: 'release'
  })

  const stager = await helper.createStager(t, { testnet })
  await stager.stage(staging)
  await stager.seed()

  const dir = await helper.createTmpFixture(t, { '/test.txt': 'prerelease' })
  const appFile = path.join(dir, 'test.txt')

  const store = new Corestore(path.join(dir, 'corestore'))
  t.teardown(() => store.close())

  const updater = new Updater({
    dir,
    app: appFile,
    version: '1.0.0-rc.1',
    upgrade: stager.link,
    name: 'test.txt',
    store,
    delay: 0
  })
  await updater.ready()
  t.teardown(() => updater.close())

  const updated = new Promise((resolve) => updater.on('updated', resolve))

  await helper.createReplicator(t, { bootstrap: stager.bootstrap, updater })

  await updated
  t.is(updater.updated, true, 'prerelease updated to release')

  if (!isWindows) {
    await updater.applyUpdate()
    const content = await fsp.readFile(appFile, 'utf8')
    t.is(content, 'release', 'file was swapped')
  }
})

test('should delay update', async (t) => {
  t.plan(1)

  const staging = await helper.createTmpFixture(t, {
    '/package.json': JSON.stringify({ version: '2.0.0' }),
    [`/by-arch/${host}/app/test.txt`]: 'old'
  })

  const stager = await helper.createStager(t, { testnet })
  await stager.stage(staging)
  await stager.seed()

  const dir = await helper.createTmpFixture(t, { '/test.txt': 'current' })
  const appFile = path.join(dir, 'test.txt')
  const delay = 5000

  const store = new Corestore(path.join(dir, 'corestore'))
  t.teardown(() => store.close())

  const updater = new Updater({
    dir,
    app: appFile,
    version: '1.0.0',
    upgrade: stager.link,
    name: 'test.txt',
    store,
    delay
  })
  await updater.ready()

  t.teardown(() => updater.close())

  await helper.createReplicator(t, { bootstrap: stager.bootstrap, updater })

  updater.on('update-scheduled', () => {
    t.pass()
  })

  await new Promise((resolve) => updater.on('updated', resolve))
})

test('should handle close during update', async (t) => {
  t.plan(3)

  const staging = await helper.createTmpFixture(t, {
    '/package.json': JSON.stringify({ version: '2.0.0' }),
    [`/by-arch/${host}/app/test.txt`]: 'old'
  })

  const stager = await helper.createStager(t, { testnet })
  await stager.stage(staging)
  await stager.seed()

  const dir = await helper.createTmpFixture(t, { '/test.txt': 'current' })
  const appFile = path.join(dir, 'test.txt')

  const store = new Corestore(path.join(dir, 'corestore'))
  t.teardown(() => store.close())

  const updater = new Updater({
    dir,
    app: appFile,
    version: '1.0.0',
    upgrade: stager.link,
    name: 'test.txt',
    store,
    delay: 100
  })
  await updater.ready()

  t.teardown(() => updater.close())

  await helper.createReplicator(t, { bootstrap: stager.bootstrap, updater })

  await t.execution(new Promise((resolve) => updater.on('updating', resolve)), 'update started')

  let closed = false
  const closing = updater.close().then(() => {
    closed = true
  })

  await new Promise((resolve) => updater.on('updated', resolve))
  t.absent(closed, 'updater should finish update before close')

  await t.execution(closing, 'updater should successfully close')
})

test('should prevent update after close', async (t) => {
  t.plan(4)

  const staging = await helper.createTmpFixture(t, {
    '/package.json': JSON.stringify({ version: '2.0.0' }),
    [`/by-arch/${host}/app/test.txt`]: 'old'
  })

  const stager = await helper.createStager(t, { testnet })
  await stager.stage(staging)
  await stager.seed()

  const dir = await helper.createTmpFixture(t, { '/test.txt': 'current' })
  const appFile = path.join(dir, 'test.txt')
  const delay = 100

  const store = new Corestore(path.join(dir, 'corestore'))
  t.teardown(() => store.close())

  const updater = new Updater({
    dir,
    app: appFile,
    version: '1.0.0',
    upgrade: stager.link,
    name: 'test.txt',
    store,
    delay
  })
  await updater.ready()

  t.teardown(() => updater.close())

  let updated = false
  updater.on('updated', () => {
    updated = true
  })

  let updating = false
  updater.on('updating', () => {
    updating = true
  })

  await helper.createReplicator(t, { bootstrap: stager.bootstrap, updater })

  await t.execution(
    new Promise((resolve) => updater.on('update-scheduled', resolve)),
    'updater scheduled'
  )
  const delayWait = new Promise((resolve) => setTimeout(resolve, delay + 100))

  await t.execution(updater.close(), 'updater closed after schedule')

  t.comment('waiting for delay to lapse')
  await delayWait

  t.absent(updated, 'updater should not update after close')
  t.absent(updating, 'updater should not emit updating after close')
})

async function createReplicatedUpdater(t, opts = {}) {
  const stager = await helper.createStager(t, { testnet })
  const dir = await t.tmp()
  const store = new Corestore(path.join(dir, 'corestore'))
  t.teardown(() => store.close())
  const name = 'example.txt'
  const payload = `/by-arch/${host}/app/${name}`
  const updater = new Updater({
    dir,
    store,
    name,
    upgrade: stager.link,
    version: '1.0.0',
    bundled: true,
    updates: false,
    ...opts
  })
  t.teardown(() => updater.close())
  await updater.ready()
  await stager.seed()
  await helper.createReplicator(t, { bootstrap: stager.bootstrap, updater })
  updater.updates = true

  async function publish(version, files = {}) {
    const staged = await helper.createTmpFixture(t, {
      '/package.json': JSON.stringify({ version }),
      [payload]: version,
      ...files
    })
    await stager.stage(staged)
    await helper.waitFor(() => updater.drive.version === stager.drive.version)
  }

  return { updater, payload, publish }
}

async function buildWindowsExe(dir, name, version) {
  await fsp.rm(path.join(dir, 'out'), { recursive: true, force: true })
  await fsp.writeFile(
    path.join(dir, 'package.json'),
    JSON.stringify(
      {
        name,
        productName: name,
        version,
        bin: 'bin.js',
        main: 'bin.js'
      },
      null,
      2
    )
  )
  await fsp.writeFile(
    path.join(dir, 'bin.js'),
    "const pkg = require('./package.json')\nconsole.log(`${pkg.name} ${pkg.version}`)\n"
  )

  const out = path.join(dir, 'out', windowsHost)
  for await (const _ of bareBuild(path.join(dir, 'bin.js'), {
    base: dir,
    hosts: [windowsHost],
    name,
    out,
    standalone: true
  })) {
    // drain build output
  }

  return path.join(out, name + '.exe')
}

unhookTestnet('destroy testnet', async () => {
  await testnet.destroy()
})

function exists(filename) {
  return fsp
    .access(filename)
    .then(() => true)
    .catch(() => false)
}

function noop() {}
