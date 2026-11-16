// From the multi-user layout (users.json, users/<id>/config.json and tokens) to one owner: every user's
// accounts, saved logins and settings are merged, and the old server features become script settings.
// The old files are renamed, not deleted, so nothing is lost if something looks wrong afterwards.
const { createHash, randomUUID } = require('crypto')
const fs = require('fs')
const path = require('path')

const DEFAULT_PORT = 25565
const RANKING_TIMES = ['00:00', '03:00', '06:00', '09:00', '12:00', '15:00', '18:00', '21:00']
const ALL = { all: true, addresses: [], conns: [] }
const tokenPrefix = accountId => createHash('sha256').update(accountId).digest('hex').slice(0, 32) + '_'

const readJson = file => JSON.parse(fs.readFileSync(file, 'utf8'))

function slug (address) {
  const [host, port] = address.split(':')
  return ('buttons-' + `${host}${Number(port) === DEFAULT_PORT ? '' : '-' + port}`.replace(/[^a-z0-9]+/g, '-')).replace(/-+$/, '').slice(0, 40)
}

// Old group buttons, one script per server: each button is an action running its steps.
function buttonsScript (address, buttons) {
  const actions = buttons.map(b => `    ${JSON.stringify(b.label)}: ctx => ctx.steps(${JSON.stringify(b.steps)})`).join(',\n')
  return `// Group buttons for ${address}, moved here from the old Group page. Each action runs steps, one per line:
// a command, "click <slot> <item>", "click all <item>" or "close"; {word} reads that number from the scoreboard.
module.exports = {
  description: ${JSON.stringify(`Group buttons for ${address}`)},
  defaultTargets: { addresses: [${JSON.stringify(address)}] },
  actions: {
${actions}
  }
}
`
}

// @return what was done, for the log, or null when there was nothing to migrate
function migrate (dataDir, { offlineWebhook = '' } = {}) {
  const usersFile = path.join(dataDir, 'users.json')
  if (!fs.existsSync(usersFile) || fs.existsSync(path.join(dataDir, 'config.json'))) return null
  const users = readJson(usersFile)
  const admin = users.find(u => u.admin) ?? users[0]
  if (!admin) return null
  const ordered = [admin, ...users.filter(u => u !== admin)] // the owner's own settings win where two differ

  const accounts = []
  const servers = Object.create(null) // per address: buttons, checkAddress, lobbyCommand
  const tokensDir = path.join(dataDir, 'tokens')
  fs.mkdirSync(tokensDir, { recursive: true })
  for (const user of ordered) {
    const dir = path.join(dataDir, 'users', user.id)
    let config
    try {
      config = readJson(path.join(dir, 'config.json'))
    } catch {
      continue // a user who never added anything
    }
    const tokenFiles = fs.existsSync(path.join(dir, 'tokens')) ? fs.readdirSync(path.join(dir, 'tokens')) : []
    for (const account of config.accounts ?? []) {
      if (accounts.some(a => a.uuid === account.uuid)) continue // one Minecraft account once
      accounts.push(account)
      for (const file of tokenFiles.filter(f => f.startsWith(tokenPrefix(account.id)))) {
        fs.copyFileSync(path.join(dir, 'tokens', file), path.join(tokensDir, file))
      }
    }
    for (const [address, settings] of Object.entries(config.servers ?? {})) servers[address] ??= settings
  }

  const conns = accounts.flatMap(account => account.servers.map(server => ({ server, address: `${server.host}:${server.port}` })))
  const scripts = Object.create(null)
  const store = { guild: {} }
  const jobs = []
  const now = Date.now()

  scripts['offline-alert'] = { targets: ALL, settings: { webhook: offlineWebhook }, overrides: {} }
  scripts['minehut-lobby'] = { targets: ALL, settings: {}, overrides: {} }
  scripts['address-check'] = { targets: { all: false, addresses: Object.keys(servers).filter(a => servers[a].checkAddress), conns: [] }, settings: {}, overrides: {} }
  scripts.guild = { targets: { all: false, addresses: [], conns: [] }, settings: {}, overrides: {} }
  for (const name of ['captcha', 'map-wall', 'where']) scripts[name] = { targets: ALL, settings: {}, overrides: {} }
  const rankingConns = []
  for (const { server, address } of conns) {
    const guild = server.guild ?? {}
    delete server.guild
    if (guild.offlineWebhook !== undefined && guild.offlineWebhook !== offlineWebhook) scripts['offline-alert'].overrides[server.id] = { webhook: guild.offlineWebhook }
    if (servers[address]?.lobbyCommand) scripts['minehut-lobby'].overrides[server.id] = { command: servers[address].lobbyCommand }
    if (guild.track || guild.ranking || guild.rankingWebhook || guild.trackWebhook) {
      scripts.guild.targets.conns.push(server.id)
      scripts.guild.overrides[server.id] = { track: !!guild.track, questsWebhook: guild.trackWebhook ?? '', roleId: guild.roleId ?? '', rankingWebhook: guild.rankingWebhook ?? '' }
      const { announced, wave, rankedAt, rankingMessage, questRankingMessage, allDoneAt } = guild
      store.guild[server.id] = { announced, wave, rankedAt, rankingMessage, questRankingMessage, allDoneAt }
    }
    if (guild.ranking && guild.rankingWebhook) rankingConns.push(server.id)
  }
  if (rankingConns.length) {
    jobs.push({ id: randomUUID(), name: 'Guild ranking every 3 hours', script: 'guild', action: 'Guild ranking', schedule: { type: 'daily', times: RANKING_TIMES, days: [] }, conns: rankingConns, enabled: true, createdAt: now, handled: now, pending: [], last: null })
  }

  const scriptsDir = path.join(dataDir, 'scripts')
  fs.mkdirSync(scriptsDir, { recursive: true })
  const made = []
  for (const [address, { buttons }] of Object.entries(servers)) {
    if (!buttons?.length) continue
    const name = slug(address)
    fs.writeFileSync(path.join(scriptsDir, name + '.js'), buttonsScript(address, buttons))
    scripts[name] = { targets: { all: false, addresses: [address], conns: [] }, settings: {}, overrides: {} }
    made.push(name)
  }

  const { name, salt, hash, cost } = admin
  fs.writeFileSync(path.join(dataDir, 'owner.json'), JSON.stringify({ name, salt, hash, cost }, null, 2))
  fs.writeFileSync(path.join(dataDir, 'config.json'), JSON.stringify({ accounts, reconnect: {}, scripts, store, jobs }, null, 2))
  fs.renameSync(usersFile, usersFile + '.migrated')
  if (fs.existsSync(path.join(dataDir, 'users'))) fs.renameSync(path.join(dataDir, 'users'), path.join(dataDir, 'users.migrated'))
  return `Migrated ${users.length} users into one: ${accounts.length} accounts, ${conns.length} connections, button scripts ${made.join(', ') || 'none'}, ${jobs.length} jobs. The old files are users.json.migrated and users.migrated/.`
}

module.exports = { migrate, buttonsScript, slug, RANKING_TIMES }
