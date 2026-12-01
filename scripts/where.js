// Where the account really is, which can differ from the address it connected to: read from an address
// on the scoreboard (play.example.com, cobble.minehut.gg) and shown next to its status.
const ADDRESS = /\b[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,}\b/
const NOT_A_SERVER = ['discord', 'youtube', 'twitter', 'tiktok', 'instagram']
const ADDRESS_PREFIXES = ['play', 'mc', 'hub', 'www', 'server', 'store', 'shop', 'lobby']

// options: { nicknames: { site: 'Name' }, hosting: ['minehut', ...], lobby: 'minehut' }
function serverName (sidebar, { nicknames = {}, hosting = [], lobby = '' }, plain) {
  if (!sidebar) return ''
  if (lobby && plain(sidebar.title).trim() === lobby) return lobby[0].toUpperCase() + lobby.slice(1)
  const lines = [plain(sidebar.title), ...sidebar.lines.map(line => plain(`${line.text} ${line.number}`))]
  const found = lines.reverse().flatMap(text => ADDRESS.exec(text)?.[0] ?? [])
  for (const address of found) {
    const parts = address.split('.').slice(0, -1) // without the .gg
    const site = parts.at(-1)
    if (NOT_A_SERVER.includes(site)) continue
    // On a hosting domain the server is the part before it: cobble.minehut.gg is Cobble.
    const name = hosting.includes(site) ? parts.slice(0, -1).filter(part => !ADDRESS_PREFIXES.includes(part)).at(-1) ?? site : site
    return nicknames[name] ?? name[0].toUpperCase() + name.slice(1)
  }
  return sidebar.title.trim()
}

function options (settings) {
  const nicknames = {}
  for (const line of settings.nicknames.split('\n')) {
    const [site, name] = line.split('=').map(part => part.trim())
    if (site && name) nicknames[site.toLowerCase()] = name
  }
  return { nicknames, hosting: settings.hosting.split(',').map(part => part.trim().toLowerCase()).filter(Boolean), lobby: settings.lobby.trim().toLowerCase() }
}

module.exports = {
  description: 'Shows where the account really is, from the address on the scoreboard, next to its status',
  defaultTargets: { all: true },
  settings: {
    nicknames: { label: 'Names to show, one per line: site=Name', type: 'textarea', default: 'cobblestone=Cobble' },
    hosting: { label: 'Hosting domains, the server is the part before them', default: 'minehut, aternos, minefort' },
    lobby: { label: 'Scoreboard title of a lobby, shown as its name', default: 'minehut' }
  },
  serverName,
  options,
  onJoin (ctx) {
    const shown = options(ctx.settings)
    ctx.every(2000, () => ctx.label(serverName(ctx.sidebar(), shown, ctx.plain)))
  }
}
