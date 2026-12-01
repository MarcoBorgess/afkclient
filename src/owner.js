// The one login of the site. ADMIN_USER + ADMIN_PASSWORD create it on the first start, and stay
// the way back in after the password was changed on the page.
const { createHash, randomBytes, scrypt, timingSafeEqual } = require('crypto')
const fs = require('fs')
const path = require('path')
const { promisify } = require('util')

const hashWith = promisify(scrypt)
const KEY_LENGTH = 64
const COST = 2 ** 17
const OLD_COST = 2 ** 14 // hashes stored without a cost; replaced at their next login
const MAX_MEMORY = 256 * 1024 * 1024
const MIN_PASSWORD = 12
const MAX_PASSWORD = 200
const MAX_HASHING = 2 // leaves threads free: DNS lookups for the accounts use the same pool
const SESSION_LIFE = 30 * 24 * 3600000
const NAME = /^[a-z0-9_.-]{2,32}$/

function fail (message, status) {
  return Object.assign(new Error(message), { status })
}

function checkPassword (password) {
  if (typeof password !== 'string' || password.length < MIN_PASSWORD || password.length > MAX_PASSWORD) {
    throw new Error(`A password is ${MIN_PASSWORD} to ${MAX_PASSWORD} characters`)
  }
}

// Same length whatever the input, so timingSafeEqual can compare the recovery password.
const digest = text => createHash('sha256').update(String(text)).digest()

async function hashPassword (password) {
  const salt = randomBytes(16).toString('hex')
  return { salt, cost: COST, hash: (await hashWith(password, salt, KEY_LENGTH, { N: COST, maxmem: MAX_MEMORY })).toString('hex') }
}

async function passwordMatches (password, { salt, hash, cost = OLD_COST }) {
  return timingSafeEqual(await hashWith(String(password), salt, KEY_LENGTH, { N: cost, maxmem: MAX_MEMORY }), Buffer.from(hash, 'hex'))
}

class Owner {
  // Async: the first start hashes ADMIN_PASSWORD.
  static async open ({ dataDir, adminName, adminPassword }) {
    const owner = new Owner(dataDir, adminName, adminPassword)
    if (!owner.saved) {
      if (!adminName || !adminPassword) throw new Error('Set ADMIN_USER and ADMIN_PASSWORD to create the login')
      const name = String(adminName).trim().toLowerCase()
      if (!NAME.test(name)) throw new Error('ADMIN_USER is 2 to 32 letters, numbers, dots, dashes or underscores')
      checkPassword(adminPassword)
      owner.saved = { name, ...await hashPassword(adminPassword) }
      owner.save()
    }
    return owner
  }

  constructor (dataDir, adminName, adminPassword) {
    this.file = path.join(dataDir, 'owner.json')
    this.hashing = 0
    // shortcut: sessions live in memory, so a restart asks to log in again; store them if that gets annoying.
    this.sessions = new Map()
    fs.mkdirSync(dataDir, { recursive: true })
    try {
      this.saved = JSON.parse(fs.readFileSync(this.file, 'utf8'))
    } catch (err) {
      if (err.code !== 'ENOENT') throw new Error(`Cannot read ${this.file}: ${err.message}`)
      this.saved = null
    }
    this.recovery = adminName && adminPassword ? { name: String(adminName).trim().toLowerCase(), password: digest(adminPassword) } : null
  }

  get name () {
    return this.saved.name
  }

  save () {
    fs.writeFileSync(this.file + '.tmp', JSON.stringify(this.saved, null, 2))
    fs.renameSync(this.file + '.tmp', this.file)
  }

  async login (name, password) {
    const key = String(name ?? '').trim().toLowerCase()
    if (!NAME.test(key) || typeof password !== 'string' || password.length > MAX_PASSWORD) throw fail('Wrong username or password', 401)
    if (this.hashing >= MAX_HASHING) throw fail('Too many logins right now, try again in a moment', 429)
    this.hashing++
    let matches = false
    try {
      matches = await passwordMatches(password, this.saved) // a wrong name still costs a hash: same timing
    } finally {
      this.hashing--
    }
    const named = key === this.saved.name
    const recovered = !matches && key === this.recovery?.name && timingSafeEqual(digest(password), this.recovery.password)
    if (!(named && matches) && !recovered) throw fail('Wrong username or password', 401)
    if (matches && this.saved.cost !== COST) { // never on a recovery login: that would make ADMIN_PASSWORD the saved one
      Object.assign(this.saved, await hashPassword(password))
      this.save()
    }
    const token = randomBytes(32).toString('hex')
    this.sessions.set(token, { expires: Date.now() + SESSION_LIFE })
    return token
  }

  session (token) {
    const session = this.sessions.get(token)
    if (!session) return null
    if (session.expires > Date.now()) return session
    this.sessions.delete(token)
    return null
  }

  logout (token) {
    this.sessions.delete(token)
  }

  async changePassword (current, next) {
    if (!await passwordMatches(current, this.saved)) throw new Error('The current password is wrong')
    checkPassword(next)
    Object.assign(this.saved, await hashPassword(next))
    this.sessions.clear() // a leaked password must not leave a thief logged in
    this.save()
  }
}

module.exports = { Owner, hashPassword }
