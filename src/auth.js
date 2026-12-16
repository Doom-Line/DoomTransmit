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

/** Confere a senha contra um hash "scrypt$..." em tempo constante. */
async function checkPassword(password, stored) {
  const parsed = parseScryptHash(stored)
  if (!parsed || typeof password !== "string") return false
  const derived = Buffer.from(await scryptAsync(password, parsed.salt, SCRYPT_KEYLEN))
  return crypto.timingSafeEqual(derived, parsed.hash)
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
  checkPassword,
  FailureLimiter,
  SCRYPT_PREFIX,
}
