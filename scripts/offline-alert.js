// "Caiu" alert: an account that should be in the game (not stopped with Disconnect) and has been out for a few
// minutes straight posts once to the webhook, and again when it is back. Out means not online, or held by a
// script (a captcha, the Minehut lobby).
const CHECK_EVERY = 15000

// Pure, for the self-check: what to post now, if anything. state = { since, alerted }.
function offlineStep (state, { wanted, up }, now, downAfter) {
  if (!wanted) return { state: { since: null, alerted: false }, post: null } // stopped with the button: no alert, no "back"
  if (up) return { state: { since: null, alerted: false }, post: state.alerted ? { kind: 'back', downFor: now - state.since } : null }
  const since = state.since ?? now
  if (!state.alerted && now - since >= downAfter) return { state: { since, alerted: true }, post: { kind: 'down' } }
  return { state: { since, alerted: state.alerted }, post: null }
}

const minutes = ms => `${Math.max(1, Math.round(ms / 60000))} min`

function offlineMessage (post, name, address, reason, downAfter) {
  return post.kind === 'down'
    ? { content: `🔴 **${name}** caiu de ${address} há ${minutes(downAfter)}${reason ? ` — ${reason}` : ''}` }
    : { content: `🟢 **${name}** voltou para ${address} (fora por ${minutes(post.downFor)})` }
}

module.exports = {
  description: 'Posts to Discord when an account has been out of the game for a few minutes, and again when it is back',
  defaultTargets: { all: true },
  settings: {
    webhook: { label: 'Discord webhook', help: 'Empty turns the alert off' },
    minutes: { label: 'Minutes out before posting', type: 'number', default: 3 }
  },
  offlineStep,
  offlineMessage,
  onLoad (ctx) {
    let state = {}
    ctx.every(CHECK_EVERY, () => {
      const { webhook, minutes: wait } = ctx.settings
      const downAfter = Math.max(1, wait) * 60000
      const step = offlineStep(state, { wanted: ctx.wanted, up: ctx.ready }, Date.now(), downAfter)
      state = step.state
      if (!step.post || !webhook) return
      const reason = ctx.online ? Object.values(ctx.holds)[0] : ctx.message
      ctx.webhook(webhook, offlineMessage(step.post, ctx.account.name, ctx.server.address, reason, downAfter))
        .catch(err => ctx.log(`Discord: ${err.message}`))
    })
  }
}
