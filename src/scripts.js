// Scripts: plain JavaScript edited on the page, each running on the connections it picks.
//
// A script sets module.exports to any of:
//   description  one line shown on the page
//   settings     { key: { label, type: 'text' | 'textarea' | 'number' | 'checkbox', default, help } }
//   defaultTargets  { all, addresses, conns }, used once when the script is first installed
//   onLoad(ctx)  runs while the script is on a connection, online or not (alerts, status watching)
//   onJoin(ctx)  runs each time the bot is in the game; what it starts stops when the bot leaves
//   actions      { 'Label': async ctx => 'result' }: buttons on the page, and what jobs run
// Anything ctx.on/onPacket/every/after starts is stopped for you. ctx is documented in the README.
const { EventEmitter } = require('events')
const fs = require('fs')
const path = require('path')
const vm = require('vm')
const { createRequire } = require('module')
const { setTimeout: wait } = require('timers/promises')
const { menuSnapshot, parseSteps, plainCaps, toText } = require('./bots')

const APP_DIR = path.join(__dirname, '..')
const NAME = /^[a-z0-9][a-z0-9-]{0,39}$/
const DATA_NAME = /^[a-z0-9_-]{1,40}$/i
const MAX_SOURCE = 512 * 1024
const MAX_TEXT = 5000
const SETTING_TYPES = ['text', 'textarea', 'number', 'checkbox']
const HOOKS = ['onLoad', 'onJoin']
const STAGGER = 1000 // one account after another: servers notice a burst of identical commands
const scriptRequire = createRequire(path.join(APP_DIR, 'package.json')) // scripts can use the app's packages

// "Line 12: boom" when the script itself threw (or does not parse), else the message alone: an error
// from a helper it called is about the helper's arguments, not a line to fix.
function describe (err, name) {
  const stack = String(err?.stack ?? '')
  const file = new RegExp(`^${name}\\.js:(\\d+)`)
  const where = file.exec(stack) ?? file.exec(stack.split('\n').find(line => line.trim().startsWith('at '))?.replace(/^\s*at (?:.* \()?/, '') ?? '')
  const message = err?.message ?? String(err)
  return where ? `Line ${where[1]}: ${message}` : message
}

function settingsOf (exported) {
  const settings = exported.settings ?? {}
  if (typeof settings !== 'object') throw new Error('settings must be an object')
  return Object.fromEntries(Object.entries(settings).map(([key, value]) => {
    const declared = typeof value === 'string' ? { type: value } : { ...value }
    declared.type ??= 'text'
    if (!SETTING_TYPES.includes(declared.type)) throw new Error(`Setting ${key}: type must be one of ${SETTING_TYPES.join(', ')}`)
    return [key, declared]
  }))
}

function compile (name, source) {
  const module = { exports: {} }
  try {
    vm.compileFunction(String(source), ['module', 'exports', 'require', 'APP_DIR'], { filename: `${name}.js` })(module, module.exports, scriptRequire, APP_DIR)
  } catch (err) {
    throw new Error(describe(err, name))
  }
  const exported = module.exports
  for (const hook of HOOKS) if (exported[hook] !== undefined && typeof exported[hook] !== 'function') throw new Error(`${hook} must be a function`)
  const actions = exported.actions ?? {}
  if (typeof actions !== 'object' || Object.values(actions).some(action => typeof action !== 'function')) throw new Error('actions must be { label: function }')
  settingsOf(exported)
  return exported
}

function cleanValue (declared, value, key) {
  if (declared.type === 'checkbox') return !!value
  if (declared.type === 'number') {
    const number = Number(value)
    if (!Number.isFinite(number)) throw new Error(`${declared.label ?? key} must be a number`)
    return number
  }
  return String(value ?? '').slice(0, MAX_TEXT)
}

function cleanTargets (targets) {
  const list = value => (Array.isArray(value) ? value : []).map(item => String(item).trim().toLowerCase()).filter(Boolean)
  return { all: !!targets?.all, addresses: list(targets?.addresses), conns: (Array.isArray(targets?.conns) ? targets.conns : []).map(String) }
}

class Scripts extends EventEmitter {
  // dir: the editable scripts; shippedDir: the ones that come with the app, copied in once each.
  constructor (manager, { dir, shippedDir = path.join(APP_DIR, 'scripts'), publishedFile }) {
    super()
    this.manager = manager
    this.dir = dir
    this.shippedDir = shippedDir
    this.publishedFile = publishedFile
    this.sources = new Map()
    this.modules = new Map()
    this.errors = new Map() // compile errors, per script
    this.instances = new Map() // `${name}\n${connId}` -> one script on one connection
    this.published = Object.create(null)
    try {
      Object.assign(this.published, JSON.parse(fs.readFileSync(publishedFile, 'utf8')))
    } catch {} // nothing published yet
    manager.on('added', () => this.sync())
    manager.on('removed', conn => { for (const instance of this.of(conn)) this.stop(instance) })
    manager.on('joined', conn => { for (const instance of this.of(conn)) this.startJoin(instance) })
    manager.on('left', conn => { for (const instance of this.of(conn)) this.stopScope(instance, 'join') })
    manager.on('status', conn => { for (const instance of this.of(conn)) instance.events.emit('status', conn.status, conn.message) })
  }

  get config () {
    return this.manager.config
  }

  load () {
    fs.mkdirSync(this.dir, { recursive: true })
    this.config.shipped ??= []
    for (const file of fs.readdirSync(this.shippedDir).filter(f => f.endsWith('.js'))) {
      const name = file.slice(0, -3)
      if (this.config.shipped.includes(name)) continue // installed once: an edited or deleted one stays that way
      const target = path.join(this.dir, file)
      if (!fs.existsSync(target)) fs.copyFileSync(path.join(this.shippedDir, file), target)
      this.config.shipped.push(name)
    }
    for (const file of fs.readdirSync(this.dir).filter(f => f.endsWith('.js'))) {
      const name = file.slice(0, -3)
      if (!NAME.test(name)) continue
      this.read(name, fs.readFileSync(path.join(this.dir, file), 'utf8'))
    }
    this.manager.save()
    this.sync()
  }

  // Compiles a script; a broken one is listed with its error and runs nowhere.
  read (name, source) {
    this.sources.set(name, source)
    try {
      const exported = compile(name, source)
      this.modules.set(name, exported)
      this.errors.delete(name)
      this.config.scripts[name] ??= { targets: cleanTargets(exported.defaultTargets), settings: {}, overrides: {} }
    } catch (err) {
      this.modules.delete(name)
      this.errors.set(name, err.message)
      this.config.scripts[name] ??= { targets: cleanTargets(), settings: {}, overrides: {} }
    }
  }

  module (name) {
    const exported = this.modules.get(name)
    if (!exported) throw new Error(this.errors.has(name) ? `${name} does not compile: ${this.errors.get(name)}` : `Unknown script ${name}`)
    return exported
  }

  // ----- editing from the page -----

  save (name, source) {
    if (!NAME.test(String(name))) throw new Error('A script name is 1 to 40 lowercase letters, numbers or dashes')
    if (typeof source !== 'string' || source.length > MAX_SOURCE) throw new Error('A script is text up to 512 KB')
    compile(name, source) // refused as a whole: a typo must not stop a script that works
    fs.writeFileSync(path.join(this.dir, name + '.js.tmp'), source)
    fs.renameSync(path.join(this.dir, name + '.js.tmp'), path.join(this.dir, name + '.js'))
    this.restart(name, () => this.read(name, source))
  }

  remove (name) {
    if (!this.sources.has(name)) throw new Error(`Unknown script ${name}`)
    for (const instance of this.instancesOf(name)) this.stop(instance)
    fs.rmSync(path.join(this.dir, name + '.js'), { force: true })
    this.sources.delete(name)
    this.modules.delete(name)
    this.errors.delete(name)
    delete this.config.scripts[name]
    delete this.config.store[name]
    this.manager.save()
  }

  setTargets (name, targets) {
    this.entry(name).targets = cleanTargets(targets)
    this.manager.save()
    this.sync()
  }

  setSettings (name, values) {
    const entry = this.entry(name)
    entry.settings = this.cleanSettings(name, values, false)
    this.restart(name)
  }

  // Per connection: a null value goes back to the script's own value.
  setOverride (name, connId, values) {
    this.manager.conn(connId)
    const entry = this.entry(name)
    const clean = this.cleanSettings(name, values, true)
    entry.overrides = Object.assign(Object.create(null), entry.overrides)
    if (Object.keys(clean).length) entry.overrides[connId] = clean
    else delete entry.overrides[connId]
    this.restart(name)
  }

  cleanSettings (name, values, partial) {
    const declared = settingsOf(this.module(name))
    const clean = {}
    for (const [key, value] of Object.entries(values ?? {})) {
      if (!Object.hasOwn(declared, key)) throw new Error(`${name} has no setting ${key}`)
      if (partial && (value === null || value === undefined)) continue
      clean[key] = cleanValue(declared[key], value, key)
    }
    return clean
  }

  entry (name) {
    this.module(name)
    return this.config.scripts[name]
  }

  // Settings are read once by most scripts, so a change starts the script over on its connections.
  restart (name, between = () => {}) {
    for (const instance of this.instancesOf(name)) this.stop(instance)
    between()
    this.manager.save()
    this.sync()
  }

  settingsFor (name, connId) {
    const declared = settingsOf(this.modules.get(name) ?? {})
    const entry = this.config.scripts[name] ?? {}
    const defaults = Object.fromEntries(Object.entries(declared).map(([key, d]) => [key, d.default ?? (d.type === 'checkbox' ? false : d.type === 'number' ? 0 : '')]))
    return { ...defaults, ...entry.settings, ...entry.overrides?.[connId] }
  }

  storeFor (name, connId) {
    this.config.store[name] ??= {}
    return (this.config.store[name][connId] ??= {})
  }

  // ----- where scripts run -----

  runsOn (name, conn) {
    const { targets } = this.config.scripts[name] ?? {}
    return !!targets && (targets.all || targets.addresses.includes(this.manager.addressOf(conn)) || targets.conns.includes(conn.server.id))
  }

  of (conn) {
    return [...this.instances.values()].filter(instance => instance.conn === conn)
  }

  instancesOf (name) {
    return [...this.instances.values()].filter(instance => instance.name === name)
  }

  sync () {
    const wanted = new Set()
    for (const name of [...this.modules.keys()].sort()) {
      for (const conn of this.manager.conns.values()) {
        if (!this.runsOn(name, conn)) continue
        const key = `${name}\n${conn.server.id}`
        wanted.add(key)
        if (!this.instances.has(key)) this.start(name, conn, key)
      }
    }
    for (const [key, instance] of this.instances) if (!wanted.has(key)) this.stop(instance)
    this.emit('changed')
  }

  start (name, conn, key) {
    const instance = { key, name, conn, scopes: {}, ctx: {}, running: new Set(), events: new EventEmitter(), error: '' }
    this.instances.set(key, instance)
    this.startScope(instance, 'load')
    if (conn.status === 'online' && conn.bot) this.startJoin(instance)
  }

  stop (instance) {
    this.stopScope(instance, 'join')
    this.stopScope(instance, 'load')
    this.instances.delete(instance.key)
    const { conn, name } = instance
    this.manager.setHold(conn, name, null)
    this.manager.setLabel(conn, name, null)
    for (const key of conn.panels.keys()) if (key.startsWith(name + ':')) this.manager.setPanel(conn, key, null)
  }

  startJoin (instance) {
    this.stopScope(instance, 'join')
    this.startScope(instance, 'join')
  }

  startScope (instance, scope) {
    const cleanups = []
    instance.scopes[scope] = cleanups
    const ctx = this.makeCtx(instance, cleanups)
    instance.ctx[scope] = ctx
    const hook = this.modules.get(instance.name)?.[scope === 'load' ? 'onLoad' : 'onJoin']
    if (hook) this.guard(instance, hook)(ctx)
  }

  stopScope (instance, scope) {
    const cleanups = instance.scopes[scope]
    if (!cleanups) return
    cleanups.ended = true
    delete instance.scopes[scope]
    delete instance.ctx[scope]
    for (const cleanup of cleanups.splice(0)) {
      try { cleanup() } catch {}
    }
  }

  // A script's mistake is logged on its connection, never thrown into the app.
  guard (instance, fn) {
    return (...args) => {
      try {
        const result = fn(...args)
        if (result?.catch) result.catch(err => this.fail(instance, err))
        return result
      } catch (err) {
        this.fail(instance, err)
      }
    }
  }

  fail (instance, err) {
    instance.error = `${new Date().toISOString().slice(0, 19).replace('T', ' ')} ${describe(err, instance.name)}`
    this.manager.addChat(instance.conn, `[${instance.name}] error: ${describe(err, instance.name)}`)
    console.error(new Date().toISOString(), instance.conn.account.name, instance.name, err)
    this.emit('changed')
  }

  makeCtx (instance, cleanups) {
    const engine = this
    const manager = this.manager
    const { name, conn } = instance
    const id = conn.server.id
    const track = cleanup => {
      if (cleanups.ended) cleanup()
      else cleanups.push(cleanup)
    }
    const bot = () => {
      if (!conn.bot) throw new Error('Not connected')
      return conn.bot
    }
    return {
      name,
      id,
      APP_DIR,
      get bot () { return conn.bot },
      get account () { return { id: conn.account.id, name: conn.account.name, uuid: conn.account.uuid } },
      get server () { return { host: conn.server.host, port: conn.server.port, address: manager.addressOf(conn) } },
      get status () { return conn.status },
      get message () { return conn.message },
      get wanted () { return conn.wanted }, // false after Disconnect on the page
      get online () { return conn.status === 'online' && !!conn.bot },
      get ready () { return manager.isReady(conn) },
      get world () { return conn.world },
      get holds () { return Object.fromEntries(conn.holds) },
      get settings () { return engine.settingsFor(name, id) },
      get store () { return engine.storeFor(name, id) },
      get stopped () { return !!cleanups.ended },
      save: () => manager.save(),
      log: text => manager.addChat(conn, `[${name}] ${text}`),
      say: text => manager.send(id, text),
      sidebar: () => conn.bot && conn.status === 'online' ? conn.readSidebar() : null,
      plain: plainCaps,
      text: toText,
      readMenu: () => menuSnapshot(conn.bot?.currentWindow),
      click: (slot, button = 'left') => manager.click(id, slot, button),
      closeMenu: () => { if (conn.bot?.currentWindow) conn.bot.closeWindow(conn.bot.currentWindow) },
      steps: text => manager.runSteps(conn, parseSteps(text)),
      exclusive: task => manager.exclusive(conn, task),
      hold: reason => manager.setHold(conn, name, reason),
      label: text => manager.setLabel(conn, name, text),
      panel: (key, content) => manager.setPanel(conn, `${name}:${key}`, content ? { ...content, script: name } : null),
      reconnect: reason => manager.reconnect(id, reason),
      webhook: (url, payload, { png = null, filename = null, messageId = null } = {}) => manager.sendWebhook(url, png, filename, payload, messageId),
      publish: (key, data) => engine.publish(key, data),
      maps: () => conn.maps ?? new Map(),
      frames: () => conn.frames ?? new Map(),
      wait: ms => wait(ms),
      // Both return a function that cancels them early.
      every (ms, fn) {
        const timer = setInterval(engine.guard(instance, fn), ms)
        track(() => clearInterval(timer))
        return () => clearInterval(timer)
      },
      after (ms, fn) {
        const timer = setTimeout(engine.guard(instance, fn), ms)
        track(() => clearTimeout(timer))
        return () => clearTimeout(timer)
      },
      // 'status' (status, message) is this app's; anything else is a mineflayer bot event.
      on (event, fn) {
        const handler = engine.guard(instance, fn)
        if (event === 'status') {
          instance.events.on('status', handler)
          return track(() => instance.events.off('status', handler))
        }
        const current = bot()
        current.on(event, handler)
        track(() => current.removeListener(event, handler))
      },
      onPacket (packet, fn) {
        const client = bot()._client
        const handler = engine.guard(instance, fn)
        client.on(packet, handler)
        track(() => client.removeListener(packet, handler))
      },
      // The first chat line matching (a RegExp or a piece of text), as plain text; null after the timeout.
      waitForChat (pattern, { timeout = 10000 } = {}) {
        const current = bot()
        const matches = text => pattern instanceof RegExp ? pattern.test(text) : text.toLowerCase().includes(String(pattern).toLowerCase())
        return new Promise(resolve => {
          const done = value => {
            clearTimeout(timer)
            current.removeListener('message', listen)
            resolve(value)
          }
          const listen = message => { if (matches(message.toString())) done(message.toString()) }
          const timer = setTimeout(() => done(null), timeout)
          current.on('message', listen)
        })
      },
      // A menu once its slots stop changing (they arrive a moment after it opens), passed to test(menu);
      // the first truthy answer is returned. gaveUp() can end it early, e.g. on a chat refusal. null after the timeout.
      async waitForMenu (test = menu => menu, { timeout = 10000, settle = 400, gaveUp = () => null } = {}) {
        const end = Date.now() + timeout
        let last = null
        let since = 0
        while (Date.now() < end) {
          const answer = gaveUp()
          if (answer) return answer
          const menu = menuSnapshot(bot().currentWindow)
          const signature = JSON.stringify(menu?.slots.map(slot => slot && slot.lines))
          if (signature !== last) {
            last = signature
            since = Date.now()
          } else if (menu && Date.now() - since >= settle) {
            const found = test(menu)
            if (found) return found
          }
          await wait(100)
        }
        return null
      }
    }
  }

  // ----- actions: page buttons and jobs -----

  actions (name) {
    return Object.keys(this.modules.get(name)?.actions ?? {})
  }

  // Checked before anything starts, so the page gets the refusal and not a "started".
  targetsOf (name, connIds) {
    this.module(name)
    const instances = connIds.map(id => this.instances.get(`${name}\n${id}`)).filter(Boolean)
    if (!instances.length) throw new Error(`${name} runs on none of these connections`)
    return instances
  }

  // Runs one action on each connection, one after another. Resolves with { connId: result }.
  runAction (name, label, connIds) {
    if (!Object.hasOwn(this.module(name).actions ?? {}, label)) throw new Error(`${name} has no action ${label}`)
    const instances = this.targetsOf(name, connIds)
    return Promise.all(instances.map(async (instance, i) => {
      await wait(i * STAGGER)
      return [instance.conn.server.id, await this.runOne(instance, label)]
    })).then(Object.fromEntries)
  }

  // Every action of the script in its order, on each connection; one failing does not stop the next.
  runAll (name, connIds) {
    const labels = this.actions(name)
    if (!labels.length) throw new Error(`${name} has no actions`)
    const instances = this.targetsOf(name, connIds)
    return Promise.all(instances.map(async (instance, i) => {
      await wait(i * STAGGER)
      const results = []
      for (const label of labels) results.push(`${label}: ${await this.runOne(instance, label)}`)
      this.manager.report(instance.conn, results.join(' · '))
    }))
  }

  isBusy (name, connId, label) {
    return !!this.instances.get(`${name}\n${connId}`)?.running.has(label)
  }

  async runOne (instance, label) {
    const { conn, name } = instance
    if (!this.manager.isReady(conn)) {
      const why = `Not ready: ${[...conn.holds.values()][0] ?? conn.status}`
      this.manager.report(conn, `${label}: ${why}`)
      return why
    }
    if (instance.running.has(label)) return 'Already running'
    instance.running.add(label)
    this.manager.report(conn, `${label}: running…`)
    let result
    try {
      const value = await this.modules.get(name).actions[label](instance.ctx.join ?? instance.ctx.load)
      result = value == null ? 'Done' : String(value)
    } catch (err) {
      result = `Failed: ${describe(err, name)}`
    } finally {
      instance.running.delete(label)
    }
    this.manager.report(conn, `${label}: ${result}`)
    this.manager.addChat(conn, `[${name}] ${label}: ${result}`)
    return result
  }

  // ----- data for mods and other tools: GET /api/data/<key> -----

  publish (key, data) {
    if (!DATA_NAME.test(String(key))) throw new Error('A published name is 1 to 40 letters, numbers, - or _')
    this.published[key] = { at: Date.now(), data: JSON.parse(JSON.stringify(data ?? null)) }
    fs.writeFileSync(this.publishedFile + '.tmp', JSON.stringify(this.published))
    fs.renameSync(this.publishedFile + '.tmp', this.publishedFile)
  }

  // ----- what the page sees -----

  list () {
    return [...this.sources.keys()].sort().map(name => {
      const exported = this.modules.get(name)
      const entry = this.config.scripts[name] ?? {}
      let settings = {}
      try { settings = exported ? settingsOf(exported) : {} } catch {}
      return {
        name,
        source: this.sources.get(name),
        description: exported?.description ?? '',
        error: this.errors.get(name) ?? '',
        settings,
        values: this.settingsFor(name, null),
        overrides: entry.overrides ?? {},
        targets: entry.targets ?? cleanTargets(),
        actions: this.actions(name),
        running: this.instancesOf(name).map(instance => ({ id: instance.conn.server.id, error: instance.error }))
      }
    })
  }

  // The buttons for one connection, or for every connection on one address.
  actionsOn (conns) {
    const ids = new Set(conns.map(conn => conn.server.id))
    const names = [...new Set([...this.instances.values()].filter(instance => ids.has(instance.conn.server.id)).map(instance => instance.name))]
    return names.sort().map(name => ({ script: name, actions: this.actions(name) })).filter(group => group.actions.length)
  }
}

module.exports = { Scripts, compile, APP_DIR }
