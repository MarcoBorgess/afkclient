// A network can drop you in a lobby without disconnecting you. Servers that show their address on the
// scoreboard can be checked: missing for a while means the account is elsewhere, so reconnect.
// Use it only on servers that display their address.

// Any line, or the title, with the address in it; small caps (ᴘʟᴀʏ.ᴇxᴀᴍᴘʟᴇ.ɴᴇᴛ) count.
function showsAddress (sidebar, address, plain) {
  return !!sidebar && [sidebar.title, ...sidebar.lines.map(line => `${line.text} ${line.number}`)].some(text => plain(text).includes(plain(address)))
}

module.exports = {
  description: "Reconnects when no scoreboard line has shown the server's address for a while",
  settings: {
    seconds: { label: 'Seconds without the address before reconnecting', type: 'number', default: 60 },
    address: { label: 'Text to look for', help: 'Empty: the address the account connected to' }
  },
  showsAddress,
  onJoin (ctx) {
    let seen = Date.now()
    ctx.every(1000, () => {
      const address = ctx.settings.address.trim() || ctx.server.host
      // Reconnecting would throw away a captcha in progress.
      if (ctx.holds.captcha || showsAddress(ctx.sidebar(), address, ctx.plain)) seen = Date.now()
      else if (Date.now() - seen > ctx.settings.seconds * 1000) ctx.reconnect('Server address not on the scoreboard')
    })
  }
}
