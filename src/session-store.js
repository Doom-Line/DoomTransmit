"use strict"

const crypto = require("crypto")
const fs = require("fs")
const path = require("path")
const { DatabaseSync } = require("node:sqlite")
const session = require("express-session")

const DEFAULT_TTL_MS = 7 * 24 * 60 * 60 * 1000

/**
 * Sessões em SQLite (no mesmo volume das contas): sobrevivem a reinícios do app.
 * O banco guarda só o hash do id da sessão, e as vencidas são apagadas de tempos em tempos.
 */
class SqliteSessionStore extends session.Store {
  constructor({ dataDir, pruneIntervalMs = 10 * 60 * 1000 }) {
    super()
    fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 })
    const file = path.join(dataDir, "sessions.db")
    this.db = new DatabaseSync(file)
    fs.chmodSync(file, 0o600)
    this.db.exec(`
      PRAGMA busy_timeout = 3000;
      CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY, data TEXT NOT NULL, expires INTEGER NOT NULL);
    `)
    this.prune()
    this.timer = setInterval(() => this.prune(), pruneIntervalMs)
    this.timer.unref()
  }

  key(sid) {
    return crypto.createHash("sha256").update(String(sid)).digest("base64url")
  }

  expiresOf(sess) {
    const expires = sess && sess.cookie && sess.cookie.expires
    const time = expires ? new Date(expires).getTime() : NaN
    return Number.isFinite(time) ? time : Date.now() + DEFAULT_TTL_MS
  }

  /** Roda a operação e entrega resultado ou erro no formato que o express-session espera. */
  run(cb, operation) {
    let result
    try {
      result = operation()
    } catch (error) {
      return cb(error)
    }
    return cb(null, result)
  }

  prune() {
    try {
      this.db.prepare("DELETE FROM sessions WHERE expires <= ?").run(Date.now())
    } catch (error) {
      console.error("[sessões] erro ao limpar:", error)
    }
  }

  get(sid, cb) {
    this.run(cb, () => {
      const row = this.db.prepare("SELECT data FROM sessions WHERE id = ? AND expires > ?").get(this.key(sid), Date.now())
      return row ? JSON.parse(row.data) : null
    })
  }

  set(sid, sess, cb = () => {}) {
    this.run(cb, () => {
      this.db
        .prepare(
          "INSERT INTO sessions (id, data, expires) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET data = excluded.data, expires = excluded.expires",
        )
        .run(this.key(sid), JSON.stringify(sess), this.expiresOf(sess))
    })
  }

  /** Só renova o prazo: não sobrescreve os dados com uma cópia velha. */
  touch(sid, sess, cb = () => {}) {
    this.run(cb, () => {
      const id = this.key(sid)
      const row = this.db.prepare("SELECT data FROM sessions WHERE id = ?").get(id)
      if (!row) return
      const data = { ...JSON.parse(row.data), cookie: sess.cookie }
      this.db.prepare("UPDATE sessions SET data = ?, expires = ? WHERE id = ?").run(JSON.stringify(data), this.expiresOf(sess), id)
    })
  }

  destroy(sid, cb = () => {}) {
    this.run(cb, () => {
      this.db.prepare("DELETE FROM sessions WHERE id = ?").run(this.key(sid))
    })
  }

  length(cb) {
    this.run(cb, () => this.db.prepare("SELECT COUNT(*) AS n FROM sessions WHERE expires > ?").get(Date.now()).n)
  }

  clear(cb = () => {}) {
    this.run(cb, () => {
      this.db.prepare("DELETE FROM sessions").run()
    })
  }
}

module.exports = { SqliteSessionStore }
