const Hyperdrive = require('hyperdrive')
const Localdrive = require('localdrive')
const path = require('path')
const fsp = require('fs/promises')
const fsx = require('fs-native-extensions')
const ReadyResource = require('ready-resource')
const link = require('pear-link')
const hid = require('hypercore-id-encoding')
const { platform, arch, isWindows } = require('which-runtime')
const semver = require('bare-semver')
const debounceify = require('debounceify')
const host = platform + '-' + arch

module.exports = class PearRuntimeUpdater extends ReadyResource {
  constructor(opts = {}) {
    super()
    this.updates = opts.updates !== false
    if (!opts.dir) throw new Error('dir required')
    if (!opts.upgrade) throw new Error('upgrade link required')
    if (!opts.name) throw new Error('name required')
    if (!opts.store) throw new Error('store required')

    this.dir = opts.dir
    this.store = opts.store
    this.version = opts.version || '0.0.0-0'
    this.app = opts.app
    this.name = opts.name
    this.bundled = opts.bundled || !!this.app
    this.skipUpdate = opts.skipUpdate || null
    this.checkMinVersion = opts.checkMinVersion !== false

    const { drive: upgrade } = link.parse(opts.upgrade)
    this.key = hid.decode(upgrade.key)
    this.length = upgrade.length || 0
    this.fork = upgrade.fork || 0
    this.link = link.serialize({ drive: { fork: this.fork, length: this.length, key: this.key } })
    this.drive = new Hyperdrive(this.store, this.key)

    this._start = Date.now()
    this._bootGracePeriod = 60000

    this.next = null
    this.nextVersion = null
    this.checkout = null
    this.prefetched = false
    this.updating = false
    this.updated = false

    this._defaultDelay = 3_600_000 // defaults to 1h
    this._delay = Math.floor(
      Math.random() * (Number.isInteger(opts.delay) ? opts.delay : this._defaultDelay)
    )
    this._scheduledUpdate = null

    this._debouncedUpdate = debounceify(() => {
      this._updating = this._update().catch((err) => this.emit('error', err))
      return this._updating
    })

    this.ready().catch(noop)
  }

  async _open() {
    await this.drive.ready()
    if (!this.updates) return

    if (this.bundled) {
      await fsp.rm(path.join(this.dir, 'pear-runtime/next'), {
        recursive: true,
        force: true
      })

      this._debouncedUpdate()
      this.drive.core.on('append', () => {
        if (this._scheduledUpdate !== null) clearTimeout(this._scheduledUpdate) // cancel old pending updates before scheduling new one
        const recentBoot = Date.now() - this._start <= this._bootGracePeriod
        this._scheduledUpdate = setTimeout(
          () => {
            this._debouncedUpdate()
          },
          recentBoot ? 0 : this._delay
        )
        this.emit('update-scheduled', this._delay)
      })
    }
  }

  async _close() {
    if (this._updating) await this._updating
    if (this.checkout !== null) await this.checkout.close()
    await this.drive.close()
    if (this._scheduledUpdate) clearTimeout(this._scheduledUpdate)
  }

  async applyUpdate() {
    if (!this.updated || this.applied || !this.bundled) return
    this.applied = true

    const next = this.next
    try {
      await this._install(path.join(next, 'by-arch', host, 'app', this.name))
    } catch (err) {
      this.applied = false
      throw err
    }
    await fsp.rm(next, { recursive: true, force: true })
  }

  async _install(nextApp) {
    if (isWindows) {
      if (this.name.endsWith('.exe')) {
        await this._applyWindowsExecutableUpdate(nextApp)
      } else if (this.name.endsWith('.msix')) {
        const MSIXManager = require('msix-manager') // require must be here for platform compatibility
        const manager = new MSIXManager()
        await manager.addPackage(nextApp, { forceUpdateFromAnyVersion: true })
      } else {
        throw new Error(`extension of ${this.name} not supported`)
      }
    } else {
      await fsx.swap(nextApp, this.app)
    }
  }

  async _update() {
    if (!this.updates || this.closing) return
    if (this.skipUpdate && (await this.skipUpdate())) return

    await this.drive.update()

    const length = this.drive.core.length
    const id = length + '.' + this.drive.core.fork
    const next = path.join(this.dir, 'pear-runtime/next', id)

    const co = this.drive.checkout(length)

    if (this.checkMinVersion) {
      const minver = await this._readMinver(co)

      if (minver && semver.Version.parse(this.version).compare(semver.Version.parse(minver)) < 0) {
        this.emit('minver-required', { minver, version: this.version })
        await co.close()
        return
      }
    }

    this.checkout = co

    const manifestBuffer = await co.get('/package.json')
    const manifest = manifestBuffer ? JSON.parse(manifestBuffer) : null

    const current = semver.Version.parse(this.version)
    const remote = manifest ? semver.Version.parse(manifest.version) : null

    if (remote && current.compare(remote) === 0 && this.bundled && !this.prefetched) {
      try {
        await this._prefetchLatest(co)
      } catch (err) {
        this.checkout = null
        await co.close()
        this.emit('error', err)
        return
      }
    }

    if (!remote || current.compare(remote) >= 0) {
      this.checkout = null
      await co.close()
      return
    }

    const local = new Localdrive(next)

    const prefix = prefixFor(host, this.name)
    // Binary may be a file or a directory bundle
    // Entries exist only for files, so try exact path first, then iterate under it
    let hasContent = (await co.entry(prefix)) !== null
    if (!hasContent) {
      for await (const _entry of co.list(prefix)) {
        hasContent = true
        break
      }
    }
    if (!hasContent) throw new Error('update not found')
    this.updating = true
    this.emit('updating')

    const mirror = co.mirror(local, { prefix })
    const monitor = mirror.monitor()
    const onupdate = (stats) => this.emit('updating-progress', stats)

    monitor.on('update', onupdate)
    if (monitor.stats !== null) onupdate(monitor.stats)

    for await (const data of mirror) {
      this.emit('updating-delta', data)
    }
    monitor.destroy()

    await co.close()
    await local.close()

    this.checkout = null
    this.length = length
    this.next = next
    this.nextVersion = manifest.version

    this.updating = false
    this.updated = true
    this.emit('updated')
  }

  async _prefetchLatest(co) {
    const prefix = prefixFor(host, this.name)
    if (!(await co.has(prefix))) await co.download(prefix).done()
    this.prefetched = true
  }

  async _applyWindowsExecutableUpdate(nextApp) {
    if (!this.app) throw new Error('app path required')
    if (!this.nextVersion) throw new Error('next version required')

    const ext = path.extname(this.app)
    const base = path.basename(this.app, ext)
    const dir = path.dirname(this.app)
    const previous = path.join(dir, `${base}-${this.version}${ext}`)
    const incoming = path.join(dir, `${base}-${this.nextVersion}${ext}`)

    await fsp.copyFile(nextApp, incoming)

    try {
      await fsp.rename(this.app, previous)
      await fsp.rename(incoming, this.app)
    } catch (err) {
      if (!(await exists(this.app)) && (await exists(previous))) {
        try {
          await fsp.rename(previous, this.app)
        } catch {}
      }
      throw err
    }
  }

  async _readMinver(checkout) {
    try {
      const config = await checkout.get('/pear.json')
      const minver = config && JSON.parse(config).updates?.minver
      if (!minver) return null
      semver.Version.parse(minver) // validated here
      return minver
    } catch {
      return null
    }
  }
}

function prefixFor(host, name) {
  return `/by-arch/${host}/app/${name}`
}

function exists(filename) {
  return fsp
    .access(filename)
    .then(() => true)
    .catch(() => false)
}

function noop() {}
