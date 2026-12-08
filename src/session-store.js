"use strict"

const session = require("express-session")

/**
 * Store de sessões em memória com limpeza periódica das sessões expiradas.
 * (O MemoryStore padrão do express-session nunca remove sessões expiradas
 * que não são mais acessadas.) Sessões se perdem ao reiniciar o servidor.
 */
class PruningMemoryStore extends session.Store {
  constructor({ pruneIntervalMs = 10 * 60 * 1000, defaultTtlMs = 12 * 60 * 60 * 1000 } = {}) {
    super()
    this.sessions = new Map() // sid -> { data: string, expires: number }
    this.defaultTtlMs = defaultTtlMs
    this.timer = setInterval(() => this.prune(), pruneIntervalMs)
    this.timer.unref()
  }

  expiresOf(sess) {
    const expires = sess && sess.cookie && sess.cookie.expires
    const time = expires ? new Date(expires).getTime() : NaN
    return Number.isFinite(time) ? time : Date.now() + this.defaultTtlMs
  }

  prune() {
    const now = Date.now()
    for (const [sid, entry] of this.sessions) {
      if (entry.expires <= now) this.sessions.delete(sid)
    }
  }

  get(sid, cb) {
    const entry = this.sessions.get(sid)
    if (!entry) return cb(null, null)
    if (entry.expires <= Date.now()) {
      this.sessions.delete(sid)
      return cb(null, null)
    }
    try {
      return cb(null, JSON.parse(entry.data))
    } catch (error) {
      return cb(error)
    }
  }

  set(sid, sess, cb = () => {}) {
    try {
      this.sessions.set(sid, { data: JSON.stringify(sess), expires: this.expiresOf(sess) })
      return cb(null)
    } catch (error) {
      return cb(error)
    }
  }

  touch(sid, sess, cb = () => {}) {
    const entry = this.sessions.get(sid)
    if (entry) {
      try {
        const stored = JSON.parse(entry.data)
        stored.cookie = sess.cookie
        entry.data = JSON.stringify(stored)
        entry.expires = this.expiresOf(sess)
      } catch {
        /* ignora */
      }
    }
    return cb(null)
  }

  destroy(sid, cb = () => {}) {
    this.sessions.delete(sid)
    return cb(null)
  }

  length(cb) {
    this.prune()
    return cb(null, this.sessions.size)
  }

  clear(cb = () => {}) {
    this.sessions.clear()
    return cb(null)
  }
}

module.exports = { PruningMemoryStore }
