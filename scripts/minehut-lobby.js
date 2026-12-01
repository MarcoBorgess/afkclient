// Minehut can drop an account in its lobby without disconnecting it; only the scoreboard title (MINEHUT) tells.
// There it is held (out, for jobs and the offline alert), and the command, if set, takes it back.
const RETRY = 15000

module.exports = {
  description: 'While the scoreboard title is MINEHUT, holds the account and sends a command to get back to the server',
  defaultTargets: { all: true },
  settings: {
    command: { label: 'Command in the lobby', help: 'For example /join myserver. Sent again every 15 s until it leaves the lobby. Empty: only hold.' },
    title: { label: 'Scoreboard title of the lobby', default: 'minehut' }
  },
  onJoin (ctx) {
    let sent = 0
    ctx.every(1000, () => {
      const title = ctx.plain(ctx.sidebar()?.title ?? '').trim()
      if (!title || title !== ctx.plain(ctx.settings.title).trim()) return ctx.hold(null)
      ctx.hold('In the Minehut lobby')
      const { command } = ctx.settings
      // In the captcha, chat is the answer: a command there would be typed into it.
      if (!command || ctx.holds.captcha || Date.now() - sent < RETRY) return
      sent = Date.now()
      ctx.log(`In the lobby, sending ${command}`)
      ctx.say(command)
    })
  }
}
