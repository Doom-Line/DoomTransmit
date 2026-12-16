"use strict"

/*
 * Banco de contas (SQLite embutido no Node). Guarda usuário, hash scrypt da senha,
 * papel (admin/user) e o segredo do código de uso único (TOTP).
 * Lido a cada login: mudanças pelo scripts/users.js valem na hora, menos o canal
 * de conta nova ou removida, que é montado quando o app inicia.
 */

const crypto = require("crypto")
const fs = require("fs")
const path = require("path")
const { DatabaseSync } = require("node:sqlite")
const QRCode = require("qrcode")
const { hashPassword, checkPassword, parseScryptHash, SCRYPT_PREFIX } = require("./auth")
const { generateSecret, matchStep, otpauthUri } = require("./totp")

const ROLES = Object.freeze(["admin", "user"])
const USERNAME_MAX = 64
// Nomes criados pelo site (as contas antigas importadas continuam valendo como estão).
const NEW_USERNAME_RE = /^[\p{L}\p{N}_.-]{2,32}$/u
const PASSWORD_MIN = 8
const PASSWORD_MAX = 256

/** Erro que pode ser mostrado a quem pediu a ação. */
class UserError extends Error {}

function assertNewPassword(password) {
  if (typeof password !== "string" || password.length < PASSWORD_MIN || password.length > PASSWORD_MAX) {
    throw new UserError(`a senha precisa ter de ${PASSWORD_MIN} a ${PASSWORD_MAX} caracteres`)
  }
}

/** Confere pelos primeiros bytes: só JPEG, PNG ou WebP. */
function imageType(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 12) return null
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return "image/jpeg"
  if (buffer.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return "image/png"
  if (buffer.toString("latin1", 0, 4) === "RIFF" && buffer.toString("latin1", 8, 12) === "WEBP") return "image/webp"
  return null
}

function openUserStore(dataDir) {
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 })
  const file = path.join(dataDir, "users.db")
  const db = new DatabaseSync(file)
  fs.chmodSync(file, 0o600)
  db.exec(`
    PRAGMA busy_timeout = 3000;
    CREATE TABLE IF NOT EXISTS users (
      username      TEXT PRIMARY KEY,
      password_hash TEXT NOT NULL,
      role          TEXT NOT NULL DEFAULT 'user' CHECK (role IN ('admin', 'user')),
      otp_secret    TEXT,
      otp_confirmed INTEGER NOT NULL DEFAULT 0,
      otp_last_step INTEGER NOT NULL DEFAULT 0,
      created_at    TEXT NOT NULL DEFAULT (datetime('now'))
    );
  `)
  // Colunas acrescentadas depois: bancos antigos ganham na primeira abertura.
  const columns = new Set(db.prepare("PRAGMA table_info(users)").all().map((c) => c.name))
  if (!columns.has("session_version")) db.exec("ALTER TABLE users ADD COLUMN session_version INTEGER NOT NULL DEFAULT 1")
  if (!columns.has("avatar")) db.exec("ALTER TABLE users ADD COLUMN avatar BLOB")
  if (!columns.has("avatar_type")) db.exec("ALTER TABLE users ADD COLUMN avatar_type TEXT")

  const get = (username) => db.prepare("SELECT * FROM users WHERE username = ?").get(username) || null
  const list = () =>
    db.prepare("SELECT username, role, otp_confirmed, created_at, avatar IS NOT NULL AS has_avatar FROM users ORDER BY rowid").all()
  const count = () => db.prepare("SELECT COUNT(*) AS n FROM users").get().n
  const insert = (username, hash, role) =>
    db.prepare("INSERT INTO users (username, password_hash, role) VALUES (?, ?, ?)").run(username, hash, role)

  function assertUsername(username) {
    if (typeof username !== "string" || !username.trim() || username !== username.trim() || username.length > USERNAME_MAX) {
      throw new UserError("nome de usuário inválido")
    }
  }

  function mustGet(username) {
    const user = get(username)
    if (!user) throw new UserError(`a conta "${username}" não existe`)
    return user
  }

  /** O site não pode ficar sem administrador. */
  function assertNotLastAdmin(user) {
    if (user.role !== "admin") return
    const admins = db.prepare("SELECT COUNT(*) AS n FROM users WHERE role = 'admin'").get().n
    if (admins <= 1) throw new UserError("é a única conta admin")
  }

  /** Primeira execução: traz as contas do AUTH_USERS, já com a senha em hash. */
  async function importUsers(accounts, adminUser) {
    if (count() > 0) return 0
    const rows = []
    for (const { username, password } of accounts) {
      if (rows.some((r) => r.username === username)) continue
      let hash = password
      if (!password.startsWith(SCRYPT_PREFIX)) hash = await hashPassword(password)
      else if (!parseScryptHash(password)) {
        console.warn(`AVISO: hash scrypt inválido para "${username}"; conta não importada.`)
        continue
      }
      rows.push({ username, hash, role: username === adminUser ? "admin" : "user" })
    }
    db.exec("BEGIN")
    try {
      for (const row of rows) insert(row.username, row.hash, row.role)
      db.exec("COMMIT")
    } catch (error) {
      db.exec("ROLLBACK")
      throw error
    }
    return rows.length
  }

  // Hash fictício: gasta o mesmo tempo quando o usuário não existe.
  const dummyHash = `${SCRYPT_PREFIX}${crypto.randomBytes(16).toString("base64url")}$${crypto.randomBytes(64).toString("base64url")}`

  async function verifyPassword(username, password) {
    const user = get(username)
    const ok = await checkPassword(password, user ? user.password_hash : dummyHash)
    return ok && user ? user : null
  }

  /** Segredo a cadastrar no autenticador (criado uma vez, até ser confirmado). */
  function enrollmentSecret(username) {
    const user = mustGet(username)
    if (user.otp_secret) return user.otp_secret
    db.prepare("UPDATE users SET otp_secret = ? WHERE username = ? AND otp_secret IS NULL").run(generateSecret(), username)
    return mustGet(username).otp_secret
  }

  /**
   * Dados para cadastrar o autenticador (chave + QR code). Ainda sem uso no site:
   * o primeiro useOtp() aceito é o que ativa o código na conta.
   */
  async function otpSetup(username) {
    const secret = enrollmentSecret(username)
    const qr = await QRCode.toDataURL(otpauthUri(username, secret), { margin: 2, width: 220 })
    return { secret, qr }
  }

  /** Confere o código e o queima: o mesmo código não entra duas vezes. */
  function useOtp(username, code) {
    const user = get(username)
    if (!user || !user.otp_secret) return false
    const step = matchStep(user.otp_secret, code)
    if (step === null) return false
    const result = db
      .prepare("UPDATE users SET otp_last_step = ?, otp_confirmed = 1 WHERE username = ? AND otp_secret = ? AND otp_last_step < ?")
      .run(step, username, user.otp_secret, step)
    return result.changes === 1
  }

  async function add(username, password, role = "user") {
    assertUsername(username)
    if (!ROLES.includes(role)) throw new UserError("papel deve ser admin ou user")
    if (!password) throw new UserError("senha vazia")
    assertFree(username)
    insert(username, await hashPassword(password), role)
  }

  async function setPassword(username, password) {
    mustGet(username)
    if (!password) throw new UserError("senha vazia")
    db.prepare("UPDATE users SET password_hash = ?, session_version = session_version + 1 WHERE username = ?").run(await hashPassword(password), username)
  }

  function resetOtp(username) {
    mustGet(username)
    db.prepare("UPDATE users SET otp_secret = NULL, otp_confirmed = 0, otp_last_step = 0 WHERE username = ?").run(username)
  }

  function setRole(username, role) {
    if (!ROLES.includes(role)) throw new UserError("papel deve ser admin ou user")
    const user = mustGet(username)
    if (role !== "admin") assertNotLastAdmin(user)
    db.prepare("UPDATE users SET role = ? WHERE username = ?").run(role, username)
  }

  function remove(username) {
    assertNotLastAdmin(mustGet(username))
    db.prepare("DELETE FROM users WHERE username = ?").run(username)
  }

  /** Nome livre, sem diferenciar maiúsculas. */
  function assertFree(username, except = null) {
    const lower = username.toLowerCase()
    if (list().some((u) => u.username !== except && u.username.toLowerCase() === lower)) {
      throw new UserError(`a conta "${username}" já existe`)
    }
  }

  function assertNewUsername(username, except = null) {
    if (typeof username !== "string" || !NEW_USERNAME_RE.test(username)) {
      throw new UserError("use de 2 a 32 letras, números, ponto, hífen ou sublinhado")
    }
    assertFree(username, except)
  }

  function rename(username, next) {
    mustGet(username)
    assertNewUsername(next, username)
    db.prepare("UPDATE users SET username = ?, session_version = session_version + 1 WHERE username = ?").run(next, username)
  }

  function setAvatar(username, buffer) {
    mustGet(username)
    const type = buffer === null ? null : imageType(buffer)
    if (buffer !== null && !type) throw new UserError("envie uma imagem JPEG, PNG ou WebP")
    db.prepare("UPDATE users SET avatar = ?, avatar_type = ? WHERE username = ?").run(buffer, type, username)
  }

  function getAvatar(username) {
    const row = db.prepare("SELECT avatar, avatar_type FROM users WHERE username = ?").get(username)
    return row && row.avatar ? { data: Buffer.from(row.avatar), type: row.avatar_type } : null
  }

  const sessionVersion = (username) => get(username)?.session_version ?? null

  return {
    get,
    assertNewUsername,
    rename,
    setAvatar,
    getAvatar,
    sessionVersion,
    list,
    count,
    importUsers,
    verifyPassword,
    otpSetup,
    useOtp,
    add,
    setPassword,
    resetOtp,
    setRole,
    remove,
    close: () => db.close(),
  }
}

module.exports = { openUserStore, ROLES, UserError, assertNewPassword }
