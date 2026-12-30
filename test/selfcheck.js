// Run with: node test/selfcheck.js
// Uses a local fake 1.21.11 server and a temp folder. Needs no Microsoft account or real server.
const assert = require('assert')
const crypto = require('crypto')
const net = require('net')
const fs = require('fs')
const os = require('os')
const path = require('path')
const mc = require('minecraft-protocol')
const nbt = require('prismarine-nbt')
const { computeChatChecksum } = require('minecraft-protocol/src/datatypes/checksums')
const { Manager, VERSION, RECONNECT, belowShown, blocksReconnect, cleanReconnect, isRateLimited, fillAmounts, parseSteps, chatClicks, chatLine, plainCaps, toSignedByte, windowChecksum, isNetworkError, nextDelay, parseAddress, toText } = require('../src/bots')
const { isAllowedRequest, startServer, dataRefusal } = require('../src/server')
const { createTokenStore } = require('../src/tokenCache')
const { Scripts, compile } = require('../src/scripts')
const { Jobs, cleanSchedule, lastDue, nextDue } = require('../src/jobs')
const { Owner } = require('../src/owner')
const { migrate, buttonsScript } = require('../src/migrate')
const { postWebhook } = require('../src/webhook')

const PORT = 25598
const WEB_PORT = 25597
const TOKEN_KEY = 'a-test-key-with-at-least-32-characters'
const SHIPPED = path.join(__dirname, '..', 'scripts')
const shipped = name => compile(name, fs.readFileSync(path.join(SHIPPED, name + '.js'), 'utf8'))
const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
async function until (what, test, ms = 15000) {
  const end = Date.now() + ms
  while (Date.now() < end) {
    if (test()) return
    await wait(50)
  }
  throw new Error('Timed out waiting for: ' + what)
}
const noTokens = { factory: () => { throw new Error('unused') }, remove: async () => {} }

function app (dataDir, options = {}) {
  const manager = new Manager({ dataDir, tokens: noTokens, ...options })
  const scripts = new Scripts(manager, { dir: path.join(dataDir, 'scripts'), shippedDir: SHIPPED, publishedFile: path.join(dataDir, 'published.json') })
  scripts.load()
  return { manager, scripts, jobs: new Jobs(manager, scripts) }
}

function checksumOrder () {
  const sig = n => ({ signature: Buffer.from([n, n + 1, n + 2]) })
  const [a, b, c, d] = [sig(1), sig(40), sig(90), sig(200)]
  const wrapped = Object.assign([d, b, c], { capacity: 3, offset: 1 }) // d overwrote a: oldest is b
  assert.equal(windowChecksum(wrapped), computeChatChecksum([b, c, d]))
  assert.notEqual(computeChatChecksum([d, b, c]), computeChatChecksum([b, c, d]), 'test needs an order-sensitive case')
  const notFull = Object.assign([a, b], { capacity: 20, offset: 2 })
  assert.equal(windowChecksum(notFull), computeChatChecksum([a, b]))
  const empty = Object.assign([], { capacity: 20, offset: 0 })
  assert.equal(windowChecksum(empty), 1)
}

function signedCommandChecksum () {
  const serializer = mc.createSerializer({ state: 'play', version: VERSION, isServer: false })
  for (const checksum of [0, 127, 128, 187, 255]) {
    const signed = toSignedByte(checksum)
    assert(signed >= -128 && signed <= 127)
    const buffer = serializer.createPacketBuffer({
      name: 'chat_command_signed',
      params: { command: 'r hi', timestamp: 0n, salt: 0n, argumentSignatures: [], messageCount: 0, acknowledged: Buffer.alloc(3), checksum: signed }
    })
    assert.equal(buffer.at(-1), checksum, 'same byte on the wire')
  }
}

function rules () {
  const ChatMessage = require('prismarine-chat')(VERSION)
  const clicky = ChatMessage.fromNotch(JSON.stringify({ text: 'Duel from Bob ', extra: [
    { text: '[ACCEPT]', click_event: { action: 'run_command', command: '/duel accept Bob' } }, // 1.21.5+ shape
    { text: ' or ' },
    { text: '[SITE]', clickEvent: { action: 'open_url', value: 'https://example.com' } }, // older shape
    { text: '[X]', click_event: { action: 'change_page', page: 2 } }] })) // not something chat can do
  assert.deepEqual(chatClicks(clicky), [
    { label: '[ACCEPT]', action: 'run_command', value: '/duel accept Bob' },
    { label: '[SITE]', action: 'open_url', value: 'https://example.com' }])
  assert.deepEqual(chatClicks(ChatMessage.fromNotch('"plain"')), [])
  const says = (text, unsigned) => ({ toString: () => text, unsigned: unsigned && { toString: () => unsigned } })
  assert.equal(chatLine(says('hi', '[VIP] Bob » hi'), 'Bob'), '[VIP] Bob » hi', 'full line wins')
  assert.equal(chatLine(says('hi'), 'Bob'), 'Bob: hi', 'name added when missing')
  assert.equal(chatLine(says('<Bob> hi'), 'Bob'), '<Bob> hi', 'name not doubled')
  assert.equal(chatLine(says('Server restarting'), null), 'Server restarting', 'system line')
  assert.equal(nextDelay(5000), 10000)
  assert.equal(nextDelay(300000), 300000)
  assert.equal(nextDelay(5000, { multiplier: 3, maxDelay: 12000 }), 12000, 'its own multiplier and cap')
  assert(blocksReconnect('You logged in from another location'))
  assert(blocksReconnect('{"translate":"multiplayer.disconnect.duplicate_login"}'))
  assert(blocksReconnect('ʏᴏᴜ ᴀʀᴇ ʙᴀɴɴᴇᴅ'), 'small caps text')
  assert(!blocksReconnect('Server restarting'))
  assert(isRateLimited('429  {"path":"/authentication/login_with_xbox"}'))
  assert(isRateLimited('Failed to verify username! Status code: 429'))
  assert(!isRateLimited('401 Unauthorized '))
  assert(blocksReconnect('Whitelist only', ['whitelist']), 'own stop words')
  assert.deepEqual(cleanReconnect({ firstDelay: '2000', maxDelay: null, stopWords: 'Banned\n kicked , ' }), { firstDelay: 2000, stopWords: ['banned', 'kicked'] })
  assert.throws(() => cleanReconnect({ firstDelay: 5 }), /between/)
  assert.throws(() => cleanReconnect({ multiplier: 'x' }), /between/)
  assert.throws(() => cleanReconnect({ __proto__: 1, nope: 1 }), /Unknown/)
  assert.equal(RECONNECT.quietLimit, 60000)
  assert(isNetworkError({ code: 'ECONNREFUSED' }))
  assert(isNetworkError({ cause: { code: 'ENOTFOUND' } }))
  assert(!isNetworkError(new Error('Forbidden')))
  assert.deepEqual(parseAddress('Play.Example.com'), { host: 'play.example.com', port: 25565 })
  assert.deepEqual(parseAddress('a.b:1234'), { host: 'a.b', port: 1234 })
  for (const bad of ['', 'a b', 'a:99999', 'a:b', 'http://a']) assert.throws(() => parseAddress(bad), bad)
}

function stepRules () {
  const sidebar = { title: 'FARMING', lines: ['┃ ᴘᴜʀꜱᴇ 50.00k · 637', '┃ ꜱʜᴀʀᴅꜱ 401 (04:45)', '┃ ᴄᴏʙʙʟᴇ ⓒ11', '┃ ᴛᴏᴋᴇɴꜱ 0', 'play.cobblestone.gg'].map(text => ({ text, number: '' })) }
  const fill = text => fillAmounts(text, sidebar).command
  assert.equal(fill('/paygems {purse.2} p'), '/paygems 637 p')
  assert.equal(fill('/pay {purse} p'), '/pay 49.99k p', 'rounded value goes one step down')
  assert.equal(fill('/payshards {shards} p'), '/payshards 401 p', 'a timer after the number is ignored')
  assert.equal(fill('/paycobble {COBBLE} p'), '/paycobble 11 p', 'symbol before the number')
  assert(fillAmounts('{tokens}', sidebar).nothing)
  assert.throws(() => fill('{gems}'), /not on the scoreboard/)
  assert.throws(() => fill('{purse.3}'), /not on the scoreboard/)
  assert.throws(() => fillAmounts('{purse}', null), /not on the scoreboard/)
  for (const [shown, sent] of [['2.8k', '2.7k'], ['1k', '0.9k'], ['2k', '1k'], ['1,234', '1234'], ['80', '80']]) {
    const [, digits, suffix] = /([\d.,]+)([a-z]*)/.exec(shown)
    assert.equal(belowShown([shown, digits, suffix]), sent)
  }
  assert.deepEqual(parseSteps('/rewards\n\nclick 2 minecraft:chest_minecart\nclick all diamond\nclose').map(s => s.type), ['send', 'click', 'clickAll', 'close'])
  assert.throws(() => parseSteps('click diamond'), /click <slot>/)
  assert.throws(() => parseSteps('  \n'), /Nothing to run/)

  // The shipped scripts' rules, with the same real scoreboards as before.
  const where = shipped('where')
  const board = (title, ...lines) => ({ title, lines: lines.map(text => ({ text, number: '' })) })
  const name = sb => where.serverName(sb, where.options({ nicknames: 'cobblestone=Cobble', hosting: 'minehut, aternos, minefort', lobby: 'minehut' }), plainCaps)
  assert.equal(name(sidebar), 'Cobble', 'the real Cobblestone board')
  assert.equal(name(board('MINEHUT', 'Type /link to', 'link your account.', 'Players: 5448')), 'Minehut')
  assert.equal(name(board('ᴍɪɴᴇʜᴜᴛ')), 'Minehut', 'small caps')
  assert.equal(name(board('Hi', 'ᴘʟᴀʏ.ᴇxᴀᴍᴘʟᴇ.ɴᴇᴛ')), 'Example', 'small caps address')
  assert.equal(name(board('Hi', 'techmines.minehut.gg')), 'Techmines', 'a server on a hosting domain')
  assert.equal(name(board('Hi', 'play.minehut.gg')), 'Minehut', 'the host itself')
  assert.equal(name(board('Hi', 'discord.gg', 'mc.foo.com')), 'Foo')
  assert.equal(name(board('Hi', 'mc.foo.com', 'discord.gg')), 'Foo', 'a link is not the server')
  assert.equal(name(board('SKYWARS', 'Level 1.5x', 'Money 7.90k')), 'SKYWARS', 'numbers are not addresses')
  assert.equal(name(null), '')
  const { showsAddress } = shipped('address-check')
  assert(showsAddress(sidebar, 'play.cobblestone.gg', plainCaps))
  assert(!showsAddress(sidebar, 'lobby.minehut.gg', plainCaps))
  assert(!showsAddress(null, 'play.cobblestone.gg', plainCaps))
}

// The "caiu" alert: out for the set minutes in a row, once, then "voltou"; stopping with the button never posts.
function offlineChecks () {
  const { offlineStep, offlineMessage } = shipped('offline-alert')
  const DOWN = 3 * 60000
  let state = {}
  const step = (wanted, up, at) => { const r = offlineStep(state, { wanted, up }, at, DOWN); state = r.state; return r.post }
  assert.equal(step(true, true, 0), null, 'online')
  assert.equal(step(true, false, 1000), null, 'just dropped')
  assert.equal(step(true, false, 1000 + DOWN - 1), null, 'not 3 minutes yet')
  assert.deepEqual(step(true, false, 1000 + DOWN), { kind: 'down' }, '3 minutes out')
  assert.equal(step(true, false, 1000 + DOWN + 60000), null, 'posted once')
  assert.deepEqual(step(true, true, 1000 + 12 * 60000), { kind: 'back', downFor: 12 * 60000 }, 'back online')
  assert.equal(step(true, true, 13 * 60000), null, 'nothing while up')
  assert.equal(step(true, false, 14 * 60000), null)
  assert.equal(step(true, true, 15 * 60000), null, 'a 1-minute blip posts nothing')
  step(true, false, 16 * 60000)
  assert.equal(step(false, false, 16 * 60000 + DOWN), null, 'disconnected with the button')
  assert.equal(step(true, false, 16 * 60000 + DOWN + 1000), null, 'the minutes start again after the button')
  assert.match(offlineMessage({ kind: 'down' }, 'parmegio', 'cobblestone.minehut.gg', 'Kicked: Server restarting', DOWN).content, /parmegio.*cobblestone\.minehut\.gg há 3 min.*Server restarting/)
  assert.match(offlineMessage({ kind: 'back', downFor: 12 * 60000 }, 'parmegio', 'cobblestone.minehut.gg', '', DOWN).content, /voltou.*12 min/)
}

function requestChecks () {
  const req = (method, headers) => ({ method, headers })
  const hosts = ['https://afk.example.com']
  const json = 'application/json'
  const origin = 'https://afk.example.com'
  const secret = 'q'.repeat(40)
  assert.equal(dataRefusal({ authorization: `Bearer ${secret}` }, secret), null, 'data token')
  assert.equal(dataRefusal({ 'x-quests-token': secret }, `${secret}\n`), null, 'the old header, env value with a newline')
  assert.equal(dataRefusal({ 'x-data-token': secret }, secret), null)
  assert.equal(dataRefusal({ authorization: `Bearer ${secret}x` }, secret), 'Wrong token')
  assert.equal(dataRefusal({}, secret), 'No token reached the server')
  assert.match(dataRefusal({ authorization: 'Bearer short' }, 'short'), /not set/, 'a short token turns the data API off')
  assert.match(dataRefusal({ authorization: 'Bearer x' }, undefined), /not set/)
  assert(isAllowedRequest(req('GET', {}), hosts))
  assert(isAllowedRequest(req('POST', { origin, 'content-type': json }), hosts))
  assert(!isAllowedRequest(req('POST', { origin: 'https://evil.com', 'content-type': json }), hosts), 'other website')
  assert(!isAllowedRequest(req('POST', { origin: 'https://afk.example.com.evil.com', 'content-type': json }), hosts), 'lookalike website')
  assert(!isAllowedRequest(req('POST', { origin: 'http://afk.example.com', 'content-type': json }), hosts), 'plain http')
  assert(!isAllowedRequest(req('POST', { 'content-type': json }), hosts), 'no origin')
  assert(!isAllowedRequest(req('POST', { origin, 'content-type': 'text/plain' }), hosts), 'form post')
}

function jobRules () {
  const M = 60000
  const every = cleanSchedule({ type: 'every', minutes: '30' })
  assert.equal(lastDue(every, 1000 + 29 * M, 1000), null, 'not yet')
  assert.equal(lastDue(every, 1000 + 61 * M, 1000), 1000 + 60 * M, 'two missed runs make one, the newest')
  assert.equal(nextDue(every, 1000 + 61 * M, 1000 + 60 * M), 1000 + 90 * M)
  // Brasília is UTC-3: 08:00 there is 11:00 UTC.
  const daily = cleanSchedule({ type: 'daily', times: '20:30, 08:00', days: [] })
  assert.deepEqual(daily.times, ['08:00', '20:30'])
  const utc = (d, h, m = 0) => Date.UTC(2026, 10, d, h, m)
  assert.equal(lastDue(daily, utc(16, 12), utc(16, 0)), utc(16, 11), '08:00 today')
  assert.equal(lastDue(daily, utc(16, 10, 59), utc(16, 0)), null, '07:59, and yesterday 20:30 was before since')
  assert.equal(lastDue(daily, utc(17, 2), utc(16, 12)), utc(16, 23, 30), '20:30 Brasília is 23:30 UTC')
  assert.equal(lastDue(daily, utc(20, 2), utc(16, 12)), utc(19, 23, 30), 'days missed: only the newest')
  assert.equal(nextDue(daily, utc(16, 12), utc(16, 11)), utc(16, 23, 30))
  const weekday = new Date(utc(18, 0)).getUTCDay()
  const oneDay = cleanSchedule({ type: 'daily', times: ['08:00'], days: [weekday] })
  assert.equal(nextDue(oneDay, utc(16, 12), 0), utc(18, 11), 'only on its weekday')
  assert.equal(lastDue(oneDay, utc(17, 12), utc(16, 0)), null, 'not on other days')
  assert.equal(lastDue(cleanSchedule({ type: 'daily', times: ['00:00'] }), utc(16, 3, 1), utc(16, 0)), utc(16, 3), 'midnight Brasília')
  assert.deepEqual(cleanSchedule({ type: 'daily', times: ['08:00'], days: [0, 1, 2, 3, 4, 5, 6] }).days, [], 'all days: every day')
  const once = cleanSchedule({ type: 'once', at: 5000 })
  assert.equal(lastDue(once, 6000, 0), 5000)
  assert.equal(lastDue(once, 6000, 5000), null, 'once only')
  assert.equal(nextDue(once, 6000, 0), null)
  for (const bad of [{ type: 'every', minutes: 0 }, { type: 'every', minutes: 1.5 }, { type: 'daily', times: '25:00' }, { type: 'daily', times: '' }, { type: 'daily', times: '08:00', days: [7] }, { type: 'once', at: 0 }, { type: 'cron' }, null]) {
    assert.throws(() => cleanSchedule(bad), JSON.stringify(bad))
  }
}

async function tokens (dir) {
  const store = createTokenStore(dir, TOKEN_KEY)
  const cache = store.factory({ username: 'acct', cacheName: 'live' })
  assert.deepEqual(await cache.getCached(), {})
  await cache.setCachedPartial({ secret: 'super-secret-token' })
  const [file] = fs.readdirSync(dir)
  assert(!Buffer.from(fs.readFileSync(path.join(dir, file), 'utf8'), 'base64').includes('super-secret-token'), 'token stored in plain text')
  const fresh = createTokenStore(dir, TOKEN_KEY).factory({ username: 'acct', cacheName: 'live' })
  assert.deepEqual(await fresh.getCached(), { secret: 'super-secret-token' })
  const wrongKey = createTokenStore(dir, TOKEN_KEY + 'x').factory({ username: 'acct', cacheName: 'live' })
  assert.deepEqual(await wrongKey.getCached(), {}, 'another key reads nothing')
  await store.remove('acct')
  assert.equal(fs.readdirSync(dir).length, 0)
}

async function webhookEdits () {
  const http = require('http')
  const seen = []
  const discord = http.createServer((req, res) => {
    seen.push(`${req.method} ${req.url}`)
    req.resume()
    req.on('end', () => {
      if (req.url.endsWith('/gone')) return res.writeHead(404).end()
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ id: req.method === 'POST' ? 'new1' : 'kept' }))
    })
  })
  await new Promise(resolve => discord.listen(25596, '127.0.0.1', resolve))
  const url = 'http://127.0.0.1:25596/api/webhooks/1/abc'
  try {
    assert.equal(await postWebhook(url, null, null, { content: 'x' }), 'new1')
    assert.equal(await postWebhook(url, Buffer.from('png'), 'a.png', {}, 'm9'), 'kept')
    assert.equal(await postWebhook(url, null, null, { content: 'x' }, 'gone'), 'new1', 'deleted on Discord: posted again')
    // What ctx.webhook calls: with no test hook, the real poster (a shadowed name once made it undefined).
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'afkclient-hook-'))
    const real = new Manager({ dataDir, tokens: {} })
    real.shutdown()
    assert.equal(await real.sendWebhook(url, null, null, { content: 'x' }), 'new1', 'a Manager without the test hook posts for real')
    fs.rmSync(dataDir, { recursive: true, force: true })
    assert.deepEqual(seen, ['POST /api/webhooks/1/abc?wait=true', 'PATCH /api/webhooks/1/abc/messages/m9', 'PATCH /api/webhooks/1/abc/messages/gone', 'POST /api/webhooks/1/abc?wait=true', 'POST /api/webhooks/1/abc?wait=true'])
  } finally {
    discord.close()
  }
}

// The multi-user data of the live site, as it was on 2026-11-15, becomes one owner's.
async function migration (dataDir) {
  const hook = 'https://discord.com/api/webhooks/1/default'
  const salt = 'oldsalt'
  const hash = crypto.scryptSync('boss-password', salt, 64, { N: 2 ** 14 }).toString('hex')
  const users = [{ id: 'u-ann', name: 'ann', admin: false, maxAccounts: 2, salt: 's', hash: '00' }, { id: 'u-boss', name: 'boss', admin: true, maxAccounts: 5, salt, hash }]
  const user = (id, config, tokenOf) => {
    fs.mkdirSync(path.join(dataDir, 'users', id, 'tokens'), { recursive: true })
    fs.writeFileSync(path.join(dataDir, 'users', id, 'config.json'), JSON.stringify(config))
    for (const accountId of tokenOf) {
      const prefix = crypto.createHash('sha256').update(accountId).digest('hex').slice(0, 32)
      fs.writeFileSync(path.join(dataDir, 'users', id, 'tokens', `${prefix}_live.dat`), `token of ${accountId} from ${id}`)
    }
  }
  const guild = { track: true, trackWebhook: 'https://discord.com/api/webhooks/1/q', roleId: '4242424242', ranking: true, rankingWebhook: 'https://discord.com/api/webhooks/1/r', offlineWebhook: hook, announced: 123, rankedAt: { a: 1 }, rankingMessage: 'm7', lastSlot: 'x' }
  user('u-boss', {
    accounts: [{ id: 'acc-p', name: 'p4rme', uuid: 'uuid-p', servers: [{ id: 's1', host: 'a.gg', port: 25565, autoConnect: true, guild }, { id: 's2', host: 'b.gg', port: 25566, autoConnect: false, guild: { offlineWebhook: '' } }] }],
    servers: { 'a.gg:25565': { buttons: [{ label: 'Daily', steps: '/daily' }, { label: 'Pay', steps: '/pay {purse} main' }], checkAddress: true, lobbyCommand: '/join a' }, 'b.gg:25566': { buttons: [], checkAddress: false } }
  }, ['acc-p'])
  user('u-ann', {
    accounts: [{ id: 'acc-a', name: 'ann1', uuid: 'uuid-a', servers: [{ id: 's3', host: 'a.gg', port: 25565, autoConnect: true }] }, { id: 'acc-dup', name: 'p4rme', uuid: 'uuid-p', servers: [] }],
    servers: { 'a.gg:25565': { buttons: [{ label: 'Ann', steps: '/ann' }], lobbyCommand: '/join ann' } }
  }, ['acc-a', 'acc-dup'])
  fs.writeFileSync(path.join(dataDir, 'users.json'), JSON.stringify(users))

  assert.match(migrate(dataDir, { offlineWebhook: hook }), /2 users.*2 accounts, 3 connections.*buttons-a-gg/)
  assert.equal(migrate(dataDir, { offlineWebhook: hook }), null, 'only once')
  assert(fs.existsSync(path.join(dataDir, 'users.json.migrated')) && fs.existsSync(path.join(dataDir, 'users.migrated', 'u-ann', 'config.json')), 'the old files kept, renamed')
  const config = JSON.parse(fs.readFileSync(path.join(dataDir, 'config.json'), 'utf8'))
  assert.deepEqual(config.accounts.map(a => a.name), ['p4rme', 'ann1'], 'the owner first, a Minecraft account once')
  assert.equal(config.accounts[0].servers[0].guild, undefined, 'guild settings moved to the script')
  assert.deepEqual(fs.readdirSync(path.join(dataDir, 'tokens')).map(f => fs.readFileSync(path.join(dataDir, 'tokens', f), 'utf8')).sort(), ['token of acc-a from u-ann', 'token of acc-p from u-boss'], 'saved logins kept, the duplicate left out')
  assert.equal(config.jobs.length, 1)
  assert.deepEqual([config.jobs[0].action, config.jobs[0].conns, config.jobs[0].schedule.times.length], ['Guild ranking', ['s1'], 8])

  // Loaded as the app does: the settings reach the scripts.
  const { manager, scripts } = app(dataDir)
  const owner = await Owner.open({ dataDir })
  assert(await owner.login('boss', 'boss-password'), 'the admin\'s password is the login')
  assert.equal(scripts.settingsFor('minehut-lobby', 's1').command, '/join a', 'the owner\'s lobby command')
  assert.equal(scripts.settingsFor('minehut-lobby', 's3').command, '/join a', 'per address before: every account there')
  assert.deepEqual([scripts.settingsFor('offline-alert', 's1').webhook, scripts.settingsFor('offline-alert', 's2').webhook], [hook, ''], 'a cleared alert stays off')
  assert.deepEqual(scripts.settingsFor('guild', 's1'), { track: true, questsWebhook: guild.trackWebhook, roleId: '4242424242', rankingWebhook: guild.rankingWebhook })
  assert.deepEqual(scripts.storeFor('guild', 's1').rankedAt, { a: 1 }, 'what the guild saved')
  assert.deepEqual(scripts.instancesOf('guild').map(i => i.conn.server.id), ['s1'])
  assert.deepEqual(scripts.instancesOf('address-check').map(i => i.conn.server.id).sort(), ['s1', 's3'], 'checkAddress was per address')
  assert.deepEqual(scripts.actions('buttons-a-gg'), ['Daily', 'Pay'], 'the owner\'s buttons')
  assert.deepEqual(scripts.instancesOf('buttons-a-gg').map(i => i.conn.server.id).sort(), ['s1', 's3'])
  assert.equal(scripts.instancesOf('captcha').length, 3)
  manager.shutdown()
}

// The site: one login, the pages' endpoints, scripts and jobs from the page, the data API.
async function site (dataDir) {
  await assert.rejects(Owner.open({ dataDir }), /ADMIN_USER/, 'first start needs the login')
  await assert.rejects(Owner.open({ dataDir, adminName: 'boss', adminPassword: 'short' }), /password/)
  const owner = await Owner.open({ dataDir, adminName: 'Boss', adminPassword: 'boss-password' })
  const uuids = ['uuid-1', 'uuid-2', 'uuid-1']
  class FakeFlow {
    getMinecraftJavaToken () {
      const id = uuids.shift()
      return Promise.resolve({ profile: { id, name: 'Player' + id.slice(-1) } })
    }
  }
  const { manager, scripts, jobs } = app(dataDir, { flow: FakeFlow })
  manager.outgoingIp = '203.0.113.5'
  const host = `127.0.0.1:${WEB_PORT}`
  const dataToken = 'd'.repeat(40)
  const server = startServer({ owner, manager, scripts, jobs }, { port: WEB_PORT, allowedHosts: [host], dataToken })
  await new Promise(resolve => server.on('listening', resolve))

  const call = async (method, url, cookie, body, headers = {}) => {
    const all = { ...(cookie ? { cookie } : {}), ...(method === 'POST' ? { origin: `http://${host}`, 'content-type': 'application/json' } : {}), ...headers }
    const res = await fetch(`http://${host}${url}`, { method, headers: all, redirect: 'manual', body: method === 'POST' ? JSON.stringify(body ?? {}) : undefined })
    const text = await res.text()
    let data = text
    try { data = JSON.parse(text) } catch {}
    return { status: res.status, data, cookie: res.headers.get('set-cookie')?.split(';')[0], setCookie: res.headers.get('set-cookie') }
  }
  const login = async (name, password) => (await call('POST', '/api/login', null, { name, password })).cookie

  // Nothing but the login page without a session.
  assert.equal((await call('GET', '/')).status, 302)
  assert.equal((await call('GET', '/login')).status, 200)
  for (const url of ['/api/summary', '/api/groups', '/api/scripts', '/api/jobs', '/api/settings', '/events', '/api/detail?id=x', '/api/me']) assert.equal((await call('GET', url)).status, 401, url)
  assert.equal((await call('POST', '/api/action/addAccount')).status, 401)
  assert.equal((await call('POST', '/api/action/saveScript', null, { name: 'x', source: '' })).status, 401, 'no code from outside')
  assert.equal((await call('POST', '/api/login', null, { name: 'boss', password: 'wrong-password' })).status, 401)
  assert.equal((await call('POST', '/api/login', null, { name: 'nobody', password: 'boss-password' })).status, 401, 'the name counts')
  assert.equal((await fetch(`http://${host}/api/login`, { method: 'POST', headers: { origin: 'https://evil.com', 'content-type': 'application/json' }, body: '{}' })).status, 403)

  const boss = await login('BOSS', 'boss-password')
  assert(boss, 'names ignore case')
  const signed = await call('POST', '/api/login', null, { name: 'boss', password: 'boss-password' })
  assert(/HttpOnly/.test(signed.setCookie) && /SameSite=Lax/.test(signed.setCookie))
  assert.deepEqual((await call('GET', '/api/me', boss)).data, { name: 'boss', ip: '203.0.113.5' })
  assert(!fs.readFileSync(path.join(dataDir, 'owner.json'), 'utf8').includes('boss-password'), 'password stored in plain text')
  for (const gone of ['createUser', 'setUserMax', 'setUserPassword', 'removeUser', 'quit']) assert.equal((await call('POST', '/api/action/' + gone, boss)).status, 404, gone)
  assert.equal((await call('GET', '/api/users', boss)).status, 404)

  // Old hashes keep working and get replaced at login.
  const oldHash = crypto.scryptSync('boss-password', 'oldsalt', 64).toString('hex')
  Object.assign(owner.saved, { salt: 'oldsalt', hash: oldHash })
  delete owner.saved.cost
  assert(await login('boss', 'boss-password'), 'old hash accepted')
  assert(owner.saved.cost > 16384 && owner.saved.hash !== oldHash, 'old hash replaced')

  // Accounts: one Minecraft account once.
  const summary = async () => (await call('GET', '/api/summary', boss)).data
  const add = async () => { const r = await call('POST', '/api/action/addAccount', boss); await wait(50); return r }
  assert.equal((await add()).status, 200)
  assert.equal((await add()).status, 200)
  await add()
  assert.match((await summary()).signIn.error, /already added/)
  assert.deepEqual((await summary()).accounts.map(a => a.name), ['Player1', 'Player2'])
  const accountId = (await summary()).accounts[0].id
  assert.equal((await call('POST', '/api/action/addServer', boss, { accountId, address: 'shared.example.com', autoConnect: false })).status, 200)
  for (let i = 0; i < 9; i++) assert.equal((await call('POST', '/api/action/addServer', boss, { accountId, address: `s${i}.example.com` })).status, 200)
  assert.match((await call('POST', '/api/action/addServer', boss, { accountId, address: 'one-more.example.com' })).data.error, /10 servers/)
  const connId = (await summary()).accounts[0].servers[0].id
  assert.equal((await call('GET', '/api/detail?id=' + connId, boss)).status, 200)
  assert.deepEqual((await call('GET', '/api/detail?id=' + connId, boss)).data.scripts, [], 'no script with actions there yet')
  assert.equal((await call('GET', '/api/detail?id=nope', boss)).status, 400)

  // Scripts from the page: a broken one is refused whole, names and keys are only names.
  assert.match((await call('POST', '/api/action/saveScript', boss, { name: 'bad', source: 'module.exports = {' })).data.error, /Unexpected|end of input/)
  assert.match((await call('POST', '/api/action/saveScript', boss, { name: 'bad', source: 'module.exports = { onJoin: 5 }' })).data.error, /onJoin must be a function/)
  assert.match((await call('POST', '/api/action/saveScript', boss, { name: 'bad', source: 'throw new Error("at load")' })).data.error, /Line 1: at load/)
  for (const bad of ['__proto__', '../x', 'Upper', '']) assert.match((await call('POST', '/api/action/saveScript', boss, { name: bad, source: '' })).data.error, /script name/, bad)
  const source = "module.exports = { settings: { n: { type: 'number', default: 2 } }, defaultTargets: { addresses: ['shared.example.com:25565'] }, actions: { Hi: ctx => 'hi ' + ctx.settings.n } }"
  assert.equal((await call('POST', '/api/action/saveScript', boss, { name: 'hello', source })).status, 200)
  assert(fs.existsSync(path.join(dataDir, 'scripts', 'hello.js')))
  const listed = (await call('GET', '/api/scripts', boss)).data.find(s => s.name === 'hello')
  assert.deepEqual([listed.actions, listed.values, listed.running.map(r => r.id)], [['Hi'], { n: 2 }, [connId]], 'its default target and settings')
  assert.deepEqual((await call('GET', '/api/detail?id=' + connId, boss)).data.scripts, [{ script: 'hello', actions: ['Hi'] }])
  assert.match((await call('POST', '/api/action/setScriptSettings', boss, { name: 'hello', values: { nope: 1 } })).data.error, /no setting nope/)
  assert.match((await call('POST', '/api/action/setScriptSettings', boss, { name: 'hello', values: { n: 'x' } })).data.error, /number/)
  assert.equal((await call('POST', '/api/action/setScriptOverride', boss, { name: 'hello', id: connId, values: { n: 7 } })).status, 200)
  assert.equal(scripts.settingsFor('hello', connId).n, 7)
  assert.match((await call('POST', '/api/action/setScriptOverride', boss, { name: 'hello', id: 'nope', values: {} })).data.error, /Unknown connection/)
  assert.match((await call('POST', '/api/action/setScriptTargets', boss, { name: '__proto__', targets: {} })).data.error, /Unknown script/)
  assert.match((await call('POST', '/api/action/runAction', boss, { name: 'hello', action: 'Hi', address: 'nowhere:1' })).data.error, /Unknown server/)
  assert.match((await call('POST', '/api/action/runAction', boss, { name: 'hello', action: 'constructor', id: connId })).data.error, /no action/)
  assert.deepEqual((await call('POST', '/api/action/runAction', boss, { name: 'hello', action: 'Hi', id: connId })).data, { started: 1 })
  await until('not ready reported', () => manager.conn(connId).result === 'Hi: Not ready: offline')
  assert.equal(({}).n, undefined, 'nothing added to every object')

  // Jobs from the page.
  assert.match((await call('POST', '/api/action/saveJob', boss, { job: { name: 'J', script: 'hello', action: 'Hi', schedule: { type: 'daily', times: 'soon' } } })).data.error, /Daily/)
  assert.match((await call('POST', '/api/action/saveJob', boss, { job: { name: 'J', script: 'hello', action: 'Nope', schedule: { type: 'every', minutes: 5 } } })).data.error, /no action/)
  assert.equal((await call('POST', '/api/action/saveJob', boss, { job: { name: 'J', script: 'hello', action: 'Hi', schedule: { type: 'every', minutes: 5 } } })).status, 200)
  const [job] = (await call('GET', '/api/jobs', boss)).data
  assert.equal(job.next - job.createdAt, 5 * 60000)
  assert.equal((await call('POST', '/api/action/deleteScript', boss, { name: 'hello' })).status, 200)
  assert.deepEqual((await call('GET', '/api/jobs', boss)).data, [], 'its jobs went with it')

  // Reconnect settings.
  assert.match((await call('POST', '/api/action/setReconnect', boss, { values: { firstDelay: 1 } })).data.error, /between/)
  assert.equal((await call('POST', '/api/action/setReconnect', boss, { values: { firstDelay: 10000, stopWords: 'banned' } })).status, 200)
  assert.equal((await call('POST', '/api/action/setConnReconnect', boss, { id: connId, values: { firstDelay: 2000 } })).status, 200)
  assert.deepEqual([manager.timing(manager.conn(connId)).firstDelay, manager.timing(manager.conn(connId)).stopWords], [2000, ['banned']], 'the connection\'s own, then everyone\'s')
  const settings = (await call('GET', '/api/settings', boss)).data
  assert.deepEqual([settings.reconnect.firstDelay, settings.defaults.firstDelay, settings.dataToken], [10000, 5000, true])

  // What scripts publish: a token of its own, and /api/quests as the mod knows it.
  const bearer = { authorization: `Bearer ${dataToken}` }
  assert.match((await call('GET', '/api/data/quests', null)).data.error, /No token/)
  assert.equal((await call('GET', '/api/data/quests', boss)).status, 401, 'a session is not the token')
  assert.equal((await call('GET', '/api/data/quests', null, null, bearer)).status, 404)
  assert.deepEqual((await call('GET', '/api/quests', null, null, bearer)).data, { endsAt: null, readAt: null, quests: [] }, 'what the mod expects before any read')
  assert.equal((await call('GET', '/api/data/__proto__', null, null, bearer)).status, 404)
  scripts.publish('quests', { endsAt: 5, readAt: 4, quests: [{ name: 'Q', task: 'T', done: false }] })
  assert.deepEqual((await call('GET', '/api/quests', null, null, { 'x-quests-token': dataToken })).data.quests, [{ name: 'Q', task: 'T', done: false }])
  assert.equal((await call('GET', '/api/data/quests', null, null, bearer)).data.endsAt, 5)
  assert.throws(() => scripts.publish('../x', 1), /published name/)
  assert(JSON.parse(fs.readFileSync(path.join(dataDir, 'published.json'), 'utf8')).quests, 'kept across restarts')

  // Passwords: the old one and its sessions stop working; ADMIN_PASSWORD still gets in.
  assert.match((await call('POST', '/api/password', boss, { current: 'wrong-password', next: 'boss-password-2' })).data.error, /current password/)
  assert.match((await call('POST', '/api/password', boss, { current: 'boss-password', next: 'short' })).data.error, /password/)
  assert.equal((await call('POST', '/api/password', boss, { current: 'boss-password', next: 'boss-password-2' })).status, 200)
  assert.equal((await call('GET', '/api/me', boss)).status, 401)
  const again = await Owner.open({ dataDir, adminName: 'boss', adminPassword: 'boss-password' })
  assert(await again.login('boss', 'boss-password-2'), 'the new password')
  assert(await again.login('Boss', 'boss-password'), 'ADMIN_PASSWORD recovers the login')
  assert(await again.login('boss', 'boss-password-2'), 'and does not replace the saved password')
  await assert.rejects(again.login('boss', 'boss-passwordx'), /Wrong username or password/)
  const boss2 = await login('boss', 'boss-password-2')
  assert.equal((await call('POST', '/api/logout', boss2)).status, 200)
  assert.equal((await call('GET', '/api/me', boss2)).status, 401)

  // Wrong passwords never lock anyone out, and the slow hash stays limited to two at a time.
  const parallel = await Promise.all(Array.from({ length: 12 }, () => call('POST', '/api/login', null, { name: 'boss', password: 'wrong-password' })))
  assert.equal(parallel.filter(result => result.status === 401).length, 2)
  assert.equal(parallel.filter(result => result.status === 429).length, 10)
  assert(await login('boss', 'boss-password-2'), 'the limit ends with the requests')

  // A bad request target gets an answer instead of leaving the connection open.
  const answer = await new Promise(resolve => {
    const socket = net.connect(WEB_PORT, '127.0.0.1', () => socket.write(`GET // HTTP/1.1\r\nHost: ${host}\r\nConnection: close\r\n\r\n`))
    socket.once('data', chunk => { socket.destroy(); resolve(chunk.toString()) })
    setTimeout(() => { socket.destroy(); resolve('no answer') }, 5000)
  })
  assert.match(answer, /^HTTP\/1\.1 400/)

  // Hosted: the cookie cannot be set by a neighbour site, and only https origins count.
  const hosted = startServer({ owner, manager, scripts, jobs }, { port: WEB_PORT + 1, allowedHosts: ['afk.example.com'], secure: true })
  await new Promise(resolve => hosted.on('listening', resolve))
  const hostedLogin = origin => fetch(`http://127.0.0.1:${WEB_PORT + 1}/api/login`, { method: 'POST', headers: { origin, 'content-type': 'application/json' }, body: JSON.stringify({ name: 'boss', password: 'boss-password-2' }) })
  assert.equal((await hostedLogin('http://afk.example.com')).status, 403)
  const hostedCookie = (await hostedLogin('https://afk.example.com')).headers.get('set-cookie')
  assert.match(hostedCookie, /^__Host-afk_session=[0-9a-f]+;.*Path=\/; HttpOnly; SameSite=Lax; Secure$/)
  const hostedMe = cookie => fetch(`http://127.0.0.1:${WEB_PORT + 1}/api/me`, { headers: { cookie } })
  assert.equal((await hostedMe(hostedCookie.split(';')[0])).status, 200)
  assert.equal((await hostedMe(hostedCookie.split(';')[0].replace('__Host-', ''))).status, 401, 'a cookie without the prefix is ignored')
  hosted.closeAllConnections()
  hosted.close()
  server.closeAllConnections()
  server.close()
  manager.shutdown()
}

function fakeServer () {
  const data = require('minecraft-data')(VERSION)
  const clicks = []
  const chats = []
  const doubleMoves = { count: 0, seen: 0, ticks: 0 }
  const server = mc.createServer({ 'online-mode': false, port: PORT, version: VERSION, host: '127.0.0.1', registryCodec: data.loginPacket?.dimensionCodec })
  // Like a network with resource packs: configuration only finishes once each pack is answered by its own id.
  server.on('connection', client => {
    const write = client.write.bind(client)
    client.write = (name, params) => {
      if (name !== 'finish_configuration') return write(name, params)
      const waiting = new Set(['12345678-1234-1234-1234-123456789abc', '87654321-4321-4321-4321-cba987654321'])
      client.on('resource_pack_receive', ({ uuid, result }) => {
        if (result === 0 && waiting.delete(uuid) && !waiting.size) write(name, params)
      })
      for (const uuid of waiting) write('add_resource_pack', { uuid, url: 'http://127.0.0.1/pack.zip', hash: '', forced: true })
    }
  })
  server.on('playerJoin', client => { // 'login' is too early: the client is still in the configuration phase
    client.on('error', () => {})
    const login = { ...data.loginPacket, entityId: client.id, levelType: 'default' }
    client.write('login', login)
    client.write('position', { teleportId: 1, x: 0, y: 64, z: 0, dx: 0, dy: 0, dz: 0, yaw: 0, pitch: 0, flags: {} })
    client.write('update_health', { health: 20, food: 20, foodSaturation: 5 })
    // Same rule as real servers: a second position before tick_end is a kick.
    let moved = false
    for (const name of ['position', 'position_look']) {
      client.on(name, () => {
        if (moved) doubleMoves.count++
        moved = true
        doubleMoves.seen++
      })
    }
    client.on('tick_end', () => { moved = false; doubleMoves.ticks++ })
    client.on('window_click', p => clicks.push(p))
    client.on('chat_command', p => chats.push('/' + p.command))
    client.on('chat_command_signed', p => chats.push('/' + p.command))
    client.on('chat_message', p => chats.push(p.message))
    client.write('system_chat', { content: nbt.comp({ text: nbt.string('hello from server') }), isActionBar: false })
    server.lastClient = client
  })
  return { server, clicks, chats, doubleMoves }
}

function openMenu (client) {
  client.write('open_window', { windowId: 3, inventoryType: 0, windowTitle: nbt.comp({ text: nbt.string('Rewards') }) })
  client.write('window_items', {
    windowId: 3,
    stateId: 1,
    items: Array.from({ length: 45 }, (_, i) => i === 4 ? { itemCount: 2, itemId: 1, addedComponentCount: 0, removedComponentCount: 0, components: [], removeComponents: [] } : { itemCount: 0 }),
    carriedItem: { itemCount: 0 }
  })
}

const say = (sc, line) => sc.write('system_chat', { content: nbt.comp({ text: nbt.string(line) }), isActionBar: false })

// Real timings: the pay loop and the click gaps are the part most likely to misbehave. The old group
// buttons are scripts now, made the way the migration makes them.
async function rewardsAndPayments ({ manager, scripts }, id, conn, server, address, clicks, chats) {
  const data = require('minecraft-data')(VERSION)
  const sc = server.lastClient
  const stack = name => ({ itemCount: 1, itemId: data.itemsByName[name].id, addedComponentCount: 0, removedComponentCount: 0, components: [], removeComponents: [] })
  // Same sizes as the real menus: 9 slots for /rewards (type 0), 45 for playtime (type 4).
  const show = (windowId, inventoryType, slots) => {
    sc.write('open_window', { windowId, inventoryType, windowTitle: nbt.comp({ text: nbt.string('Menu') }) })
    sc.write('window_items', { windowId, stateId: 1, items: Array.from({ length: inventoryType ? 81 : 45 }, (_, i) => slots[i] ? stack(slots[i]) : { itemCount: 0 }), carriedItem: { itemCount: 0 } })
  }
  const opened = name => show(3, 0, { 1: 'minecart', 2: name })
  const seen = clicks.length
  sc.on('window_click', p => {
    if (p.windowId === 3 && p.slot === 2) show(4, 4, { 11: 'lime_stained_glass_pane', 15: 'diamond', 20: 'diamond', 30: 'gray_dye' })
    if (p.windowId === 4) sc.write('set_slot', { windowId: 4, stateId: 2, slot: p.slot, item: stack('lime_stained_glass_pane') })
  })
  const rewards = p => { if (p.command === 'rewards') opened(sc.claimed ? 'minecart' : 'chest_minecart') }
  sc.on('chat_command', rewards)
  sc.on('chat_command_signed', rewards)
  scripts.save('buttons-test', buttonsScript(address, [
    { label: 'Rewards', steps: '/rewards\nclick 2 chest_minecart\nclick all diamond\nclose' },
    { label: 'Gems', steps: '/paygems {purse.2} main' }
  ]))
  const action = async label => (await scripts.runAction('buttons-test', label, [id]))[id]
  assert.equal(await action('Rewards'), 'Clicked 2 diamond')
  assert.deepEqual(clicks.slice(seen).map(c => c.slot), [2, 15, 20], 'only the slot asked for, then each diamond once')
  assert.equal(manager.detail(id).menu, null, 'menu closed afterwards')
  assert.equal(conn.result, 'Rewards: Clicked 2 diamond', 'shown on the Group page')
  sc.claimed = true
  assert.equal(await action('Rewards'), 'Failed: Nothing to do: slot 2 is minecart', 'a helper\'s refusal: no script line')
  assert.equal(clicks.length, seen + 3, 'plain minecart is never clicked')

  const text = value => nbt.comp({ text: nbt.string(value) })
  const gems = value => sc.write('scoreboard_score', { itemName: 'purse', scoreName: 'side', value: 1, display_name: text('ᴘᴜʀꜱᴇ 1k · ' + value), number_format: 0 })
  sc.write('scoreboard_objective', { name: 'side', action: 0, displayText: text('Board'), type: 0 })
  sc.write('scoreboard_display_objective', { position: 1, name: 'side' })
  gems('2.8k')
  await until('balance on the scoreboard', () => manager.detail(id).sidebar?.lines.length)
  const pay = p => {
    if (p.command === 'paygems 2.7k main') gems('80')
    if (p.command === 'paygems 80 main') gems('0')
  }
  sc.on('chat_command', pay)
  sc.on('chat_command_signed', pay)
  assert.deepEqual(manager.groups()[0].accounts.map(a => a.name), ['Tester'])
  assert.equal(await action('Gems'), 'All sent in 2 payments')
  assert(chats.includes('/paygems 2.7k main') && chats.includes('/paygems 80 main'))
  gems('500')
  manager.runGroup(address, '/paygems {purse.2} main')
  await until('refused payment stops', () => !conn.running && conn.result.startsWith('Stuck'), 30000)
  assert.equal(conn.result, 'Stuck at 500: the payment changed nothing')

  scripts.save('buttons-test', buttonsScript(address, [{ label: 'Bad', steps: '/x {nothere}' }, { label: 'Ok', steps: '/after' }, { label: 'Self', steps: '/pay tester' }]))
  await scripts.runAll('buttons-test', [id])
  assert.equal(conn.result, 'Bad: Failed: {nothere} is not on the scoreboard · Ok: Done · Self: Skipped: named in the command')
  assert(chats.includes('/after'), 'the button after a failed one')
  scripts.remove('buttons-test')
  assert.throws(() => scripts.runAction('buttons-test', 'Ok', [id]), /Unknown script/)
}

// What a script can do, and what the engine does for it.
async function engineChecks ({ manager, scripts, jobs }, id, conn, server, chats) {
  const source = `module.exports = {
    settings: { word: { default: 'ping' }, n: { type: 'number', default: 1 } },
    onLoad (ctx) { ctx.on('status', status => { ctx.store.statuses = [...(ctx.store.statuses ?? []), status] }) },
    onJoin (ctx) {
      ctx.store.joins = (ctx.store.joins ?? 0) + 1
      ctx.on('message', message => { if (ctx.plain(message.toString()).includes(ctx.settings.word)) ctx.say('/pong ' + ctx.settings.n) })
      ctx.label('tested')
      ctx.panel('status', { title: 'Test', lines: ['joined ' + ctx.store.joins] })
    },
    actions: {
      Hello: async ctx => { ctx.say('/hello'); return 'said hello' },
      Boom: () => { throw new Error('boom') },
      Hold: ctx => { ctx.hold('testing'); return 'held' },
      Chat: async ctx => (await ctx.waitForChat(/^answer \\d+$/, { timeout: 3000 })) ?? 'nothing'
    }
  }`
  const listeners = () => conn.bot.listenerCount('message')
  const before = listeners()
  scripts.save('t', source)
  assert.equal(scripts.instancesOf('t').length, 0, 'runs nowhere until picked')
  scripts.setTargets('t', { conns: [id] })
  assert.equal(listeners(), before + 1)
  assert.equal(manager.summary().accounts[0].servers[0].label.split(' · ').includes('tested'), true, 'its label next to the status')
  assert.deepEqual(manager.detail(id).panels.find(p => p.key === 't:status').lines, ['joined 1'])
  say(server.lastClient, 'ping')
  await until('script answers chat', () => chats.includes('/pong 1'))
  scripts.setOverride('t', id, { n: 5 })
  assert.equal(listeners(), before + 1, 'restarted, not doubled')
  say(server.lastClient, 'ping')
  await until('answers with the connection\'s setting', () => chats.includes('/pong 5'))
  assert.equal(scripts.storeFor('t', id).joins, 2, 'kept between starts')
  assert.deepEqual(await scripts.runAction('t', 'Hello', [id]), { [id]: 'said hello' })
  await until('action reaches the server', () => chats.includes('/hello'))
  assert.match((await scripts.runAction('t', 'Boom', [id]))[id], /^Failed: Line 12: boom$/)
  assert(conn.chat.some(line => /^\[t\] Boom: Failed/.test(line.text)), 'and in its chat')
  const answer = scripts.runAction('t', 'Chat', [id])
  await wait(300)
  say(server.lastClient, 'answer 42')
  assert.deepEqual(await answer, { [id]: 'answer 42' })
  assert.equal(listeners(), before + 1, 'waitForChat cleans up')

  // A mistake in a listener is logged, never thrown into the app.
  scripts.save('oops', "module.exports = { defaultTargets: { all: true }, onJoin (ctx) { ctx.on('message', () => { throw new Error('in a listener') }) } }")
  say(server.lastClient, 'anything')
  await until('listener error logged', () => conn.chat.some(line => line.text === '[oops] error: Line 1: in a listener'))
  assert.match(scripts.list().find(s => s.name === 'oops').running[0].error, /in a listener/)
  scripts.remove('oops')

  // Jobs: due runs now; held, it waits and runs once when the hold ends.
  const start = Date.now()
  jobs.now = () => start
  const jobId = jobs.save({ name: 'Hi', script: 't', action: 'Hello', schedule: { type: 'every', minutes: 1 } })
  const hellos = () => chats.filter(c => c === '/hello').length
  const job = jobs.job(jobId)
  jobs.tick(start + 30000)
  await wait(300)
  assert.equal(hellos(), 1, 'not due yet')
  jobs.tick(start + 61000)
  await until('job ran', () => hellos() === 2)
  await until('its result kept', () => job.last?.results[id] === 'said hello')
  await scripts.runAction('t', 'Hold', [id])
  assert.equal(manager.isReady(conn), false)
  assert.equal(manager.summary().accounts[0].servers[0].held, 'testing')
  jobs.tick(start + 121000)
  jobs.tick(start + 181000)
  await wait(300)
  assert.deepEqual(job.pending, [id], 'waiting for the connection, once')
  assert.equal(hellos(), 2)
  manager.setHold(conn, 't', null)
  jobs.tick(start + 182000)
  await until('ran once when ready', () => hellos() === 3)
  await wait(300)
  jobs.tick(start + 183000)
  await wait(300)
  assert.equal(hellos(), 3, 'two missed runs made one')
  jobs.now = () => Date.now()

  // Its things go when it goes.
  scripts.remove('t')
  jobs.removeScript('t')
  assert.equal(listeners(), before)
  assert(!manager.summary().accounts[0].servers[0].label.includes('tested'))
  assert(!manager.detail(id).panels.some(p => p.key.startsWith('t:')))
  assert.deepEqual(manager.config.jobs, [])
}

async function endToEnd (dataDir) {
  const { server, clicks, chats, doubleMoves } = fakeServer()
  await new Promise(resolve => server.on('listening', resolve))
  const world = app(dataDir, { botOptions: { auth: 'offline', username: 'Tester' } })
  const { manager, scripts } = world
  manager.config.accounts.push({ id: 'a1', name: 'Tester', uuid: 'u', servers: [] })
  const id = manager.addServer('a1', `127.0.0.1:${PORT}`, true)
  const conn = manager.conns.get(id)
  assert.deepEqual(scripts.of(conn).map(i => i.name).sort(), ['captcha', 'map-wall', 'minehut-lobby', 'offline-alert', 'where'], 'the shipped scripts on a new connection')

  manager.connect(id)
  await until('spawn', () => conn.status === 'online')
  const light = { skyLight: [[1]] }
  conn.bot._client.emit('map_chunk', light)
  assert.equal(light.skyLight, undefined, 'chunk light is dropped')
  assert.equal(conn.bot._client.listenerCount('update_light'), 0, 'light updates are ignored')
  await until('server chat line', () => conn.chat.some(c => c.text === 'hello from server'))
  assert.equal(conn.bot._client._lastChatHistory.length, 0, 'no chat report history is kept')
  await until('tick_end after a position', () => doubleMoves.seen > 0 && doubleMoves.ticks > 0)
  manager.addChat(conn, 'x'.repeat(5000))
  assert.equal(conn.chat.at(-1).text.length, 2000, 'long lines are cut')
  assert.equal(doubleMoves.count, 0, 'second position sent without tick_end')

  manager.send(id, '/daily')
  manager.send(id, 'hi all')
  const address = `127.0.0.1:${PORT}`
  assert.deepEqual(manager.runGroup('other.server:25565', '/elsewhere'), { started: 0 }, 'other servers are left alone')
  assert.deepEqual(manager.runGroup(address, '/everyone'), { started: 1 })
  await until('commands reach the server', () => ['/daily', 'hi all', '/everyone'].every(c => chats.includes(c)))
  await until('group run to finish', () => !conn.running && conn.result === 'Done')
  assert(!chats.includes('/elsewhere'))
  manager.runGroup(address, '/pay 5 tester')
  await until('skip report', () => conn.result?.startsWith('Skipped'))
  assert(!chats.includes('/pay 5 tester'), 'an account never pays itself')

  // Sidebar: order, custom labels, hidden numbers, team text, removals.
  const text = value => nbt.comp({ text: nbt.string(value) })
  const sc = server.lastClient
  assert.equal(manager.detail(id).sidebar, null)
  sc.write('scoreboard_objective', { name: 'side', action: 0, displayText: text('§aMy Board'), type: 0 })
  sc.write('scoreboard_display_objective', { position: 1, name: 'side' })
  sc.write('scoreboard_score', { itemName: 'kills', scoreName: 'side', value: 7 })
  sc.write('scoreboard_score', { itemName: 'hidden', scoreName: 'side', value: 9, display_name: text('Money: 5k'), number_format: 0 })
  sc.write('scoreboard_score', { itemName: 'gone', scoreName: 'side', value: 1 })
  sc.write('teams', { team: 't1', mode: 'add', name: text('t1'), flags: {}, nameTagVisibility: 'always', collisionRule: 'always', formatting: 0, prefix: text('Rank: '), suffix: text(' VIP'), players: ['§r'] })
  sc.write('scoreboard_score', { itemName: '§r', scoreName: 'side', value: 3, number_format: 0 })
  sc.write('reset_score', { entity_name: 'gone', objective_name: 'side' })
  await until('sidebar lines', () => manager.detail(id).sidebar?.lines.length === 3)
  assert.deepEqual(manager.detail(id).sidebar, {
    title: 'My Board',
    lines: [{ text: 'Money: 5k', number: '' }, { text: 'kills', number: '7' }, { text: 'Rank:  VIP', number: '' }]
  })
  await until('where script label', () => manager.summary().accounts[0].servers[0].label === 'My Board')

  // A map's picture, whole or in pieces; icon-only updates change nothing.
  const pixelsOf = map => Buffer.from(map.pixels, 'base64')
  const newest = () => manager.maps(id).maps
  sc.write('map', { itemDamage: 7, scale: 0, locked: true, columns: 128, rows: 128, x: 0, y: 0, data: Buffer.alloc(16384, 34) })
  await until('map picture', () => newest().length === 1)
  sc.write('map', { itemDamage: 7, scale: 0, locked: true, columns: 2, rows: 1, x: 10, y: 3, data: Buffer.from([50, 51]) })
  await until('map update', () => pixelsOf(newest()[0])[3 * 128 + 11] === 51)
  assert.equal(pixelsOf(newest()[0])[3 * 128 + 10], 50)
  assert.equal(pixelsOf(newest()[0])[3 * 128 + 12], 34, 'the rest stays')
  sc.write('map', { itemDamage: 7, scale: 0, locked: true, columns: 0 })
  for (let n = 1; n <= 4; n++) sc.write('map', { itemDamage: n, scale: 0, locked: true, columns: 1, rows: 1, x: 0, y: 0, data: Buffer.from([n]) })
  await until('newest maps', () => newest()[0]?.id === 4)
  assert.deepEqual(newest().map(m => m.id), [4, 3, 2, 1, 7], 'newest first')
  for (let n = 10; n < 20; n++) sc.write('map', { itemDamage: n, scale: 0, locked: true, columns: 1, rows: 1, x: 0, y: 0, data: Buffer.from([n]) })
  await until('more maps', () => newest()[0]?.id === 19)

  // The captcha wall: 5 by 2 framed maps seen looking south, so higher x is on the left.
  const frameType = require('minecraft-data')(VERSION).entitiesByName.item_frame.id
  const mapItem = mapId => ({ itemCount: 1, itemId: require('minecraft-data')(VERSION).itemsByName.filled_map.id, addedComponentCount: 1, removedComponentCount: 0, components: [{ type: 'map_id', data: mapId }], removeComponents: [] })
  const hang = (entityId, x, y, direction, mapId) => {
    sc.write('spawn_entity', { entityId, objectUUID: '00000000-0000-0000-0000-' + String(entityId).padStart(12, '0'), type: frameType, x, y, z: 5.97, velocity: { x: 0, y: 0, z: 0 }, pitch: 0, yaw: 0, headPitch: 0, objectData: direction })
    sc.write('entity_metadata', { entityId, metadata: [{ key: 9, type: 'item_stack', value: mapItem(mapId) }] })
  }
  let tile = 10
  for (const y of [22, 21]) for (const x of [2, 1, 0, -1, -2]) hang(1000 + tile, x + 0.5, y + 0.5, 2, tile++)
  hang(1100, 40.5, 64.5, 4, 1) // a stray frame elsewhere must not stretch the picture
  const wallOf = () => manager.detail(id).panels.find(p => p.key === 'map-wall:wall')?.wall
  await until('wall of maps', () => wallOf()?.tiles.length === 10)
  const wall = wallOf()
  const place = tileId => { const t = wall.tiles.find(t => t.id === tileId); return [t.column, t.row] }
  assert.deepEqual([wall.columns, wall.rows], [5, 2])
  assert.deepEqual(place(10), [0, 0])
  assert.deepEqual(place(14), [4, 0])
  assert.deepEqual(place(19), [4, 1])
  sc.write('entity_destroy', { entityIds: [1010] })
  await until('frame removed', () => wallOf()?.tiles.length === 9)

  // A deleted message must not wipe the tracking counters.
  const client = conn.bot._client
  const signature = Buffer.alloc(256, 7)
  client._lastSeenMessages.push(Buffer.alloc(256, 6))
  client._lastSeenMessages.push(signature)
  assert.equal(client._lastSeenMessages.pending, 2)
  client.emit('hide_message', { signature })
  assert.equal(client._lastSeenMessages.pending, 1)
  assert.equal(client._lastSeenMessages.offset, 2)
  assert.equal(client._lastSeenMessages[1], null)

  // Being moved to another server on the same connection starts chat tracking over.
  const respawned = new Promise(resolve => client.once('login', resolve))
  server.lastClient.write('login', { ...require('minecraft-data')(VERSION).loginPacket, entityId: server.lastClient.id })
  await respawned
  await until('tracking reset after a server switch', () => client._lastSeenMessages.offset === 0)
  assert.equal(client._lastSeenMessages.length, 0)
  assert.equal(client._lastSeenMessages.pending, 0)
  assert.equal(conn.status, 'online')
  assert.equal(manager.detail(id).sidebar, null, 'sidebar cleared by a server switch')
  assert.deepEqual(manager.maps(id), { maps: [] }, 'maps cleared by a server switch')
  await until('wall gone with them', () => !wallOf())

  await rewardsAndPayments(world, id, conn, server, address, clicks, chats)
  await engineChecks(world, id, conn, server, chats)

  openMenu(server.lastClient)
  await until('menu to open', () => manager.detail(id).menu)
  const { menu } = manager.detail(id)
  assert.equal(menu.title, 'Rewards')
  assert(menu.slots[4], 'item appears in slot 4')
  await assert.rejects(manager.click(id, 9999, 'left'), /Invalid slot/)
  await assert.rejects(manager.click(id, 4, 'middle'), /Invalid click/)
  manager.click(id, 4, 'left').catch(() => {}) // the fake server doesn't confirm clicks
  await until('click reaches the server', () => clicks.some(c => c.slot === 4))
  assert.equal(manager.detail(id).inventory.length, 27, 'inventory comes from the open menu')
  const ownSlot = menu.size + 27 // first hotbar slot, inside the menu's numbering
  manager.click(id, ownSlot, 'shift').catch(() => {})
  await until('inventory click reaches the server', () => clicks.some(c => c.slot === ownSlot && c.mode === 1))
  manager.closeMenu(id)
  assert.equal(manager.detail(id).menu, null)

  assert.throws(() => manager.control(id, 'fly', true), /Invalid control/)
  manager.control(id, 'forward', true)
  manager.releaseControls()
  assert.equal(conn.bot.getControlState('forward'), false)

  // A restart reconnects by itself; the timer is shortened only for this test.
  conn.delay = 200
  server.lastClient.end('Server restarting')
  await until('reconnecting status', () => conn.status === 'reconnecting')
  await until('rejoin after restart', () => conn.status === 'online')
  assert.equal(scripts.storeFor('offline-alert', id).x, undefined)

  // Mojang's login limit: wait long enough for it to clear instead of hammering it.
  conn.bot.emit('error', new Error('Response is not JSON. Status code: 429'))
  await until('rate limit noticed', () => conn.status === 'reconnecting')
  assert.match(conn.message, /too many logins/)
  assert(conn.retryAt - Date.now() > 100000, 'long wait after a 429')
  assert(conn.wanted, 'keeps trying')
  manager.connect(id)
  await until('online after the limit', () => conn.status === 'online')

  // Held in a captcha world: visible, answerable, and nothing else gets sent as the answer.
  const loginData = require('minecraft-data')(VERSION).loginPacket
  const toWorld = name => server.lastClient.write('respawn', { worldState: { ...loginData.worldState, name }, copyMetadata: 0 })
  const shown = () => manager.summary().accounts[0].servers[0]
  assert.equal(shown().held, '')
  toWorld('minecraft:captcha')
  await until('captcha noticed', () => /^Captcha/.test(shown().held))
  assert.match(manager.detail(id).held, /^Captcha/)
  assert.match(manager.groups()[0].accounts[0].held, /^Captcha/)
  assert.equal(conn.status, 'online', 'still connected, chat has to work')
  assert.deepEqual(manager.runGroup(address, '/paygems 5 main'), { started: 0 }, 'a payment must not become the answer')
  const held = server.lastClient
  held.write('scoreboard_objective', { name: 'hub', action: 0, displayText: text('MINEHUT'), type: 0 })
  held.write('scoreboard_display_objective', { position: 1, name: 'hub' })
  scripts.setOverride('minehut-lobby', id, { command: '/join held' })
  scripts.setTargets('address-check', { conns: [id] })
  scripts.setOverride('address-check', id, { seconds: 0.3 })
  await wait(1500)
  assert(!chats.includes('/join held'), 'no lobby command in the captcha')
  assert.equal(conn.status, 'online', 'no reconnect in the captcha')
  manager.send(id, 'abc12')
  await until('the answer goes out', () => chats.includes('abc12'))
  scripts.setTargets('address-check', {})
  scripts.setOverride('minehut-lobby', id, { command: null })
  toWorld('minecraft:overworld')
  held.write('scoreboard_objective', { name: 'game', action: 0, displayText: text('Game'), type: 0 })
  held.write('scoreboard_display_objective', { position: 1, name: 'game' })
  await until('out of the captcha and the lobby', () => manager.isReady(conn))
  assert.deepEqual(manager.runGroup(address, '/free'), { started: 1 })
  await until('group commands work again', () => !conn.running && chats.includes('/free'))

  // A duplicate-login kick must leave real Minecraft alone.
  server.lastClient.write('kick_disconnect', { reason: nbt.comp({ translate: nbt.string('multiplayer.disconnect.duplicate_login') }) })
  await until('stop after duplicate login', () => conn.status === 'offline')
  const report = conn.chat.slice(-3).map(line => line.text)
  assert.match(report[0], /^\[client\] Lost the connection: Kicked/)
  assert.match(report[1], /^\[client\] Raw kick: .*duplicate_login/)
  assert.match(report[2], /^\[client\] Last packets: .*got:play:kick_disconnect/)
  assert(!/position|tick_end/.test(report[2]), 'movement would push out everything useful')
  assert.equal(conn.wanted, false)
  assert.deepEqual([shown().held, shown().label], ['', ''], 'nothing in-game shown once out')
  await wait(500)
  assert.equal(conn.status, 'offline', 'must stay offline')

  // Dropped in the Minehut lobby on the same connection: held, and the command takes it back.
  manager.connect(id)
  await until('connect for lobby check', () => conn.status === 'online')
  const lobby = server.lastClient
  lobby.write('scoreboard_objective', { name: 'hub', action: 0, displayText: text('MINEHUT'), type: 0 })
  lobby.write('scoreboard_display_objective', { position: 1, name: 'hub' })
  await until('lobby scoreboard', () => manager.detail(id).sidebar?.title === 'MINEHUT')
  await until('held in the lobby', () => shown().held === 'In the Minehut lobby')
  await wait(1500)
  assert(!chats.includes('/join cobble'), 'no command until one is set')
  scripts.setOverride('minehut-lobby', id, { command: ' /join cobble ' })
  await until('join from the lobby', () => chats.includes('/join cobble'))
  await wait(2500)
  assert.equal(chats.filter(c => c === '/join cobble').length, 1, 'not repeated every check')
  scripts.setOverride('minehut-lobby', id, { command: null })
  await wait(1500)
  assert.equal(conn.status, 'online', 'address check off by default')
  scripts.setTargets('address-check', { conns: [id] })
  await until('lobby reconnect', () => conn.message === 'Server address not on the scoreboard')
  assert.equal(conn.wanted, true)
  scripts.setTargets('address-check', {})
  clearTimeout(conn.timer)
  manager.open(conn)
  await until('back online', () => conn.status === 'online')

  // Connected but the server only answers keep-alives (limbo, dead backend): not online.
  server.lastClient.write('keep_alive', { keepAliveId: 1n })
  manager.config.reconnect.quietLimit = 300
  await until('quiet reconnect', () => /nothing but keep-alives/.test(conn.message))
  assert.equal(conn.wanted, true, 'it keeps trying')
  delete manager.config.reconnect.quietLimit
  clearTimeout(conn.timer)
  manager.open(conn)
  await until('back online after quiet', () => conn.status === 'online')

  // A manual disconnect stays disconnected.
  manager.disconnect(id)
  await until('manual disconnect', () => conn.status === 'offline')
  await wait(500)
  assert.equal(conn.status, 'offline')

  // Config survives a restart and never holds tokens.
  const saved = fs.readFileSync(path.join(dataDir, 'config.json'), 'utf8')
  assert(saved.includes('127.0.0.1') && !/token/i.test(saved))
  manager.shutdown()
  server.close()
}

// Real lines from the /guild dump (2026-11-02), as the menu reader receives them.
const head = (name, lines, skin) => ({ id: 'player_head', lines, profile: { name, properties: skin ? [{ name: 'textures', value: Buffer.from(JSON.stringify({ textures: { SKIN: { url: skin } } })).toString('base64') }] : [] } })

async function guildRules () {
  const guild = shipped('guild')
  const slots = [
    { id: 'black_stained_glass_pane', lines: ['Black Stained Glass Pane'] },
    head('eggenjoyer', ['GUILD INFO (10/10)', 'Guild Creation Date: 10/28/26'], 'http://textures.minecraft.net/texture/abc'),
    head('parmegio', ['parmegio (Online)', 'Guild Owner', '874.08k Crops Farmed', '14 Quests Completed', 'Click to Open Stats'], 'http://textures.minecraft.net/texture/def'),
    head('p4rme', ['p4rme (Online)', 'Elder', '18 Quests Completed']),
    head('D1NN0', ['D1NN0 (Online)', 'Member', '15 Quests Completed'], 'http://evil.example/skin.png'),
    head('Ernani_', ['Ernani_ (Online)', '31 Quests Completed']),
    head('nxly_', ['nxly_ (Offline)', '15 Quests Completed']),
    // as the bot really gets an offline member (log, 2026-11-03): a UUID and no name, only the title has it
    { id: 'player_head', lines: ['_raysz (Offline)', 'Member', '8 Quests Completed'], profile: { type: 'partial', uuid: '9c24b371-080c-4397-a879-47595da9bdb1', properties: [], skinPatch: {} } }
  ]
  const members = guild.readMembers(slots)
  assert.deepEqual(members.map(m => [m.name, m.quests]), [['parmegio', 14], ['p4rme', 18], ['D1NN0', 15], ['Ernani_', 31], ['nxly_', 15], ['_raysz', 8]], 'icon heads are not members, offline ones are')
  assert.equal(members[0].skin, 'http://textures.minecraft.net/texture/def')
  assert.equal(members[0].crops, '874.08k')
  assert.equal(members[2].skin, null, 'skins only from Mojang')
  const rank = name => guild.questRank(members, members.find(m => m.name === name))
  assert.deepEqual(['Ernani_', 'p4rme', 'D1NN0', 'nxly_', 'parmegio'].map(rank), [1, 2, 3, 3, 5], 'ties share a place')
  const before = new Map(members.map(m => [m.name, m]))
  const after = members.map(m => m.name === 'D1NN0' ? { ...m, quests: 17 } : m).concat({ name: 'newbie', quests: 3 })
  assert.deepEqual(guild.questRises(before, after).map(m => [m.name, m.quests]), [['D1NN0', 17]], 'one post with the final count, a new member is no rise')

  // Real lines from /guild quests (2026-11-02); \ue822 stands for the server's point icon.
  const questSlots = [
    { id: 'clock', lines: ['QUEST INFO', 'Farming Quest #1s: 56', 'Playtime Quests: 107', 'Total Quests: 328', 'Guild Points: \ue8222571', 'New quests available in', '⌚ 26m 59s!'] },
    { id: 'book', lines: ['(⏺) FARMING QUEST #1', 'Quest', '| Farm 3,000 Black Paint', '| Progress: 0/3,000', 'Reward', '| \ue82250 Guild Points', 'Quest progress is shared', 'within the guild.', '┃ Reroll: Available'] },
    { id: 'written_book', lines: ['(⏺) FARMING QUEST #2', 'Quest', '| Farm 7,500 Pineapple', '| Progress: 7,500/7,500', 'Reward', '| \ue822125 Guild Points'] },
    { id: 'written_book', lines: ['(⏺) PLAYTIME QUEST', 'Quest', '| Play for 15 minutes', '| Progress: 15/15', 'Reward', '| \ue8225 Guild Points'] },
    { id: 'arrow', lines: ['Back to Guild Info'] }
  ]
  const read = guild.readQuests(questSlots, 1000)
  assert.deepEqual(read.quests, [
    { name: 'FARMING QUEST #1', task: 'Farm 3,000 Black Paint', points: '50', done: false },
    { name: 'FARMING QUEST #2', task: 'Farm 7,500 Pineapple', points: '125', done: true },
    { name: 'PLAYTIME QUEST', task: 'Play for 15 minutes', points: '5', done: true }
  ])
  assert.equal(read.endsAt, 1000 + (26 * 60 + 59) * 1000)
  assert.equal(read.total, 328)
  assert.equal(read.points, 2571)
  assert.equal(guild.readQuests([{ id: 'book', lines: ['GUILD QUESTS'] }]), null, 'not the quests menu')
  const message = guild.questsMessage({ ...read, endsAt: Date.UTC(2026, 10, 2, 17, 0) }, { quests: [{ done: true }, { done: false }] }, 2571, '123456789012345678')
  assert.equal(message.content, '<@&123456789012345678>')
  assert.deepEqual(message.allowed_mentions, { roles: ['123456789012345678'] })
  assert.equal(message.embeds[0].title, '🆕 Novas quests da guilda (até 14:00)', 'Brasília time')
  assert.equal(message.embeds[0].description.split('\n')[0], '⛏ **Farming #1** — Farm 3,000 Black Paint · 50 pts')
  assert.equal(message.embeds[0].description.split('\n')[2], '✅ **Playtime** — ~~Play for 15 minutes~~ · 5 pts', 'done: checked')
  const withDoer = guild.questsMessage(read, null, NaN, '', { 'play for 15 minutes': '_raysz' }).embeds[0].description.split('\n')
  assert.equal(withDoer[2], '✅ **Playtime** — ~~Play for 15 minutes~~ · 5 pts — **\\_raysz**', 'who did it, nick not italic')
  assert.equal(withDoer[1], '✅ **Farming #2** — ~~Farm 7,500 Pineapple~~ · 125 pts', 'done, nobody known')
  const wave = { tasks: { 'FARMING QUEST #1': 'Farm 1 Wheat', 'MOB QUEST #1': 'Kill 5 Cows' } }
  assert.deepEqual(guild.trackRerolls(wave, [{ name: 'FARMING QUEST #1', task: 'Farm 2 Wheat' }, { name: 'MOB QUEST #1', task: 'Kill 5 Cows' }]), ['FARMING QUEST #1: Farm 1 Wheat -> Farm 2 Wheat'], 'a reroll is noticed')
  assert.deepEqual(guild.trackRerolls(wave, [{ name: 'FARMING QUEST #1', task: 'Farm 2 Wheat' }]), [], 'and only once')
  assert.equal(guild.questsMessage(read, null, NaN, '', {}, { 'FARMING QUEST #1': 'Farm 1 Wheat' }).embeds[0].description.split('\n')[0],
    '⛏ **Farming #1** — Farm 3,000 Black Paint · 50 pts · 🔄 era ~~Farm 1 Wheat~~')
  assert.equal(message.embeds[0].footer.text, 'Hora passada: 1/2 feitas · Guild Points 2571')
  assert.equal(guild.questsMessage(read, null, NaN, '').content, '', 'no role, no ping')

  assert.equal(guild.memberCount([null, { lines: ['GUILD INFO (10/10)', 'Guild Creation Date: 10/28/26'] }]), 10)
  assert.equal(guild.memberCount([{ lines: ['GUILD INFO'] }]), null, 'no count: take what settles')
  assert.equal(guild.findValue(['Completion 18.1%', 'Crops Discovered 20/48'], 'completion'), '18.1%')
  assert.equal(guild.findValue(['Completion', '12%'], 'completion'), '12%')
  assert.equal(guild.findValue(['Crops Farmed [#329]', 'Total: 257,500'], 'total'), '257,500')
  assert.equal(guild.findValue(['nothing'], 'total'), null)
  assert.equal(guild.numberValue('257,500'), 257500)
  assert.equal(guild.numberValue('1.5k'), 1500)
  assert.equal(guild.numberValue(null), -1)

  // Rendered offline: no skin, and mc-heads.net may be unreachable; both must still give a picture.
  const podium = await guild.podiumImage([
    { name: 'a', completion: '20%', crops: '1' }, { name: 'b', completion: null, crops: null }, { name: 'c', completion: '5%', crops: '3' }, { name: 'd', completion: '1%', crops: '4' }
  ])
  assert.equal(podium.subarray(1, 4).toString(), 'PNG')
  const questPlayers = members.map((m, i) => ({ ...m, delta: i % 2 ? 2 : 0 })).sort((a, b) => b.quests - a.quests)
  const questPodium = await guild.podiumImage(questPlayers, guild.questLayout(questPlayers, 'Quests da hora: 5/5 · Guild Points 2571'))
  assert.equal(questPodium.subarray(1, 4).toString(), 'PNG')
  if (process.env.GUILD_IMAGES) {
    fs.writeFileSync(path.join(process.env.GUILD_IMAGES, 'podium.png'), podium)
    fs.writeFileSync(path.join(process.env.GUILD_IMAGES, 'quests-podium.png'), questPodium)
  }
}

// Quests reset on the hour: the new ones are announced, a quest ranking goes out when all are done
// or at the reset if anyone did one. The guild ranking reads /stats of everyone, through one cooldown.
async function guildFlow (dataDir) {
  const data = require('minecraft-data')(VERSION)
  const { server, chats } = fakeServer()
  await new Promise(resolve => server.on('listening', resolve))
  const posts = []
  let sent = 0
  const { manager, scripts } = app(dataDir, {
    botOptions: { auth: 'offline', username: 'p4rme' },
    postWebhook: async (url, png, filename, payload, messageId) => { posts.push({ url, png, filename, payload, messageId }); return messageId ?? `m${++sent}` }
  })
  Object.assign(scripts.module('guild').timing, { ready: 200, questDelay: 200, questRetries: [300, 300], statsGap: [50, 100], cooldownStep: 100, cooldownMax: 200, afterReset: 100, menuTimeout: 1500, menuTries: [0, 100, 100] })
  manager.config.accounts.push({ id: 'a1', name: 'p4rme', uuid: 'u', servers: [] })
  const id = manager.addServer('a1', `127.0.0.1:${PORT}`, false)
  const conn = manager.conns.get(id)
  const text = value => nbt.comp({ text: nbt.string(value) })
  const quests = { p4rme: 18, D1NN0: 15, parmegio: 14 }
  const item = (name, components = []) => ({ itemCount: 1, itemId: data.itemsByName[name].id, addedComponentCount: components.length, removedComponentCount: 0, components, removeComponents: [] })
  const named = (title, lore) => [{ type: 'custom_name', data: text(title) }, { type: 'lore', data: lore.map(text) }]
  const memberHead = name => item('player_head', [...named(`${name} (Online)`, ['Member', `${quests[name]} Quests Completed`]), { type: 'profile', data: { type: 'partial', name, properties: [], skinPatch: {} } }])
  const show = (sc, title, slots) => {
    sc.write('open_window', { windowId: 5, inventoryType: 5, windowTitle: text(title) })
    sc.write('window_items', { windowId: 5, stateId: 1, items: Array.from({ length: 90 }, (_, i) => slots[i] ?? { itemCount: 0 }), carriedItem: { itemCount: 0 } })
  }
  let cooled = false
  let ignoreQuests = 1
  // The hour ends at resetAt, then a new set of quests starts.
  const hour = { resetAt: Date.now() + 3600000, set: 1, done: [false, false] }
  const saved = () => scripts.storeFor('guild', id)
  // Ends the announced hour early: the server shows the new countdown, the client already announced that hour.
  const shift = ms => { hour.resetAt = Date.now() + ms; saved().announced = hour.resetAt }
  const questMenu = () => {
    if (Date.now() >= hour.resetAt) Object.assign(hour, { resetAt: Date.now() + 3600000, set: hour.set + 1, done: [false, false] })
    const left = Math.ceil((hour.resetAt - Date.now()) / 1000)
    const quest = (n, done) => item(done ? 'written_book' : 'book', named(`(⏺) FARMING QUEST #${n}`, ['Quest', `| Farm ${hour.set * 10 + n} Wheat`, `| Progress: ${done ? 5 : 0}/5`, 'Reward', '| 50 Guild Points']))
    return { 4: item('clock', named('QUEST INFO', ['Total Quests: 9', 'Guild Points: 100', 'New quests available in', `⌚ ${Math.floor(left / 60)}m ${left % 60}s!`])), 11: quest(1, hour.done[0]), 12: quest(2, hour.done[1]),
      13: item('book', named('(⏺) PLAYTIME QUEST', ['Quest', '| Play for 30 minutes', '| Progress: 0/30', 'Reward', '| 10 Guild Points'])) } // never done: no reason to hold the ranking
  }
  const command = sc => ({ command }) => {
    if (command === 'guild quests' && ignoreQuests-- <= 0) show(sc, 'Guild Quests', questMenu()) // the first one never opens, as on p4rme
    if (command === 'guild') {
      // as on the server: the heads come in a moment apart, and GUILD INFO says how many there are
      show(sc, 'Guild Info | test', { 4: item('player_head', [...named('GUILD INFO (3/10)', ['x']), { type: 'profile', data: { type: 'partial', name: 'eggenjoyer', properties: [], skinPatch: {} } }]), 11: memberHead('parmegio') })
      setTimeout(() => { for (const [slot, name] of [[12, 'p4rme'], [13, 'D1NN0']]) sc.write('set_slot', { windowId: 5, stateId: 2, slot, item: memberHead(name) }) }, 700)
    }
    const stats = /^stats (\w+)$/.exec(command)
    if (!stats) return
    if (stats[1] === 'D1NN0' && !cooled) {
      cooled = true
      return say(sc, 'Wait a moment before using /stats again.')
    }
    show(sc, `${stats[1]}'s Stats`, { 10: item('beacon', named('Completion ' + quests[stats[1]] + '%', [])), 12: item('wheat', named('Crops Farmed [#329]', ['Total: 1,000'])) })
  }
  server.on('playerJoin', sc => {
    sc.on('chat_command', command(sc))
    sc.on('chat_command_signed', command(sc))
    sc.write('scoreboard_objective', { name: 'side', action: 0, displayText: text('COBBLESTONE'), type: 0 })
    sc.write('scoreboard_display_objective', { position: 1, name: 'side' })
  })

  scripts.setTargets('guild', { conns: [id] })
  scripts.setOverride('guild', id, { track: true, questsWebhook: 'https://discord.com/api/webhooks/1/quests', roleId: '424242424242', rankingWebhook: 'https://discord.com/api/webhooks/1/ranking' })
  assert.equal(scripts.settingsFor('guild', id).track, true, 'the page sees its settings')
  manager.connect(id)
  await until('first reads', () => posts.length === 1)
  assert.equal(manager.detail(id).menu, null, 'menu closed after reading')
  assert(conn.chat.some(line => line.text === '[guild] /guild quests showed no quests, trying again'), 'asked again when it did not open')
  assert.equal(posts[0].png, null, 'this hour\'s quests, as a message')
  assert.equal(posts[0].payload.content, '<@&424242424242>')
  assert.match(posts[0].payload.embeds[0].description, /Farm 11 Wheat/)
  assert(!posts[0].payload.embeds[0].footer?.text.includes('Hora passada'), 'no last hour seen yet')
  assert(saved().announced > Date.now(), 'kept, so a restart does not announce the same hour again')
  assert.equal(posts[0].messageId, null, 'a new message for the hour')
  assert.equal(saved().wave.messageId, 'm1', 'its id kept, to edit it')
  assert.match(scripts.published.quests.data.quests[0].task, /Farm 11 Wheat/, 'published for the CobbleUtils mod')
  posts.length = 0

  // The count goes up a moment after the chat line, as on the real server. Playtime is not in this menu: nothing to edit.
  say(server.lastClient, 'GUILDS • Guild quest complete: Play for 30 minutes')
  say(server.lastClient, 'GUILDS • Guild received 10 Points')
  setTimeout(() => { quests.D1NN0 = 17 }, 1500) // after the first check has read /guild (its heads take 700 ms)
  await until('who did it', () => conn.chat.some(line => line.text === '[guild] D1NN0 completed Play for 30 minutes'), 10000)
  await until('quests menu read after it', () => chats.filter(c => c === '/guild quests').length === 3, 10000)
  await until('lock released', () => !conn.running)
  assert.equal(saved().wave.doers['Play for 30 minutes'], 'D1NN0')
  assert.equal(chats.filter(c => c === '/guild').length, 3, 'snapshot, then the first check found nothing, then the retry')
  assert.equal(posts.length, 0, 'no banner per quest, and the message did not change')

  say(server.lastClient, 'GUILDS • Guild quest complete: Farm 1000 crops')
  await until('nobody went up', () => conn.chat.at(-1).text === '[guild] Quest completed, but nobody went up', 10000)
  assert.equal(posts.length, 0)

  // The hour's last quest: the hour's message is edited, then the quest ranking. The hour ends 3s later.
  hour.done = [true, true]
  shift(3000)
  quests.p4rme = 19
  say(server.lastClient, 'GUILDS • Guild quest complete: Farm 12 Wheat')
  await until('edit and ranking after the last quest', () => posts.length === 2, 10000)
  assert.equal(posts[0].messageId, 'm1', 'the same message, edited')
  assert.deepEqual(posts[0].payload.embeds[0].description.split('\n'), [
    '✅ **Farming #1** — ~~Farm 11 Wheat~~ · 50 pts',
    '✅ **Farming #2** — ~~Farm 12 Wheat~~ · 50 pts — **p4rme**',
    '⏱ **Playtime** — Play for 30 minutes · 10 pts'
  ])
  assert.equal(posts[1].filename, 'quests.png')
  assert.equal(posts[1].url, 'https://discord.com/api/webhooks/1/ranking', 'the quest ranking goes to the ranking channel')
  assert.equal(posts[0].url, 'https://discord.com/api/webhooks/1/quests', 'the hour\'s message to the guild channel')
  assert.equal(posts[1].messageId, null, 'the first quest ranking is posted')
  assert.equal(posts[1].png.subarray(1, 4).toString(), 'PNG')
  assert.equal(posts[1].payload.embeds[0].title, 'Quest Ranking', 'an embed, like the Guild Ranking')
  assert.equal(posts[1].payload.embeds[0].image.url, 'attachment://quests.png')
  // At the reset: the new quests, and no ranking, nothing changed since the last one.
  await until('new hour announced', () => posts.length === 3, 10000)
  assert.equal(posts[2].messageId, null, 'each hour: a new message')
  assert.match(posts[2].payload.embeds[0].description, /Farm 21 Wheat/)
  assert.match(posts[2].payload.embeds[0].footer.text, /^Hora passada: 2\/2 feitas/)
  await wait(1000)
  assert.equal(posts.length, 3, 'no ranking without a change')

  // One quest this hour, then the reset: the edit, the new hour, and the ranking edited in place.
  hour.done = [true, false]
  shift(3000)
  quests.parmegio = 15
  say(server.lastClient, 'GUILDS • Guild quest complete: Farm 21 Wheat')
  await until('edit, new hour and the ranking', () => posts.length === 6, 15000)
  assert.deepEqual(posts.slice(3).map(p => [p.messageId, p.filename, p.url.split('/').pop()]), [['m3', null, 'quests'], [null, null, 'quests'], ['m2', 'quests.png', 'ranking']], 'edit hour 2, post hour 3, edit the ranking')
  assert.match(posts[3].payload.embeds[0].description, /~~Farm 21 Wheat~~ · 50 pts — \*\*parmegio\*\*/)
  assert.match(posts[4].payload.embeds[0].footer.text, /^Hora passada: 1\/2 feitas/)
  assert.equal(posts[5].filename, 'quests.png')

  // The server's chat line brings the next hour in, without waiting for the countdown.
  shift(0)
  say(server.lastClient, 'GUILDS • New guild quests have become available!')
  await until('announced from the chat line', () => posts.length === 7, 10000)
  assert.match(posts[6].payload.embeds[0].description, /Farm 41 Wheat/)
  say(server.lastClient, 'GUILDS • New guild quests have become available!')
  await wait(1500)
  assert.equal(posts.length, 7, 'once per hour')
  posts.length = 0

  // The guild ranking, as the 3-hour job runs it: one at a time, through the /stats cooldown.
  const first = scripts.runAction('guild', 'Guild ranking', [id])
  assert.deepEqual(await scripts.runAction('guild', 'Guild ranking', [id]), { [id]: 'Already running' })
  assert.deepEqual(await first, { [id]: 'Ranking sent: 3 players' }, 'the cooldown was waited out, nobody missing')
  assert.equal(posts[0].filename, 'ranking.png')
  assert.equal(posts[0].url, 'https://discord.com/api/webhooks/1/ranking')
  assert.equal(posts[0].payload.embeds[0].image.url, 'attachment://ranking.png')
  assert.equal(posts[0].messageId, null, 'the first ranking is posted')
  const rankingId = saved().rankingMessage
  assert(rankingId, 'its id kept')
  assert.equal(chats.filter(c => c === '/stats D1NN0').length, 2)
  assert(!conn.running, 'the menu lock is released')
  await scripts.runAction('guild', 'Guild ranking', [id])
  assert.equal(posts[1].messageId, rankingId, 'the next ranking edits the same message')
  // The quest ranking button: now, edits the quest ranking message.
  const questRankingId = saved().questRankingMessage
  assert.deepEqual(await scripts.runAction('guild', 'Quest ranking', [id]), { [id]: 'Quest ranking updated' })
  assert.equal(posts[2].filename, 'quests.png')
  assert.equal(posts[2].messageId, questRankingId, 'the same quest ranking message')
  assert.equal(posts[2].url, 'https://discord.com/api/webhooks/1/ranking')
  await until('lock released', () => !conn.running)
  manager.disconnect(id)
  await until('offline', () => conn.status === 'offline')
  assert.deepEqual(await scripts.runAction('guild', 'Guild ranking', [id]), { [id]: 'Not ready: offline' })
  manager.shutdown()
  server.close()
}

function deepChat () {
  const line = 'GUILD • ᴄᴇʟᴇꜱᴛɪᴀʟ+ parmegio » cb'
  const nested = [...line].reduceRight((inner, text) => inner ? { text, extra: [inner] } : { text }, null)
  assert.equal(toText(JSON.stringify(nested)), line)
}

async function main () {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'afkclient-'))
  try {
    deepChat(); console.log('ok  deeply nested chat read whole')
    rules(); console.log('ok  reconnect rules and address parsing')
    checksumOrder(); console.log('ok  chat checksum order')
    signedCommandChecksum(); console.log('ok  signed command checksum')
    stepRules(); console.log('ok  scoreboard amounts, steps, server names')
    requestChecks(); console.log('ok  request checks')
    offlineChecks(); console.log('ok  offline alert')
    jobRules(); console.log('ok  job schedules')
    await webhookEdits(); console.log('ok  webhook posts and edits')
    await tokens(path.join(root, 'tokens')); console.log('ok  encrypted token round trip')
    await migration(path.join(root, 'migrated')); console.log('ok  migration from many users to one')
    await site(path.join(root, 'site')); console.log('ok  login, pages, scripts and jobs from the page, data API')
    await endToEnd(path.join(root, 'data')); console.log('ok  connect, chat, menus, scripts, jobs, reconnect rules')
    await guildRules(); console.log('ok  guild menu reading, ranks, pictures')
    await guildFlow(path.join(root, 'guild')); console.log('ok  guild script on a fake server')
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
  process.exit(0)
}

main().catch(err => {
  console.error('FAILED:', err)
  process.exit(1)
})
