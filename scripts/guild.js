// Guild tracking for Cobblestone: reads /guild and /guild quests, posts each hour's quests to Discord (edited as
// they are done, with who did them), a quest ranking, and the guild ranking (/stats of every member).
// The ranking every 3 hours is a job: Jobs > "Guild ranking" daily at 00:00, 03:00 ... 21:00.
// The quests are published as "quests" (GET /api/quests), for the CobbleUtils mod's quest box.
// On another server: change the menu texts below (readMembers, readQuests, the chat lines in onJoin).
const path = require('path')
const { createCanvas, loadImage, GlobalFonts } = require('@napi-rs/canvas')

// The host has no fonts installed, so text would come out blank without these.
GlobalFonts.registerFromPath(path.join(APP_DIR, 'fonts', 'inter-400.ttf'), 'Inter')
GlobalFonts.registerFromPath(path.join(APP_DIR, 'fonts', 'inter-700.ttf'), 'Inter')

const ROLE_ID = /^\d{5,25}$/
const SAME_HOUR = 120000 // the countdown is read at slightly different moments
const SKIN_HOST = /^https?:\/\/textures\.minecraft\.net\//
// Changed by the self-check to run in seconds.
const timing = {
  ready: 10000, // in the game this long before the first /guild
  snapshot: 30 * 60000,
  questDelay: 3000,
  questRetries: [10000, 30000],
  statsGap: [6000, 8000], // the server's /stats cooldown is about 5s
  cooldownStep: 2000,
  cooldownMax: 10000,
  maxCooldowns: 8,
  afterReset: 15000, // the new quests need a moment to show up
  menuTimeout: 10000,
  menuTries: [0, 2000, 5000] // /guild quests right after /guild sometimes never opens (p4rme, 2026-11-03)
}
const NUMBER = /(\d[\d,]*(?:\.\d+)?)\s*([kmbt%])?(?![a-z])/i
const between = ([min, max]) => min + Math.random() * (max - min)
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

// ----- reading menus -----

function skinUrl (profile) {
  for (const property of profile?.properties ?? []) {
    if (property.name !== 'textures') continue
    try {
      const url = JSON.parse(Buffer.from(property.value, 'base64').toString('utf8')).textures?.SKIN?.url
      if (SKIN_HOST.test(url ?? '')) return url // the server picks this URL, so only Mojang's skin host is fetched
    } catch {}
  }
  return null
}

// Member heads only: icon heads such as GUILD INFO wear someone's skin without their name on them.
function readMembers (slots) {
  const members = []
  for (const slot of slots) {
    if (slot?.id !== 'player_head') continue
    const text = slot.lines.join('\n')
    // An offline member's head has no name, only a UUID: the title "nxly_ (Offline)" has it. The profile name only
    // counts when the text shows it too: slot 4 (GUILD INFO) wears the server owner's skin.
    const titled = /^(\w{3,16})\s*\((?:online|offline)\)/i.exec(slot.lines[0] ?? '')?.[1]
    const profiled = /^\w{3,16}$/.test(slot.profile?.name ?? '') && text.toLowerCase().includes(slot.profile.name.toLowerCase()) ? slot.profile.name : null
    const name = titled ?? profiled
    if (!name || members.some(m => m.name === name)) continue
    const quests = /(\d[\d,]*)\s+quests?\s+completed/i.exec(text)
    const shown = label => new RegExp(`(\\d[\\d,.]*[kmbt]?)\\s+${label}`, 'i').exec(text)?.[1] ?? null
    members.push({ name, quests: quests ? Number(quests[1].replace(/,/g, '')) : null, crops: shown('crops farmed'), last24h: shown('last 24h'), skin: skinUrl(slot.profile) })
  }
  return members
}

// "GUILD INFO (10/10)" on the /guild menu: how many member heads to wait for; null when not shown.
function memberCount (slots) {
  for (const slot of slots) {
    const match = /^guild info\s*\((\d+)\s*\/\s*\d+\)/i.exec(slot?.lines[0] ?? '')
    if (match) return Number(match[1])
  }
  return null
}

// The /guild quests menu: QUEST INFO (totals and the reset countdown) and the five quests.
function readQuests (slots, now = Date.now()) {
  const info = slots.find(slot => slot && /^quest info$/i.test(slot.lines[0] ?? ''))
  if (!info) return null
  const text = info.lines.join('\n')
  const countdown = /available in[\s\S]*?((?:\d+\s*[hms]\s*)+)/i.exec(text)?.[1] ?? ''
  const seconds = [...countdown.matchAll(/(\d+)\s*([hms])/gi)].reduce((sum, [, n, unit]) => sum + Number(n) * { h: 3600, m: 60, s: 1 }[unit.toLowerCase()], 0)
  const number = label => Number(new RegExp(`${label}:\\D*([\\d,]+)`, 'i').exec(text)?.[1].replace(/,/g, '') ?? NaN)
  const quests = slots.filter(slot => slot && slot !== info && /quest/i.test(slot.lines[0] ?? '') && slot.lines.some(line => /progress:/i.test(line))).map(slot => {
    const rows = slot.lines.filter(line => line.startsWith('|')).map(line => line.replace(/^\|\s*/, ''))
    const progress = /progress:\s*([\d,]+)\s*\/\s*([\d,]+)/i.exec(slot.lines.join('\n'))
    const [done, goal] = progress ? [progress[1], progress[2]].map(n => Number(n.replace(/,/g, ''))) : [0, 1]
    return {
      name: slot.lines[0].replace(/^\W*\([^)]*\)\s*/, '').trim(), // "(⏺) FARMING QUEST #1"
      task: rows.find(row => !/^progress:/i.test(row) && !/guild points/i.test(row)) ?? '',
      points: /([\d,]+)\s*guild points/i.exec(slot.lines.join('\n'))?.[1] ?? '?',
      done: done >= goal
    }
  })
  return { quests, total: number('total quests'), points: number('guild points'), endsAt: seconds ? now + seconds * 1000 : null }
}

// Ties share a place: 15, 15, 14 are #1, #1, #3.
const questRank = (members, member) => 1 + members.filter(m => m.quests > member.quests).length

function questRises (before, after) {
  return after.filter(m => m.quests !== null && before.get(m.name)?.quests != null && m.quests > before.get(m.name).quests)
}

// "Completion 18.1%" or "Total: 257,500", the number after the keyword, else on the next line.
function findValue (lines, keyword) {
  for (const [i, line] of lines.entries()) {
    const at = line.toLowerCase().indexOf(keyword)
    if (at < 0) continue
    const match = NUMBER.exec(line.slice(at + keyword.length)) ?? NUMBER.exec(lines[i + 1] ?? '')
    if (match) return match[0].trim()
  }
  return null
}

function numberValue (shown) {
  const match = shown && NUMBER.exec(shown)
  if (!match) return -1
  return Number(match[1].replace(/,/g, '')) * ({ k: 1e3, m: 1e6, b: 1e9, t: 1e12 }[match[2]?.toLowerCase()] ?? 1)
}

// ----- pictures -----

const BG = '#2b2d31'
const MEDAL = ['#e6b422', '#b8bcc4', '#c07a3e']

async function download (url) {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(10000) })
    return res.ok ? await loadImage(Buffer.from(await res.arrayBuffer())) : null
  } catch {
    return null
  }
}

// The face and hat cut from the skin the /guild head carried, else mc-heads.net (it throttles, so twice), else grey.
async function drawHead (ctx, member, x, y, size) {
  ctx.imageSmoothingEnabled = false
  const skin = member.skin && await download(member.skin)
  if (skin?.width >= 64) {
    ctx.drawImage(skin, 8, 8, 8, 8, x, y, size, size)
    ctx.drawImage(skin, 40, 8, 8, 8, x, y, size, size)
    return
  }
  const avatar = `https://mc-heads.net/avatar/${encodeURIComponent(member.name)}/${size}`
  const image = await download(avatar) ?? await download(avatar)
  if (image) ctx.drawImage(image, x, y, size, size)
  else {
    ctx.fillStyle = '#4e5058'
    ctx.fillRect(x, y, size, size)
  }
}

const GREEN = '#57f287'
const segments = value => typeof value === 'string' ? [[value, null]] : value

// Pieces of one line in their own colors, the whole line centered or left-aligned at x.
function drawLine (ctx, value, x, y, font, color, center) {
  ctx.font = font
  ctx.textAlign = 'left'
  const parts = segments(value)
  let left = center ? x - parts.reduce((width, [text]) => width + ctx.measureText(text).width, 0) / 2 : x
  for (const [text, own] of parts) {
    ctx.fillStyle = own ?? color
    ctx.fillText(text, left, y)
    left += ctx.measureText(text).width
  }
}

const shown = value => value ?? '?'
const COMPLETION_LAYOUT = {
  title: 'Guild Ranking',
  top: p => [`Completion: ${shown(p.completion)}`, `Crops: ${shown(p.crops)}`],
  columns: [['COMPLETION', 520, p => shown(p.completion)], ['CROPS FARMED', 700, p => shown(p.crops)]]
}

function questLayout (players, footer) {
  const count = p => [[String(shown(p.quests)), null], ...(p.delta ? [[` (+${p.delta})`, GREEN]] : [])]
  return {
    title: 'Guild Quests',
    top: p => [[['Quests: ', null], ...count(p)], `Crops: ${shown(p.crops)}`],
    columns: [['QUESTS', 430, count], ['CROPS FARMED', 590, p => shown(p.crops)], ['LAST 24H', 760, p => shown(p.last24h)]],
    place: (p, i) => questRank(players, p),
    footer
  }
}

// Same layout as CobbleUtils: the top three on a podium, everyone else listed below.
async function podiumImage (players, layout = COMPLETION_LAYOUT) {
  const W = 900
  const BASE = 470
  const ROW = 44
  const rest = Math.max(0, players.length - 3)
  const H = BASE + 30 + (rest ? 34 + rest * ROW : 0) + (layout.footer ? 40 : 0)
  const canvas = createCanvas(W, H)
  const ctx = canvas.getContext('2d')
  ctx.fillStyle = BG
  ctx.fillRect(0, 0, W, H)
  drawLine(ctx, layout.title, W / 2, 50, 'bold 30px Inter', '#ffffff', true)

  const spots = [[1, 210, 125], [0, 450, 170], [2, 690, 95]] // place, center, block height: 2nd, 1st, 3rd
  for (const [place, cx, block] of spots) {
    const p = players[place]
    if (!p) continue
    const top = BASE - block
    ctx.fillStyle = MEDAL[place]
    ctx.beginPath()
    ctx.roundRect(cx - 100, top, 200, block + 10, 7)
    ctx.fill()
    drawLine(ctx, String(place + 1), cx, top + Math.min(block, 120) / 2 + 24, 'bold 64px Inter', 'rgba(0,0,0,0.35)', true)
    const size = place === 0 ? 120 : 96
    await drawHead(ctx, p, cx - size / 2, top - 88 - size, size)
    ctx.strokeStyle = MEDAL[place]
    ctx.lineWidth = 3
    ctx.strokeRect(cx - size / 2, top - 88 - size, size, size)
    const [first, second] = layout.top(p)
    drawLine(ctx, p.name, cx, top - 60, 'bold 22px Inter', '#ffffff', true)
    drawLine(ctx, first, cx, top - 36, 'bold 20px Inter', '#ffffff', true)
    drawLine(ctx, second, cx, top - 14, '16px Inter', '#b5bac1', true)
  }

  let y = BASE + 40
  if (rest) {
    for (const [label, x] of [['#', 60], ['PLAYER', 150], ...layout.columns]) drawLine(ctx, label, x, y, 'bold 14px Inter', '#80848e')
    for (let i = 3; i < players.length; i++) {
      const p = players[i]
      const rowTop = y + 10 + (i - 3) * ROW
      if (i % 2 === 1) {
        ctx.fillStyle = '#313338'
        ctx.fillRect(40, rowTop, W - 80, ROW)
      }
      await drawHead(ctx, p, 100, rowTop + 6, 32)
      const text = rowTop + 28
      drawLine(ctx, `#${layout.place?.(p, i) ?? i + 1}`, 52, text, 'bold 18px Inter', '#b5bac1')
      drawLine(ctx, p.name, 150, text, 'bold 18px Inter', '#ffffff')
      layout.columns.forEach(([, x, value], column) => drawLine(ctx, value(p), x, text, `${column ? '' : 'bold '}18px Inter`, '#ffffff'))
    }
    y += 10 + rest * ROW
  }
  if (layout.footer) drawLine(ctx, layout.footer, W / 2, y + 40, '18px Inter', '#b5bac1', true)
  return canvas.encode('png')
}

// The hour's tasks as announced, to notice a reroll (one every 15 minutes, nothing in chat says so).
const rerollState = quests => ({ tasks: Object.fromEntries(quests.map(q => [q.name, q.task])), rerolled: {} })

// @return the quests whose task changed since the last read ("Farming #1: A -> B"); wave.rerolled keeps the old task
function trackRerolls (wave, quests) {
  wave.tasks ??= {}
  wave.rerolled ??= {}
  const changed = []
  for (const q of quests) {
    const before = wave.tasks[q.name]
    if (before && before !== q.task) {
      wave.rerolled[q.name] = before
      changed.push(`${q.name}: ${before} -> ${q.task}`)
    }
    wave.tasks[q.name] = q.task
  }
  return changed
}

// The hour's message: text, so the role ping works and it reads well on a phone. Posted at the reset, then edited:
// a done quest gets a check and who did it (doers: task -> names, from the chat line and the /guild count),
// a rerolled one what it was before (rerolled: quest name -> old task; the server does not say who).
function questsMessage ({ quests, endsAt }, previous, points, roleId, doers = {}, rerolled = {}) {
  const icon = name => /farm/i.test(name) ? '⛏' : /mob/i.test(name) ? '⚔' : /play/i.test(name) ? '⏱' : '•'
  const label = name => name.replace(/\s*quest\s*/i, ' ').trim().toLowerCase().replace(/^\w/, c => c.toUpperCase())
  const markdown = text => String(text).replace(/[_*~`|\\]/g, c => `\\${c}`) // nicks like _raysz must not turn italic
  const doer = q => Object.entries(doers).find(([task]) => task.toLowerCase() === q.task.toLowerCase())?.[1]
  const was = q => rerolled[q.name] ? ` · 🔄 era ~~${rerolled[q.name]}~~` : ''
  const line = q => q.done
    ? `✅ **${label(q.name)}** — ~~${q.task}~~ · ${q.points} pts${doer(q) ? ` — **${markdown(doer(q))}**` : ''}${was(q)}`
    : `${icon(q.name)} **${label(q.name)}** — ${q.task} · ${q.points} pts${was(q)}`
  const until = endsAt ? ` (até ${new Date(endsAt - 3 * 3600000).toISOString().slice(11, 16)})` : ''
  const lastHour = previous?.quests.filter(q => !/play/i.test(q.name ?? '')) // playtime left out, as in the ranking
  const footer = [lastHour ? `Hora passada: ${lastHour.filter(q => q.done).length}/${lastHour.length} feitas` : '', Number.isFinite(points) ? `Guild Points ${points}` : ''].filter(Boolean).join(' · ')
  return {
    content: roleId ? `<@&${roleId}>` : '',
    allowed_mentions: { roles: roleId ? [roleId] : [] },
    embeds: [{
      title: `🆕 Novas quests da guilda${until}`,
      description: quests.map(line).join('\n'),
      color: 0x5865f2,
      ...(footer ? { footer: { text: footer } } : {})
    }]
  }
}

const hourFooter = (hour, points) => {
  const counted = hour.quests.filter(q => !/play/i.test(q.name))
  return `Quests da hora: ${counted.filter(q => q.done).length}/${counted.length} · Guild Points ${points}`
}

// ----- running on a connection -----

// What one account knows between joins: the members and quests last read. Lost on a restart, like before.
const memory = new Map()

// Everything below works through ctx; onJoin and the actions each pass their own.
function guildOf (ctx) {
  const known = memory.get(ctx.id) ?? memory.set(ctx.id, { members: new Map(), quests: null, cooldownAt: 0, refusedAt: 0, waveShown: '' }).get(ctx.id)
  const state = ctx.store // saved: announced, wave, rankedAt, rankingMessage, questRankingMessage, allDoneAt
  const settings = ctx.settings
  const roleId = ROLE_ID.test(settings.roleId.trim()) ? settings.roleId.trim() : ''
  const waitMenu = (wanted, gaveUp) => ctx.waitForMenu(menu => wanted(menu), { timeout: timing.menuTimeout, gaveUp })

  async function readGuild () {
    ctx.closeMenu()
    ctx.say('/guild')
    // The heads arrive row by row: wait for as many as "GUILD INFO (10/10)" says, or the ranking had only the first 5.
    let partial = null
    let expected = null
    const members = await waitMenu(({ slots }) => {
      const found = readMembers(slots)
      expected = memberCount(slots)
      if (found.length) partial = found
      return found.length && (!expected || found.length >= expected) ? found : null
    })
    ctx.closeMenu()
    if (!members && partial) ctx.log(`/guild showed ${partial.length} of ${expected ?? '?'} members, using those`)
    if (!(members ?? partial)) throw new Error('/guild showed no member heads')
    return members ?? partial
  }

  const remember = members => { known.members = new Map(members.map(m => [m.name, m])) }

  // Asked again when it does not open: each try first closes whatever is open, so a menu that came late is not left up.
  async function readQuestMenu () {
    for (const delay of timing.menuTries) {
      await sleep(delay)
      ctx.closeMenu()
      ctx.say('/guild quests')
      const found = await waitMenu(({ slots }) => readQuests(slots))
      ctx.closeMenu()
      if (found?.quests.length) return found
      ctx.log('/guild quests showed no quests, trying again')
    }
    throw new Error('/guild quests showed no quests')
  }

  // One message, edited every time (a new webhook or a deleted message starts a new one), in the ranking
  // channel with the 3-hour ranking; the quests channel only while no ranking webhook is set.
  async function postQuestRanking (members, baseline, footer) {
    const players = members.map(m => ({ ...m, delta: m.quests - (baseline.get(m.name) ?? m.quests) }))
      .sort((a, b) => b.quests - a.quests || b.delta - a.delta)
    state.questRankingMessage = await ctx.webhook(settings.rankingWebhook || settings.questsWebhook, {
      embeds: [{ title: 'Quest Ranking', color: 0xe6b422, timestamp: new Date().toISOString(), image: { url: 'attachment://quests.png' } }]
    }, { png: await podiumImage(players, questLayout(players, footer)), filename: 'quests.png', messageId: state.questRankingMessage }) ?? state.questRankingMessage
    ctx.save()
    ctx.log('Quest ranking updated')
  }

  // After every /guild quests read: the reset message once per hour, the quest ranking whenever
  // someone did a quest since the last one and the hour is over or all its quests are done.
  async function questsRead (found, members) {
    const previous = known.quests
    found.readAt = Date.now()
    known.quests = found
    ctx.publish('quests', { endsAt: found.endsAt, readAt: found.readAt, quests: found.quests.map(({ name, task, done }) => ({ name, task, done })) })
    const newHour = found.endsAt && Math.abs(found.endsAt - (state.announced ?? 0)) > SAME_HOUR
    const counted = quests => quests.filter(q => !/play/i.test(q.name)) // playtime never holds the quest ranking back
    const allDone = counted(found.quests).every(q => q.done)
    if (newHour) {
      state.announced = found.endsAt
      state.wave = null // the old hour's message is never edited with the new quests, even if this post fails
      ctx.save()
      // previous is only the last hour when it was read before this hour began
      const last = previous?.endsAt && Math.abs(previous.endsAt - found.endsAt) > SAME_HOUR ? { quests: previous.quests.map(q => ({ name: q.name, done: q.done })) } : null
      const message = questsMessage(found, last, found.points, roleId)
      state.wave = { endsAt: found.endsAt, last, doers: {}, ...rerollState(found.quests), messageId: await ctx.webhook(settings.questsWebhook, message) }
      known.waveShown = JSON.stringify(message)
      ctx.save()
      ctx.log(`New quests posted: ${found.quests.map(q => q.task).join(', ')}`)
    } else if (state.wave?.messageId) { // the wave is always the announced hour's: set together above
      const rerolls = trackRerolls(state.wave, found.quests)
      if (rerolls.length) {
        ctx.save()
        ctx.log(`Rerolled: ${rerolls.join(', ')}`)
      }
      const message = questsMessage(found, state.wave.last, found.points, roleId, state.wave.doers, state.wave.rerolled)
      const shownNow = JSON.stringify(message)
      if (shownNow !== known.waveShown) {
        const messageId = await ctx.webhook(settings.questsWebhook, message, { messageId: state.wave.messageId })
        known.waveShown = shownNow
        if (messageId && messageId !== state.wave.messageId) {
          state.wave.messageId = messageId
          ctx.save()
        }
      }
    }
    if (found.endsAt) known.onEndsAt?.(found.endsAt)
    // Saved, not in memory: a restart no longer forgets the quests done since the last ranking.
    const counts = () => Object.fromEntries(members.map(m => [m.name, m.quests]))
    if (!state.rankedAt) {
      state.rankedAt = counts()
      ctx.save()
      return
    }
    const baseline = new Map(Object.entries(state.rankedAt))
    if ((newHour || (allDone && state.allDoneAt !== found.endsAt)) && members.some(m => m.quests > (baseline.get(m.name) ?? m.quests))) {
      if (allDone) state.allDoneAt = found.endsAt
      const shownHour = allDone && !newHour ? found : previous ?? found
      await postQuestRanking(members, baseline, hourFooter(shownHour, found.points))
      state.rankedAt = counts()
      ctx.save()
    }
  }

  // The members are kept even when the quests menu fails.
  async function readAgain () {
    const found = await ctx.exclusive(async () => {
      remember(await readGuild())
      return readQuestMenu()
    })
    await questsRead(found, [...known.members.values()])
  }

  // completedTasks: "Farm 3,000 Melon" from the chat, waiting for /guild to say who did it
  async function checkQuests (completedTasks, onFirst) {
    for (const delay of [0, ...timing.questRetries]) {
      await sleep(delay)
      if (delay === 0) onFirst() // later completions get a check of their own
      const before = known.members
      const members = await ctx.exclusive(readGuild)
      remember(members)
      if (!before.size) return ctx.log('Quest completed, but there was nothing to compare with yet')
      const rises = questRises(before, members)
      if (!rises.length) continue
      // One rise per task: in order. Otherwise every task gets every name, the counts cannot tell them apart.
      const tasks = completedTasks.splice(0)
      const names = rises.map(m => m.name)
      if (state.wave) tasks.forEach((task, i) => { state.wave.doers[task] = tasks.length === names.length ? names[i] : names.join(', ') })
      ctx.save()
      ctx.log(`${names.join(', ')} completed ${tasks.join(', ') || 'a quest'}`)
      // Edits the hour's message, and was it the hour's last quest?
      await questsRead(await ctx.exclusive(readQuestMenu), members)
      return
    }
    completedTasks.length = 0
    ctx.log('Quest completed, but nobody went up')
  }

  async function statsOf (name) {
    for (let cooldowns = 0, cooldown = 0; ; cooldowns++) {
      const sentAt = Date.now()
      ctx.say(`/stats ${name}`)
      const result = await waitMenu(
        menu => ctx.plain(menu.title).trim() === `${name.toLowerCase()}'s stats` && menu.slots,
        () => known.cooldownAt >= sentAt ? 'cooldown' : known.refusedAt >= sentAt ? 'refused' : null)
      ctx.closeMenu()
      if (result !== 'cooldown') return Array.isArray(result) ? result : null
      if (cooldowns >= timing.maxCooldowns) return null
      cooldown = Math.min(cooldown + timing.cooldownStep, timing.cooldownMax)
      await sleep(cooldown + Math.random() * 700)
    }
  }

  async function ranking () {
    if (!settings.rankingWebhook) throw new Error('Set the ranking webhook first')
    const players = await ctx.exclusive(async () => {
      const members = await readGuild()
      remember(members)
      const players = []
      for (const member of members) {
        await sleep(between(timing.statsGap))
        ctx.log(`Ranking: /stats ${member.name} (${players.length + 1}/${members.length})`)
        const slots = await statsOf(member.name) ?? []
        const of = item => slots.filter(slot => slot?.id === item).flatMap(slot => slot.lines)
        players.push({ ...member, completion: findValue(of('beacon'), 'completion'), crops: findValue(of('wheat'), 'total') })
      }
      return players
    })
    players.sort((a, b) => numberValue(b.completion) - numberValue(a.completion))
    state.rankingMessage = await ctx.webhook(settings.rankingWebhook, { // one message, edited every time
      embeds: [{ title: 'Guild Ranking', color: 0xe6b422, timestamp: new Date().toISOString(), image: { url: 'attachment://ranking.png' } }]
    }, { png: await podiumImage(players), filename: 'ranking.png', messageId: state.rankingMessage }) ?? state.rankingMessage
    ctx.save()
    const missing = players.filter(p => p.completion === null).length
    return `Ranking sent: ${players.length} players${missing ? `, ${missing} without Completion` : ''}`
  }

  // The quest ranking now, from a fresh /guild. The "+N" baseline is left alone, so the hour's own
  // ranking still shows everything done since the last one.
  async function questRankingNow () {
    if (!settings.rankingWebhook && !settings.questsWebhook) throw new Error('Set the ranking webhook first')
    const members = await ctx.exclusive(readGuild)
    remember(members)
    await postQuestRanking(members, new Map(Object.entries(state.rankedAt ?? {})), known.quests ? hourFooter(known.quests, known.quests.points) : '')
    return 'Quest ranking updated'
  }

  return { known, readAgain, checkQuests, ranking, questRankingNow }
}

module.exports = {
  description: 'Cobblestone guild: the hour\'s quests and who did them on Discord, quest and guild rankings, quests for CobbleUtils',
  settings: {
    track: { label: 'Rastrear Guilda', type: 'checkbox', help: 'Reads /guild when the account gets in the game and every 30 minutes' },
    questsWebhook: { label: 'Webhook das quests', help: 'One message per hour, edited as quests are done' },
    roleId: { label: 'ID do cargo para pingar', help: 'Pinged with each hour\'s new quests. Discord: Developer Mode on, right-click the role, Copy Role ID' },
    rankingWebhook: { label: 'Webhook do ranking', help: 'Both rankings, each one message edited in place' }
  },
  timing,
  readMembers,
  memberCount,
  readQuests,
  questRank,
  questRises,
  findValue,
  numberValue,
  podiumImage,
  questLayout,
  questsMessage,
  trackRerolls,
  skinUrl,
  onJoin (ctx) {
    const { track, questsWebhook } = ctx.settings
    if (!track) return
    if (!questsWebhook) return ctx.log('Rastrear Guilda needs the quests webhook')
    const guild = guildOf(ctx)
    const fail = what => err => ctx.log(`${what} failed: ${err.message}`)
    let checkPending = false
    let resetPending = false
    let cancelReset = () => {}
    const completedTasks = []
    guild.known.onEndsAt = endsAt => {
      cancelReset()
      cancelReset = ctx.after(Math.max(0, endsAt - Date.now()) + timing.afterReset, () => guild.readAgain().catch(fail('Reading /guild quests')))
    }

    ctx.on('message', message => {
      const raw = message.toString()
      const text = ctx.plain(raw)
      if (text.includes('wait a moment before using /stats')) guild.known.cooldownAt = Date.now()
      if (text.includes('view that player') && text.includes('stats')) guild.known.refusedAt = Date.now()
      const completed = /guild quest complete:\s*(.+?)\s*$/i.exec(raw)
      if (completed) completedTasks.push(completed[1])
      if (text.includes('guild quest complete') && !checkPending) {
        checkPending = true
        ctx.after(timing.questDelay, () => guild.checkQuests(completedTasks, () => { checkPending = false }).catch(fail('Quest check')))
      }
      // "GUILDS • New guild quests have become available!" The countdown timer stays as the fallback.
      if (text.includes('new guild quests have become available') && !resetPending) {
        resetPending = true
        ctx.after(timing.questDelay, () => {
          resetPending = false
          return guild.readAgain().catch(fail('Reading /guild quests'))
        })
      }
    })

    // In the game (not in a lobby or captcha, scoreboard shown) for a moment, then every 30 minutes.
    let readySince = 0
    let lastSnapshot = 0
    ctx.every(1000, () => {
      if (!ctx.ready || !ctx.sidebar()) {
        readySince = 0
        return
      }
      readySince ||= Date.now()
      if (Date.now() - readySince < timing.ready || Date.now() - lastSnapshot < timing.snapshot) return
      lastSnapshot = Date.now()
      guild.readAgain().catch(fail('Reading /guild'))
    })
  },
  actions: {
    'Guild ranking': ctx => guildOf(ctx).ranking(),
    'Quest ranking': ctx => guildOf(ctx).questRankingNow()
  }
}
