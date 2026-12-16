"use strict"

const crypto = require("crypto")
const path = require("path")
const { parseAuthUsers } = require("./auth")

// Valores de exemplo documentados: nunca devem ser usados como segredo real.
const KNOWN_PLACEHOLDER_SECRETS = new Set(["troque-por-uma-string-aleatoria-longa", "changeme", "secret"])
const MIN_SESSION_SECRET_LENGTH = 32

function intFromEnv(name, fallback, { min = 0, max = Number.MAX_SAFE_INTEGER } = {}) {
  const raw = process.env[name]
  if (raw === undefined || String(raw).trim() === "") return fallback
  const value = Number.parseInt(String(raw).trim(), 10)
  if (!Number.isFinite(value) || value < min || value > max) {
    console.warn(`AVISO: ${name}="${raw}" é inválido; usando ${fallback}.`)
    return fallback
  }
  return value
}

function parseTrustProxy(raw) {
  if (raw === undefined || String(raw).trim() === "") return 1
  const value = String(raw).trim()
  if (value === "true") return true
  if (value === "false") return false
  if (/^\d+$/.test(value)) return Number(value)
  return value // ex.: "loopback", "10.0.0.0/8"
}

function parseCookieSecure(raw, isProduction) {
  const value = String(raw || "auto").trim().toLowerCase()
  if (value === "true" || value === "1") return true
  if (value === "false" || value === "0") return false
  return isProduction
}

function loadLiveKit() {
  const apiKey = String(process.env.LIVEKIT_API_KEY || "").trim()
  const apiSecret = String(process.env.LIVEKIT_API_SECRET || "").trim()
  // URL usada pelo servidor (dentro da rede do Docker) para a API RoomService.
  const internalUrl = String(process.env.LIVEKIT_INTERNAL_URL || "http://livekit:7880").trim()
  // URL usada pelos navegadores. Vazio = mesma origem do site (o Caddy encaminha /rtc para o LiveKit).
  const publicUrl = String(process.env.LIVEKIT_URL || "").trim()
  if (publicUrl && !/^wss?:\/\//i.test(publicUrl)) {
    console.warn(`AVISO: LIVEKIT_URL="${publicUrl}" deve começar com wss:// (ou ws://); usando a mesma origem do site.`)
  }
  return {
    apiKey,
    apiSecret,
    internalUrl,
    publicUrl: /^wss?:\/\//i.test(publicUrl) ? publicUrl : "",
  }
}

function loadUsers() {
  const users = parseAuthUsers(process.env.AUTH_USERS)

  // Compatibilidade com o formato antigo de usuário único.
  const legacyUser = (process.env.AUTH_USER || "").trim()
  const legacyPassword = process.env.AUTH_PASSWORD || ""
  if (legacyUser && legacyPassword) {
    users.push({ username: legacyUser, password: legacyPassword })
  }

  return users
}

function loadConfig() {
  const nodeEnv = process.env.NODE_ENV || "development"
  const isProduction = nodeEnv === "production"

  let sessionSecret = process.env.SESSION_SECRET || ""
  let sessionSecretGenerated = false
  let sessionSecretWeak = null
  if (sessionSecret && KNOWN_PLACEHOLDER_SECRETS.has(sessionSecret.trim())) {
    // Valor de exemplo público: equivale a não ter segredo. Usa um aleatório.
    sessionSecret = ""
    console.warn("AVISO: SESSION_SECRET é o valor de exemplo do .env.example; ignorando-o.")
  }
  if (!sessionSecret) {
    sessionSecret = crypto.randomBytes(48).toString("hex")
    sessionSecretGenerated = true
  } else if (sessionSecret.length < MIN_SESSION_SECRET_LENGTH) {
    sessionSecretWeak = `Tem só ${sessionSecret.length} caracteres (mínimo recomendado: ${MIN_SESSION_SECRET_LENGTH}).`
  }

  return {
    port: intFromEnv("PORT", 3000, { min: 1, max: 65535 }),
    nodeEnv,
    isProduction,
    sessionSecret,
    sessionSecretGenerated,
    sessionSecretWeak,
    cookieSecure: parseCookieSecure(process.env.COOKIE_SECURE, isProduction),
    trustProxy: parseTrustProxy(process.env.TRUST_PROXY),
    livekit: loadLiveKit(),
    hostGraceSeconds: intFromEnv("HOST_GRACE_SECONDS", 30, { min: 0, max: 3600 }),
    maxViewersPerRoom: intFromEnv("MAX_VIEWERS_PER_ROOM", 50, { min: 1, max: 10000 }),
    // Contas: o AUTH_USERS só alimenta o banco na primeira execução.
    users: loadUsers(),
    adminUser: String(process.env.ADMIN_USER || "").trim(),
    dataDir: path.resolve(String(process.env.DATA_DIR || "").trim() || path.join(__dirname, "..", "data")),
  }
}

module.exports = { loadConfig }
