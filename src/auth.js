"use strict"

const crypto = require("crypto")
const { promisify } = require("util")

const scryptAsync = promisify(crypto.scrypt)

const SCRYPT_PREFIX = "scrypt$"
const SCRYPT_KEYLEN = 64

// Remove uma camada de aspas simples/duplas envolvendo o valor: "senha#1" -> senha#1
function stripQuotes(value) {
  if (value.length >= 2) {
    const first = value[0]
    const last = value[value.length - 1]
    if ((first === '"' || first === "'") && first === last) {
      return value.slice(1, -1)
    }
  }
  return value
}

/**
 * Lê AUTH_USERS no formato 'usuario1:senha1,usuario2:senha2'.
 * Cada entrada é separada no PRIMEIRO ":" (a senha pode conter ":").
 * Os valores são lidos literalmente (#, $, &, @, %, . etc. são permitidos).
 */
function parseAuthUsers(raw) {
  if (typeof raw !== "string" || !raw.trim()) return []
  return stripQuotes(raw.trim())
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map((entry) => {
      const separatorIndex = entry.indexOf(":")
      if (separatorIndex === -1) return null
      return {
        username: stripQuotes(entry.slice(0, separatorIndex).trim()),
        password: stripQuotes(entry.slice(separatorIndex + 1).trim()),
      }
    })
    .filter((user) => user && user.username && user.password)
}

/** Interpreta "scrypt$<salt base64url>$<hash base64url>". Retorna null se inválido. */
function parseScryptHash(value) {
  if (typeof value !== "string" || !value.startsWith(SCRYPT_PREFIX)) return null
  const parts = value.split("$")
  if (parts.length !== 3) return null
  const salt = Buffer.from(parts[1], "base64url")
  const hash = Buffer.from(parts[2], "base64url")
  if (salt.length < 8 || hash.length !== SCRYPT_KEYLEN) return null
  return { salt, hash }
}

async function hashPassword(password) {
  const salt = crypto.randomBytes(16)
  const hash = await scryptAsync(String(password), salt, SCRYPT_KEYLEN)
  return `${SCRYPT_PREFIX}${salt.toString("base64url")}$${Buffer.from(hash).toString("base64url")}`
}

/**
 * Cria o verificador de credenciais. As comparações de texto usam HMAC +
 * timingSafeEqual e percorrem TODOS os usuários (sem early-exit), para não
 * vazar pela latência qual usuário existe ou em que posição está.
 */
function createAuthenticator(users) {
  const hmacKey = crypto.randomBytes(32)
  const digest = (value) => crypto.createHmac("sha256", hmacKey).update(String(value)).digest()
  const safeEqual = (a, b) => crypto.timingSafeEqual(digest(a), digest(b))

  const accounts = []
  for (const user of users) {
    if (user.password.startsWith(SCRYPT_PREFIX)) {
      const parsed = parseScryptHash(user.password)
      if (!parsed) {
        console.warn(`AVISO: hash scrypt inválido para o usuário "${user.username}"; essa conta não conseguirá entrar.`)
        accounts.push({ username: user.username, scrypt: null, disabled: true })
        continue
      }
      accounts.push({ username: user.username, scrypt: parsed })
    } else {
      accounts.push({ username: user.username, password: user.password })
    }
  }

  const hasHashed = accounts.some((a) => a.scrypt)
  // Hash fictício para gastar o mesmo tempo quando o usuário não existe.
  const dummy = { salt: crypto.randomBytes(16), hash: crypto.randomBytes(SCRYPT_KEYLEN) }

  async function verify(username, password) {
    if (typeof username !== "string" || typeof password !== "string") return null

    let matched = null
    let hashedCandidate = null
    for (const account of accounts) {
      const userOk = safeEqual(username, account.username)
      if (account.disabled) continue
      if (account.scrypt) {
        if (userOk && !hashedCandidate) hashedCandidate = account
      } else {
        const passOk = safeEqual(password, account.password)
        if (userOk && passOk && !matched) matched = account
      }
    }

    if (hasHashed) {
      const target = hashedCandidate ? hashedCandidate.scrypt : dummy
      const derived = Buffer.from(await scryptAsync(password, target.salt, SCRYPT_KEYLEN))
      const ok = crypto.timingSafeEqual(derived, target.hash)
      if (ok && hashedCandidate && !matched) matched = hashedCandidate
    }

    return matched ? matched.username : null
  }

  return {
    verify,
    hasHashed,
    // Só contas que realmente conseguem entrar (hash scrypt inválido não conta).
    count: accounts.filter((a) => !a.disabled).length,
    invalidCount: accounts.filter((a) => a.disabled).length,
  }
}

/**
 * Limitador simples de falhas por chave (IP ou usuário) com janela fixa
 * a partir da primeira falha.
 */
class FailureLimiter {
  constructor({ max, windowMs }) {
    this.max = max
    this.windowMs = windowMs
    this.entries = new Map()
    this.timer = setInterval(() => this.cleanup(), Math.min(windowMs, 60_000))
    this.timer.unref()
  }

  /** Segundos até liberar (0 = liberado). */
  retryAfter(key) {
    const entry = this.entries.get(key)
    if (!entry) return 0
    const remaining = entry.first + this.windowMs - Date.now()
    if (remaining <= 0) {
      this.entries.delete(key)
      return 0
    }
    return entry.count >= this.max ? Math.ceil(remaining / 1000) : 0
  }

  fail(key) {
    const now = Date.now()
    const entry = this.entries.get(key)
    if (!entry || now - entry.first > this.windowMs) {
      this.entries.set(key, { count: 1, first: now })
    } else {
      entry.count += 1
    }
  }

  /** Desfaz uma falha reservada (ex.: a tentativa deu certo). */
  release(key) {
    const entry = this.entries.get(key)
    if (!entry) return
    entry.count -= 1
    if (entry.count <= 0) this.entries.delete(key)
  }

  reset(key) {
    this.entries.delete(key)
  }

  cleanup() {
    const now = Date.now()
    for (const [key, entry] of this.entries) {
      if (now - entry.first > this.windowMs) this.entries.delete(key)
    }
  }
}

module.exports = {
  stripQuotes,
  parseAuthUsers,
  parseScryptHash,
  hashPassword,
  createAuthenticator,
  FailureLimiter,
  SCRYPT_PREFIX,
}
