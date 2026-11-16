// Jobs: a script action run on a schedule, on every connection the script runs on (or a chosen few).
// A connection that is not ready when the job is due (offline, reconnecting, held by a captcha) gets it
// once when it is ready again; several missed runs make one.
const { randomUUID } = require('crypto')

const MINUTE = 60000
const DAY = 86400000
const BRASILIA = -3 * 3600000 // no daylight saving since 2019; times on the page are Brasília's
const TICK = 5000
const TIME = /^([01]\d|2[0-3]):([0-5]\d)$/

function cleanSchedule (schedule) {
  const type = schedule?.type
  if (type === 'every') {
    const minutes = Number(schedule.minutes)
    if (!Number.isInteger(minutes) || minutes < 1 || minutes > 7 * 24 * 60) throw new Error('Every: 1 minute to 7 days, in whole minutes')
    return { type, minutes }
  }
  if (type === 'daily') {
    const times = [...new Set((Array.isArray(schedule.times) ? schedule.times : String(schedule.times ?? '').split(/[\s,]+/)).map(t => String(t).trim()).filter(Boolean))].sort()
    if (!times.length || times.length > 48 || !times.every(t => TIME.test(t))) throw new Error('Daily: one or more times like 08:00, 20:30')
    const days = [...new Set((schedule.days ?? []).map(Number))].sort()
    if (!days.every(d => Number.isInteger(d) && d >= 0 && d <= 6)) throw new Error('Days are 0 (Sunday) to 6 (Saturday)')
    return { type, times, days: days.length === 7 ? [] : days } // none or all: every day
  }
  if (type === 'once') {
    const at = Number(schedule.at)
    if (!Number.isFinite(at) || at <= 0) throw new Error('Once: pick a date and time')
    return { type, at }
  }
  throw new Error('A schedule is every, daily or once')
}

// The day's scheduled moments, newest first, from Brasília midnight `day` (in Brasília ms).
function momentsOf (schedule, day) {
  const weekday = new Date(day).getUTCDay()
  if (schedule.days.length && !schedule.days.includes(weekday)) return []
  return schedule.times.map(time => {
    const [, h, m] = TIME.exec(time)
    return day + Number(h) * 3600000 + Number(m) * MINUTE - BRASILIA
  }).reverse()
}

// The newest scheduled moment after `since` and not after `now`, or null: what is due now.
function lastDue (schedule, now, since) {
  if (schedule.type === 'every') {
    const period = schedule.minutes * MINUTE
    return now - since >= period ? since + Math.floor((now - since) / period) * period : null
  }
  if (schedule.type === 'once') return schedule.at > since && schedule.at <= now ? schedule.at : null
  const today = Math.floor((now + BRASILIA) / DAY) * DAY
  for (let back = 0; back <= 7; back++) {
    for (const moment of momentsOf(schedule, today - back * DAY)) {
      if (moment <= now) return moment > since ? moment : null // older ones are older still
    }
  }
  return null
}

// For the page: when it runs next.
function nextDue (schedule, now, since) {
  if (schedule.type === 'every') {
    const period = schedule.minutes * MINUTE
    return since + (Math.floor(Math.max(0, now - since) / period) + 1) * period
  }
  if (schedule.type === 'once') return schedule.at > now ? schedule.at : null
  const today = Math.floor((now + BRASILIA) / DAY) * DAY
  for (let ahead = 0; ahead <= 7; ahead++) {
    const moments = momentsOf(schedule, today + ahead * DAY).reverse()
    const found = moments.find(moment => moment > now)
    if (found) return found
  }
  return null
}

class Jobs {
  constructor (manager, scripts, { now = () => Date.now() } = {}) {
    this.manager = manager
    this.scripts = scripts
    this.now = now
    this.running = new Set() // `${jobId}\n${connId}`
  }

  get list () {
    return this.manager.config.jobs
  }

  start () {
    this.timer = setInterval(() => this.tick(), TICK)
    this.timer.unref()
  }

  stop () {
    clearInterval(this.timer)
  }

  job (id) {
    const job = this.list.find(j => j.id === id)
    if (!job) throw new Error('Unknown job')
    return job
  }

  save (values) {
    const name = String(values?.name ?? '').trim().slice(0, 60)
    if (!name) throw new Error('A job needs a name')
    const script = String(values.script ?? '')
    const action = String(values.action ?? '')
    if (!this.scripts.actions(script).includes(action)) throw new Error(`${script || 'That script'} has no action ${action}`)
    const schedule = cleanSchedule(values.schedule)
    const conns = (Array.isArray(values.conns) ? values.conns : []).map(String).filter(id => this.manager.conns.has(id))
    const now = this.now()
    const existing = values.id ? this.job(values.id) : null
    const job = existing ?? { id: randomUUID(), createdAt: now, handled: now, pending: [], last: null }
    // A new schedule starts from now: switching to "daily 08:00" at noon must not run the morning's one.
    if (existing && JSON.stringify(existing.schedule) !== JSON.stringify(schedule)) job.handled = now
    Object.assign(job, { name, script, action, schedule, conns, enabled: values.enabled !== false })
    if (!existing) this.list.push(job)
    this.manager.save()
    return job.id
  }

  remove (id) {
    this.job(id)
    this.manager.config.jobs = this.list.filter(j => j.id !== id)
    this.manager.save()
  }

  removeScript (name) {
    this.manager.config.jobs = this.list.filter(j => j.script !== name)
    this.manager.save()
  }

  // Its connections: the chosen ones, else every connection the script runs on.
  targets (job) {
    const running = this.scripts.instancesOf(job.script).map(instance => instance.conn.server.id)
    return job.conns.length ? running.filter(id => job.conns.includes(id)) : running
  }

  runNow (id) {
    const job = this.job(id)
    job.pending = [...new Set([...job.pending, ...this.targets(job)])]
    this.manager.save()
    this.tick()
  }

  tick (now = this.now()) {
    let changed = false
    for (const job of this.list) {
      if (!job.enabled) continue
      const due = lastDue(job.schedule, now, job.handled)
      if (due === null) continue
      job.handled = due
      job.pending = [...new Set([...job.pending, ...this.targets(job)])]
      if (job.schedule.type === 'once') job.enabled = false
      changed = true
    }
    for (const job of this.list) {
      for (const connId of [...job.pending]) {
        const conn = this.manager.conns.get(connId)
        const key = `${job.id}\n${connId}`
        if (!conn || !this.scripts.instances.has(`${job.script}\n${connId}`)) { // gone, or the script left it
          job.pending = job.pending.filter(id => id !== connId)
          changed = true
          continue
        }
        if (this.running.has(key) || !this.manager.isReady(conn) || this.scripts.isBusy(job.script, connId, job.action)) continue
        job.pending = job.pending.filter(id => id !== connId)
        changed = true
        this.running.add(key)
        Promise.resolve() // an action deleted from the script since must not throw out of the timer
          .then(() => this.scripts.runAction(job.script, job.action, [connId]))
          .then(results => results[connId], err => `Failed: ${err.message}`)
          .then(result => {
            job.last = { at: this.now(), results: { ...job.last?.results, [connId]: result } }
            this.manager.save()
          })
          .finally(() => this.running.delete(key))
      }
    }
    if (changed) this.manager.save()
  }

  view () {
    const now = this.now()
    return this.list.map(job => ({ ...job, next: job.enabled ? nextDue(job.schedule, now, job.handled) : null }))
  }
}

module.exports = { Jobs, cleanSchedule, lastDue, nextDue }
