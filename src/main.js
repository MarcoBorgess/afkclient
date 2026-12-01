const path = require('path')
const { Manager } = require('./bots')
const { Scripts } = require('./scripts')
const { Jobs } = require('./jobs')
const { Owner } = require('./owner')
const { migrate } = require('./migrate')
const { startServer } = require('./server')
const { createTokenStore } = require('./tokenCache')
const { WEBHOOK } = require('./webhook')

const PORT = Number(process.env.PORT ?? 25599)
const HOST = process.env.HOST ?? '127.0.0.1'
const LOCAL = HOST === '127.0.0.1'
const IP_CHECK = 10 * 60000
const DATA_DIR = process.env.DATA_DIR ?? path.join(__dirname, '..', 'data')
const allowedHosts = process.env.PUBLIC_HOSTS?.split(',').map(host => host.trim().toLowerCase()).filter(Boolean) ??
  (LOCAL ? [`127.0.0.1:${PORT}`, `localhost:${PORT}`] : null)

function stop (message) {
  console.error(`${new Date().toISOString()} ${message}`)
  process.exit(1)
}

if (!allowedHosts?.length) stop('Set PUBLIC_HOSTS to the address of this site, for example afkparmegio.squareweb.app')
if ((process.env.TOKEN_KEY ?? '').length < 32) stop('Set TOKEN_KEY to a random value of at least 32 characters')

async function main () {
  // Env, not code: the repo is public and a webhook URL lets anyone post to the channel.
  const offlineWebhook = WEBHOOK.test(process.env.OFFLINE_WEBHOOK?.trim() ?? '') ? process.env.OFFLINE_WEBHOOK.trim() : ''
  const migrated = migrate(DATA_DIR, { offlineWebhook })
  if (migrated) console.log(`${new Date().toISOString()} ${migrated}`)

  const owner = await Owner.open({ dataDir: DATA_DIR, adminName: process.env.ADMIN_USER, adminPassword: process.env.ADMIN_PASSWORD })
  const manager = new Manager({ dataDir: DATA_DIR, tokens: createTokenStore(path.join(DATA_DIR, 'tokens'), process.env.TOKEN_KEY) })
  const scripts = new Scripts(manager, { dir: path.join(DATA_DIR, 'scripts'), publishedFile: path.join(DATA_DIR, 'published.json') })
  scripts.load()
  const jobs = new Jobs(manager, scripts)
  jobs.start()

  // Servers limit accounts per IP, and the host can change this one, so the page shows it.
  async function checkOutgoingIp () {
    try {
      const res = await fetch('https://api.ipify.org', { signal: AbortSignal.timeout(10000) })
      const ip = (await res.text()).trim()
      if (ip !== manager.outgoingIp) console.log(`${new Date().toISOString()} Outgoing IP: ${ip}`)
      manager.outgoingIp = ip
    } catch {} // only informative, and retried below
  }

  function quit () {
    jobs.stop()
    manager.shutdown()
    setTimeout(() => process.exit(0), 500) // lets the disconnect packets go out
  }

  // QUESTS_TOKEN is the old name, still read so a deploy keeps working without touching its settings.
  const server = startServer({ owner, manager, scripts, jobs }, { port: PORT, host: HOST, allowedHosts, secure: !LOCAL, dataToken: process.env.DATA_TOKEN ?? process.env.QUESTS_TOKEN })

  server.on('listening', () => {
    console.log(`${new Date().toISOString()} AFK Client is running on ${HOST}:${PORT}`)
    manager.autoConnectAll()
    checkOutgoingIp()
    setInterval(checkOutgoingIp, IP_CHECK).unref()
    // heap = JS objects, external = Buffers and native (chunks, canvas): tells which side grows when RSS climbs.
    setInterval(() => {
      const mb = n => Math.round(n / 1048576)
      const { rss, heapUsed, heapTotal, external } = process.memoryUsage()
      console.log(`${new Date().toISOString()} Memory: rss ${mb(rss)} MB, heap ${mb(heapUsed)}/${mb(heapTotal)} MB, external ${mb(external)} MB`)
    }, IP_CHECK).unref()
  })

  process.on('SIGINT', quit)
  process.on('SIGTERM', quit)
}

// One bad packet from one server, or one script's mistake, must not drop every other account.
process.on('uncaughtException', err => console.error(new Date().toISOString(), 'Unexpected error:', err))
process.on('unhandledRejection', err => console.error(new Date().toISOString(), 'Unexpected error:', err))

main().catch(err => stop(err.message))
