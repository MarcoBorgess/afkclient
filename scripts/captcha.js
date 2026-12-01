// Minehut sends new players to a captcha world (minecraft:captcha) before the server. The account is connected,
// so it can be answered in Launch, but nothing else may send to chat meanwhile: what is typed is the answer.
// The hold keeps jobs, group commands and other scripts off it, and the offline alert counts it as out.
module.exports = {
  description: 'Holds the account while it is in a captcha world: open Launch, read the map and answer in chat',
  defaultTargets: { all: true },
  settings: {
    world: { label: 'World name that means a captcha (regular expression)', default: 'captcha' }
  },
  onJoin (ctx) {
    let pattern
    try {
      pattern = new RegExp(ctx.settings.world || '(?!)', 'i')
    } catch (err) {
      ctx.log(`The world name is not a valid regular expression: ${err.message}`)
      pattern = /captcha/i
    }
    const check = () => ctx.hold(pattern.test(ctx.world) ? 'Captcha: read the map in Launch and answer in chat' : null)
    check()
    ctx.every(1000, check)
  }
}
