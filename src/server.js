const crypto = require('crypto')
const fs = require('fs')
const http = require('http')
const path = require('path')
const { RECONNECT } = require('./bots')

const PUBLIC = path.join(__dirname, '..', 'public')
const MAX_BODY = 1024 * 1024 // a script is sent whole
const HEARTBEAT = 30000 // proxies close a stream that stays silent for too long
const PUSH_EVERY = 1000
const RECONNECT_AFTER = 15000
// __Host- makes browsers refuse this cookie from any other site under squareweb.app.
const cookieName = secure => `${secure ? '__Host-' : ''}afk_session`
const COOKIE_LIFE = 30 * 24 * 3600
const HEADERS = {
  'Content-Security-Policy': "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src 'self' https://mc-heads.net; connect-src 'self'; form-action 'none'; base-uri 'none'; frame-ancestors 'none'",
  'X-Content-Type-Options': 'nosniff',
  'Cache-Control': 'no-store'
}
const NO_QUESTS = { endsAt: null, readAt: null, quests: [] } // what the CobbleUtils mod expects before any read

// "Authorization: Bearer <DATA_TOKEN>", or "X-Data-Token" / "X-Quests-Token" where a proxy eats Authorization.
// @return null when it matches, else why not (says nothing about the token itself)
function dataRefusal (headers, token) {
  if (!token || token.trim().length < 32) return 'DATA_TOKEN is not set on the server (or is under 32 characters)'
  const sent = /^Bearer (\S+)$/.exec(headers.authorization ?? '')?.[1] ?? headers['x-data-token'] ?? headers['x-quests-token'] ?? ''
  if (!sent) return 'No token reached the server'
  const given = Buffer.from(sent)
  const wanted = Buffer.from(token.trim())
  return given.length === wanted.length && crypto.timingSafeEqual(given, wanted) ? null : 'Wrong token'
}

// Blocks other websites from acting with a logged-in browser. GETs change nothing.
function isAllowedRequest ({ method, headers }, allowedOrigins) {
  if (method === 'GET') return true
  if (!headers.origin || !(headers['content-type'] ?? '').startsWith('application/json')) return false
  return allowedOrigins.includes(headers.origin.toLowerCase())
}

function readJson (req) {
  return new Promise((resolve, reject) => {
    let size = 0
    const chunks = []
    req.on('data', chunk => {
      size += chunk.length
      if (size > MAX_BODY) {
        reject(new Error('Request too large'))
        req.destroy()
      } else chunks.push(chunk)
    })
    req.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'))
      } catch {
        reject(new Error('Invalid JSON'))
      }
    })
    req.on('error', reject)
  })
}

// Which connections an action from the page means: one (id) or every one on a server (address).
function connsFor (manager, { id, address }) {
  if (id) return [manager.conn(id)]
  const conns = [...manager.conns.values()].filter(conn => manager.addressOf(conn) === address)
  if (!conns.length) throw new Error('Unknown server')
  return conns
}

function actions ({ manager, scripts, jobs }) {
  // Started, not awaited: the page sees progress in the account's result line and chat.
  const background = promise => { promise.catch(err => console.error(new Date().toISOString(), err)) }
  return {
    addAccount: () => { manager.addAccount() }, // finishes later; progress reaches the page through summary()
    removeAccount: b => manager.removeAccount(b.id),
    addServer: b => { manager.addServer(b.accountId, b.address, b.autoConnect) },
    removeServer: b => manager.removeServer(b.id),
    setAutoConnect: b => manager.setAutoConnect(b.id, b.value),
    connect: b => manager.connect(b.id),
    disconnect: b => manager.disconnect(b.id),
    send: b => manager.send(b.id, b.text),
    runGroup: b => manager.runGroup(b.address, b.text),
    click: b => manager.click(b.id, b.slot, b.button),
    closeMenu: b => manager.closeMenu(b.id),
    selectHotbar: b => manager.selectHotbar(b.id, b.slot),
    useItem: b => manager.useItem(b.id),
    control: b => manager.control(b.id, b.key, b.state),
    look: b => manager.look(b.id, b.yaw, b.pitch),
    saveScript: b => scripts.save(b.name, b.source),
    deleteScript: b => {
      scripts.remove(b.name)
      jobs.removeScript(b.name)
    },
    setScriptTargets: b => scripts.setTargets(b.name, b.targets),
    setScriptSettings: b => scripts.setSettings(b.name, b.values),
    setScriptOverride: b => scripts.setOverride(b.name, b.id, b.values),
    runAction: b => {
      const ids = connsFor(manager, b).map(conn => conn.server.id)
      background(scripts.runAction(String(b.name), String(b.action), ids))
      return { started: ids.length }
    },
    runScriptAll: b => {
      const ids = connsFor(manager, b).map(conn => conn.server.id)
      background(scripts.runAll(String(b.name), ids))
      return { started: ids.length }
    },
    saveJob: b => ({ id: jobs.save(b.job) }),
    deleteJob: b => jobs.remove(b.id),
    runJob: b => jobs.runNow(b.id),
    setReconnect: b => manager.setReconnect(b.values),
    setConnReconnect: b => manager.setConnReconnect(b.id, b.values)
  }
}

function startServer ({ owner, manager, scripts, jobs }, { port, host = '127.0.0.1', allowedHosts, secure = false, dataToken }) {
  const COOKIE = cookieName(secure)
  const allowedOrigins = allowedHosts.map(allowed => `${secure ? 'https' : 'http'}://${allowed}`)
  const clients = new Map() // open /events stream -> session token
  const pending = new Set() // changed connection ids
  let flush = null
  const routes = actions({ manager, scripts, jobs })

  const dropEnded = () => {
    for (const [res, token] of clients) {
      if (!owner.session(token)) res.end()
    }
  }

  // Coalesced, and idle with no page open, so walking bots don't cost anything. Each push makes the page fetch
  // 2-3 endpoints: once a second keeps an open tab well under Square Shield's request limit (it blocked at 200 ms).
  const changed = id => {
    if (!clients.size) return
    pending.add(id ?? '')
    flush ??= setTimeout(() => {
      const data = `data: ${JSON.stringify([...pending])}\n\n`
      for (const res of clients.keys()) res.write(data)
      pending.clear()
      flush = null
    }, PUSH_EVERY)
  }
  manager.on('changed', changed)
  scripts.on('changed', () => changed(''))

  setInterval(() => {
    dropEnded()
    for (const res of clients.keys()) res.write(': ping\n\n')
  }, HEARTBEAT).unref()

  const withActions = (conns, view) => ({ ...view, scripts: scripts.actionsOn(conns) })

  const server = http.createServer(async (req, res) => {
    const json = (code, body, headers = {}) => {
      res.writeHead(code, { ...HEADERS, 'Content-Type': 'application/json', ...headers })
      res.end(JSON.stringify(body ?? {}))
    }
    const file = (name, type) => {
      res.writeHead(200, { ...HEADERS, 'Content-Type': type })
      res.end(fs.readFileSync(path.join(PUBLIC, name)))
    }
    if (!isAllowedRequest(req, allowedOrigins)) return json(403, { error: 'Forbidden' })
    const cookie = (`Path=/; HttpOnly; SameSite=Lax${secure ? '; Secure' : ''}`)
    try {
      const url = new URL(req.url, 'http://localhost')
      if (req.method === 'GET' && url.pathname === '/login') return file('login.html', 'text/html; charset=utf-8')
      if (req.method === 'GET' && /^\/cat-(cream|tabby)\.png$/.test(url.pathname)) return file(url.pathname.slice(1), 'image/png')
      // What scripts publish, for mods and other tools: no session, a token of its own. /api/quests is the
      // address the CobbleUtils mod already has.
      const data = /^\/api\/data\/([\w-]{1,40})$/.exec(url.pathname)
      if (req.method === 'GET' && (data || url.pathname === '/api/quests')) {
        const refusal = dataRefusal(req.headers, dataToken)
        if (refusal) return json(401, { error: refusal })
        const found = Object.hasOwn(scripts.published, data?.[1] ?? 'quests') ? scripts.published[data?.[1] ?? 'quests'] : null
        if (!data) return json(200, found?.data ?? NO_QUESTS)
        return found ? json(200, found.data) : json(404, { error: `Nothing published as ${data[1]} yet` })
      }
      if (req.method === 'POST' && url.pathname === '/api/login') {
        const { name, password } = await readJson(req)
        const token = await owner.login(name, password)
        return json(200, {}, { 'Set-Cookie': `${COOKIE}=${token}; Max-Age=${COOKIE_LIFE}; ${cookie}` })
      }

      const token = new RegExp(`(?:^|;\\s*)${COOKIE}=([0-9a-f]+)`).exec(req.headers.cookie ?? '')?.[1]
      if (!owner.session(token)) {
        if (req.method === 'GET' && url.pathname === '/') {
          res.writeHead(302, { ...HEADERS, Location: '/login' })
          return res.end()
        }
        return json(401, { error: 'Log in first' })
      }

      if (req.method === 'GET' && url.pathname === '/') return file('index.html', 'text/html; charset=utf-8')
      if (req.method === 'GET' && url.pathname === '/events') {
        res.writeHead(200, { ...HEADERS, 'Content-Type': 'text/event-stream', 'X-Accel-Buffering': 'no' })
        res.write(`retry: ${RECONNECT_AFTER}\n: connected\n\n`) // the browser's default 3s retry kept a blocked page hammering
        clients.set(res, token)
        return req.on('close', () => {
          clients.delete(res)
          if (!clients.size) manager.releaseControls() // don't keep walking after the page is gone
        })
      }
      if (req.method === 'GET') {
        const id = url.searchParams.get('id')
        const views = {
          '/api/me': () => ({ name: owner.name, ip: manager.outgoingIp }),
          '/api/summary': () => manager.summary(),
          '/api/groups': () => manager.groups().map(group => withActions(connsFor(manager, group), group)),
          '/api/detail': () => withActions([manager.conn(id)], manager.detail(id)),
          '/api/maps': () => manager.maps(id),
          '/api/scripts': () => scripts.list(),
          '/api/jobs': () => jobs.view(),
          '/api/settings': () => ({
            reconnect: manager.config.reconnect,
            defaults: RECONNECT,
            conns: [...manager.conns.values()].map(conn => ({ id: conn.server.id, name: conn.account.name, address: manager.addressOf(conn), reconnect: conn.server.reconnect ?? {} })),
            published: Object.entries(scripts.published).map(([name, { at }]) => ({ name, at })),
            dataToken: !dataRefusal({ authorization: `Bearer ${dataToken?.trim()}` }, dataToken)
          })
        }
        if (Object.hasOwn(views, url.pathname)) return json(200, views[url.pathname]())
      }
      if (req.method === 'POST' && url.pathname === '/api/logout') {
        owner.logout(token)
        dropEnded()
        return json(200, {}, { 'Set-Cookie': `${COOKIE}=; Max-Age=0; ${cookie}` })
      }
      if (req.method === 'POST' && url.pathname === '/api/password') {
        const { current, next } = await readJson(req)
        await owner.changePassword(current, next)
        dropEnded()
        return json(200)
      }
      const match = /^\/api\/action\/(\w+)$/.exec(url.pathname)
      if (req.method === 'POST' && match && Object.hasOwn(routes, match[1])) return json(200, await routes[match[1]](await readJson(req)))
      json(404, { error: 'Not found' })
    } catch (err) {
      json(err.status ?? 400, { error: err.message })
    }
  })
  server.listen(port, host)
  return server
}

module.exports = { startServer, isAllowedRequest, dataRefusal }
