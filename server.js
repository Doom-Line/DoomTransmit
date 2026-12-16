"use strict"

require("dotenv").config({ quiet: true })

const path = require("path")
const http = require("http")
const express = require("express")
const session = require("express-session")
const { Server } = require("socket.io")

const { loadConfig } = require("./src/config")
const { FailureLimiter } = require("./src/auth")
const { openUserStore } = require("./src/users")
const { createAccountRouter, sendAvatar } = require("./src/account")
const { SqliteSessionStore } = require("./src/session-store")
const { createHostTokens } = require("./src/host-token")
const { createRoomManager } = require("./src/rooms")
const { createLiveKit } = require("./src/livekit")
const { isPlainObject, REACTION_EMOJIS } = require("./src/util")
const { createChannelDirectory, channelPath, slugify } = require("./src/channels")

const config = loadConfig()
const PUBLIC_DIR = path.join(__dirname, "public")
const COOKIE_NAME = "doomtransmit.sid"
const LOGIN_MAX_FAILURES = 5
const LOGIN_WINDOW_MS = 5 * 60 * 1000
// Verificações scrypt simultâneas (cada uma usa ~16 MB e uma thread do libuv).
const MAX_CONCURRENT_HASH_CHECKS = 4

// ---------- avisos de configuração ----------

if (config.sessionSecretGenerated) {
  console.warn(
    [
      "",
      "############################################################",
      "# AVISO: SESSION_SECRET não definido!                      #",
      "# Usando um segredo aleatório: todas as sessões serão      #",
      "# perdidas a cada reinício. Defina SESSION_SECRET no .env. #",
      "############################################################",
      "",
    ].join("\n"),
  )
} else if (config.sessionSecretWeak) {
  console.warn(
    [
      "",
      "############################################################",
      "# AVISO: SESSION_SECRET fraco!                             #",
      `# ${config.sessionSecretWeak.padEnd(56)} #`,
      "# Gere um novo com: openssl rand -hex 32                   #",
      "############################################################",
      "",
    ].join("\n"),
  )
}

const users = openUserStore(config.dataDir)
// Um canal fixo por conta: /w/<slug do usuário>. Preenchido depois de abrir o banco.
const channels = createChannelDirectory()
const reloadChannels = () => channels.reload(users.list().map((u) => u.username))

async function loadAccounts() {
  const imported = await users.importUsers(config.users, config.adminUser)
  if (imported > 0) {
    console.log(`${imported} conta(s) importada(s) do AUTH_USERS para o banco. Depois de conferir o login, apague AUTH_USERS do .env.`)
  }
  const accounts = users.list()
  if (accounts.length === 0) console.warn("AVISO: nenhuma conta. Crie com: node scripts/users.js add <usuario> admin")
  else if (!accounts.some((u) => u.role === "admin")) {
    console.warn("AVISO: nenhuma conta admin. Use: node scripts/users.js role <usuario> admin")
  }
  console.log(`${accounts.length} conta(s) no banco.`)
  reloadChannels()
  if (channels.size > 0) console.log(`Canais: ${channels.entries().map((e) => channelPath(e.channel)).join(", ")}`)
}

// Servidor de mídia (LiveKit): o transmissor envia UMA cópia e o LiveKit repassa aos espectadores.
const livekit = createLiveKit({
  apiKey: config.livekit.apiKey,
  apiSecret: config.livekit.apiSecret,
  internalUrl: config.livekit.internalUrl,
  publicUrl: config.livekit.publicUrl,
  identitySecret: config.sessionSecret,
})
if (!livekit.enabled) {
  console.warn("AVISO: LIVEKIT_API_KEY/LIVEKIT_API_SECRET não definidos: o vídeo não vai funcionar. Veja o README.")
} else {
  console.log(`LiveKit: sinalização em ${config.livekit.publicUrl || "mesma origem (/rtc)"}; API interna em ${config.livekit.internalUrl}.`)
}

// ---------- app / sessão ----------

const app = express()
const server = http.createServer(app)

app.disable("x-powered-by")
app.set("trust proxy", config.trustProxy)

/**
 * IP do cliente para uma requisição crua do Node (ex.: handshake do Socket.IO),
 * usando exatamente a mesma regra de "trust proxy" do Express (req.ip).
 */
function getClientIp(rawReq) {
  const req = Object.create(app.request)
  req.headers = (rawReq && rawReq.headers) || {}
  req.socket = rawReq && rawReq.socket
  return req.ip || (rawReq && rawReq.socket && rawReq.socket.remoteAddress) || null
}

const sessionMiddleware = session({
  store: new SqliteSessionStore({ dataDir: config.dataDir }),
  secret: config.sessionSecret,
  name: COOKIE_NAME,
  resave: false,
  saveUninitialized: false,
  rolling: true,
  cookie: {
    httpOnly: true,
    sameSite: "lax",
    secure: config.cookieSecure,
    maxAge: 7 * 24 * 60 * 60 * 1000, // 7 dias sem uso
  },
})

// Se o LiveKit estiver em outro endereço (LIVEKIT_URL), libera também o HTTPS dele
// (o cliente consulta /rtc/validate quando a conexão falha).
const mediaOrigin = (() => {
  try {
    if (!config.livekit.publicUrl) return ""
    const url = new URL(config.livekit.publicUrl)
    return `${url.protocol === "ws:" ? "http:" : "https:"}//${url.host}`
  } catch {
    return ""
  }
})()

const CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' data: blob:",
  "media-src 'self' blob: mediastream:",
  `connect-src 'self' ws: wss:${mediaOrigin ? ` ${mediaOrigin}` : ""}`,
  "font-src 'self'",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join("; ")

app.use((req, res, next) => {
  res.setHeader("Content-Security-Policy", CSP)
  res.setHeader("X-Content-Type-Options", "nosniff")
  res.setHeader("Referrer-Policy", "no-referrer")
  res.setHeader("X-Frame-Options", "DENY")
  res.setHeader("Cross-Origin-Opener-Policy", "same-origin")
  res.setHeader("Permissions-Policy", "display-capture=(self), microphone=(self), camera=(), geolocation=()")
  // Navegadores só respeitam HSTS via HTTPS; em HTTP o cabeçalho é ignorado.
  if (config.cookieSecure) res.setHeader("Strict-Transport-Security", "max-age=31536000")
  next()
})

app.use(sessionMiddleware)

/** Sessão válida: a conta ainda existe e nome/senha não mudaram desde o login. */
function isLoggedSession(sess) {
  if (!sess || !sess.authenticated || typeof sess.username !== "string") return false
  return users.sessionVersion(sess.username) === sess.sv
}

function isAuthenticated(req) {
  return isLoggedSession(req.session)
}

function requireApiAuth(req, res, next) {
  if (isAuthenticated(req)) return next()
  return res.status(401).json({ error: "Sessão expirada. Faça login novamente." })
}

function requirePageAuth(req, res, next) {
  if (isAuthenticated(req)) return next()
  return res.redirect(302, `/login.html?next=${encodeURIComponent(req.originalUrl)}`)
}

function setCacheHeaders(res, filePath) {
  const ext = path.extname(filePath).toLowerCase()
  if (ext === ".html") res.setHeader("Cache-Control", "no-store")
  else if (ext === ".css" || ext === ".js") res.setHeader("Cache-Control", "no-cache")
  else res.setHeader("Cache-Control", "public, max-age=86400")
}

function sendPage(res, file, status = 200) {
  res.status(status)
  res.setHeader("Cache-Control", "no-store")
  res.sendFile(path.join(PUBLIC_DIR, file), { cacheControl: false, dotfiles: "deny" }, (err) => {
    if (err && !res.headersSent) {
      res.status(status === 200 ? 404 : status).type("text/plain; charset=utf-8").send("Página não encontrada.")
    }
  })
}

// ---------- API ----------

const api = express.Router()

api.use(express.json({ limit: "10kb" }))

// Bloqueia escritas vindas de outros sites (defesa extra além do SameSite=Lax).
api.use((req, res, next) => {
  if (req.method !== "GET" && req.method !== "HEAD" && req.get("sec-fetch-site") === "cross-site") {
    return res.status(403).json({ error: "Requisição não permitida." })
  }
  return next()
})

const loginLimiter = new FailureLimiter({ max: LOGIN_MAX_FAILURES, windowMs: LOGIN_WINDOW_MS })
let hashChecksInFlight = 0

function formatWait(seconds) {
  if (seconds < 60) return `${seconds} segundo${seconds === 1 ? "" : "s"}`
  const minutes = Math.ceil(seconds / 60)
  return `${minutes} minuto${minutes === 1 ? "" : "s"}`
}

api.post("/login", async (req, res, next) => {
  try {
    const body = isPlainObject(req.body) ? req.body : {}
    const { password } = body
    const username = typeof body.username === "string" ? body.username.trim() : null
    if (
      !username ||
      typeof password !== "string" ||
      !password ||
      username.length > 128 ||
      password.length > 1024
    ) {
      return res.status(400).json({ error: "Informe usuário e senha." })
    }

    const ipKey = `ip:${req.ip}`
    const userKey = `user:${username.toLowerCase()}`
    const retryAfter = Math.max(loginLimiter.retryAfter(ipKey), loginLimiter.retryAfter(userKey))
    if (retryAfter > 0) {
      res.setHeader("Retry-After", String(retryAfter))
      return res.status(429).json({
        error: `Muitas tentativas de login. Tente novamente em ${formatWait(retryAfter)}.`,
        retryAfter,
      })
    }

    if (hashChecksInFlight >= MAX_CONCURRENT_HASH_CHECKS) {
      res.setHeader("Retry-After", "2")
      return res.status(429).json({ error: "Servidor ocupado. Tente novamente em instantes.", retryAfter: 2 })
    }

    // Reserva a tentativa ANTES de verificar: requisições em paralelo não
    // conseguem passar do limite enquanto a verificação (scrypt) está rodando.
    loginLimiter.fail(ipKey)
    loginLimiter.fail(userKey)

    let matched
    hashChecksInFlight += 1
    try {
      matched = await users.verifyPassword(username, password)
    } finally {
      hashChecksInFlight -= 1
    }
    if (!matched) {
      // Não registra o usuário digitado: muita gente digita a senha no campo errado.
      console.warn(`[login] falha de autenticação (ip ${req.ip})`)
      return res.status(401).json({ error: "Usuário ou senha inválidos." })
    }

    // OTP é opcional: só pede o código de quem já tem um autenticador cadastrado.
    // O cadastro (users.otpSetup) existe, mas ainda não é oferecido no site.
    if (matched.otp_confirmed) {
      const otp = typeof body.otp === "string" ? body.otp.trim() : ""
      if (!otp) {
        // Senha certa ainda sem código: não conta como falha.
        loginLimiter.release(ipKey)
        loginLimiter.release(userKey)
        return res.status(401).json({ error: "Informe o código do autenticador.", otpRequired: true })
      }
      if (!users.useOtp(matched.username, otp)) {
        console.warn(`[login] código inválido (ip ${req.ip})`)
        return res.status(401).json({ error: "Código inválido ou já usado. Espere o próximo.", otpRequired: true })
      }
    }

    loginLimiter.release(ipKey)
    loginLimiter.reset(userKey)
    return req.session.regenerate((err) => {
      if (err) return next(err)
      req.session.authenticated = true
      req.session.username = matched.username
      req.session.sv = users.sessionVersion(matched.username)
      req.session.loginAt = Date.now()
      return req.session.save((saveErr) => {
        if (saveErr) return next(saveErr)
        console.log(`[login] ${matched.username} entrou (ip ${req.ip})`)
        return res.json({ ok: true, username: matched.username })
      })
    })
  } catch (error) {
    return next(error)
  }
})

api.post("/logout", (req, res) => {
  const finish = () => {
    res.clearCookie(COOKIE_NAME, {
      path: "/",
      httpOnly: true,
      sameSite: "lax",
      secure: config.cookieSecure,
    })
    res.json({ ok: true })
  }
  if (!req.session) return finish()
  try {
    roomManager.onSessionEnded(req.sessionID)
  } catch (error) {
    console.error("[logout] erro ao revogar o transmissor:", error)
  }
  return req.session.destroy(() => finish())
})

function sessionInfo(req, res) {
  res.setHeader("Cache-Control", "no-store")
  const authenticated = isAuthenticated(req)
  const username = authenticated ? req.session.username : null
  const channel = username ? channels.channelOf(username) : null
  const role = username ? users.get(username)?.role || null : null
  res.json({ authenticated, username, role, channel, link: channel ? channelPath(channel) : null })
}
api.get("/session", sessionInfo)
api.get("/me", sessionInfo)

api.get("/config", (req, res) => {
  res.setHeader("Cache-Control", "no-store")
  res.json({ reactions: REACTION_EMOJIS })
})

// Canal do usuário logado (estado ao vivo, título, espectadores).
api.get("/channels/mine", requireApiAuth, (req, res) => {
  res.setHeader("Cache-Control", "no-store")
  const channel = channels.channelOf(req.session.username)
  const info = channel ? roomManager.getChannelInfo(channel) : null
  if (!info) return res.status(404).json({ error: "Sua conta não tem um canal configurado." })
  return res.json(info)
})

// Outras contas ao vivo agora (o próprio canal não entra na lista).
api.get("/channels/live", requireApiAuth, (req, res) => {
  res.setHeader("Cache-Control", "no-store")
  res.json({ channels: roomManager.listLive({ excludeOwner: req.session.username }) })
})

// Público: só o mínimo para o portão do espectador (sem título nem audiência).
api.get("/channels/:channel/public", (req, res) => {
  res.setHeader("Cache-Control", "no-store")
  const link = roomManager.resolveLink(req.params.channel)
  const info = link && (!link.viaKey || link.active) ? roomManager.getChannelInfo(link.channel) : null
  if (!info) return res.status(404).json({ error: "Canal não encontrado." })
  return res.json({ owner: info.owner, live: info.live, open: link.viaKey })
})

// Encerra a transmissão do próprio canal pelo HTTP (fallback quando o socket do transmissor está caído).
api.delete("/channels/:channel/live", requireApiAuth, (req, res) => {
  const result = roomManager.endBroadcastByOwner(req.params.channel, req.session.username)
  if (result.error) return res.status(result.status).json({ error: result.error })
  return res.json({ ok: true })
})

// Público, como o nome do dono: foto de quem transmite no canal.
api.get("/channels/:channel/avatar", (req, res) => {
  const link = roomManager.resolveLink(req.params.channel)
  const owner = link && (!link.viaKey || link.active) ? channels.ownerOf(link.channel) : null
  return sendAvatar(res, owner ? users.getAvatar(owner) : null)
})

api.use(
  createAccountRouter({
    users,
    limiter: loginLimiter,
    requireAuth: requireApiAuth,
    getRoomManager: () => roomManager,
    reloadChannels,
    channelOf: (username) => channels.channelOf(username),
    buildSlug: slugify,
  }),
)

api.use((req, res) => {
  res.status(404).json({ error: "Rota não encontrada." })
})

app.use("/api", api)

// ---------- páginas ----------

app.get("/healthz", (req, res) => {
  res.setHeader("Cache-Control", "no-store")
  res.json({ ok: true, uptime: Math.round(process.uptime()), rooms: roomManager.size, live: roomManager.liveCount })
})

// Páginas que exigem login. A checagem usa o caminho decodificado e
// normalizado (o mesmo que o express.static resolve), para que variações como
// "/%68ost.html", "//" ou "/js/../host.html" não escapem do redirecionamento.
const PROTECTED_PAGES = new Set(["/", "/index.html", "/host.html", "/settings.html", "/admin.html"])
app.use((req, res, next) => {
  if (req.method !== "GET" && req.method !== "HEAD") return next()
  let decoded
  try {
    decoded = decodeURIComponent(req.path)
  } catch {
    return sendPage(res, "404.html", 404)
  }
  const normalized = path.posix.normalize(decoded.replace(/\\/g, "/")).replace(/\/+$/, "").toLowerCase() || "/"
  if (normalized === "/admin.html" && isAuthenticated(req) && users.get(req.session.username)?.role !== "admin") {
    return res.redirect(302, "/")
  }
  if (PROTECTED_PAGES.has(normalized)) return requirePageAuth(req, res, next)
  return next()
})

app.get("/login.html", (req, res, next) => {
  if (isAuthenticated(req)) return res.redirect(302, "/")
  return next()
})

// Link fixo do canal: /w/<usuario>. Maiúsculas redirecionam para a forma canônica.
// Canal desconhecido (ou link antigo de sala aleatória): a página do espectador
// é servida mesmo assim (com 404) e mostra "Canal não encontrado".
app.get("/w/:channel", (req, res) => {
  const canonical = channels.resolve(req.params.channel)
  if (!canonical) {
    const link = roomManager.resolveLink(req.params.channel)
    return sendPage(res, "view.html", link && link.active ? 200 : 404)
  }
  if (canonical !== req.params.channel || req.path !== channelPath(canonical)) {
    const query = req.originalUrl.includes("?") ? req.originalUrl.slice(req.originalUrl.indexOf("?")) : ""
    return res.redirect(301, channelPath(canonical) + query)
  }
  return sendPage(res, "view.html")
})

app.use(
  express.static(PUBLIC_DIR, {
    index: "index.html",
    dotfiles: "ignore",
    etag: true,
    lastModified: true,
    cacheControl: false,
    setHeaders: setCacheHeaders,
  }),
)

app.use((req, res) => {
  if (req.method === "GET" || req.method === "HEAD") return sendPage(res, "404.html", 404)
  return res.status(404).type("text/plain; charset=utf-8").send("Não encontrado.")
})

// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
  const isApi = req.originalUrl.startsWith("/api/")
  let status = err.status || err.statusCode || 500
  let message = "Erro interno do servidor."
  if (err.type === "entity.parse.failed") {
    status = 400
    message = "JSON inválido."
  } else if (err.type === "entity.too.large") {
    status = 413
    message = "Requisição grande demais."
  } else if (status < 500) {
    message = "Requisição inválida."
  }
  if (status >= 500) console.error("[http] erro:", err)
  if (res.headersSent) return undefined
  if (isApi) return res.status(status).json({ error: message })
  return res.status(status).type("text/plain; charset=utf-8").send(message)
})

// ---------- Socket.IO ----------

// O navegador sempre manda Origin no WebSocket: recusa páginas de outro site usando o cookie do usuário.
function sameOrigin(req, callback) {
  const { origin, host } = req.headers
  if (!origin) return callback(null, true)
  try {
    return callback(null, new URL(origin).host === host)
  } catch {
    return callback(null, false)
  }
}

const io = new Server(server, { maxHttpBufferSize: 1e5, allowRequest: sameOrigin })
io.engine.use(sessionMiddleware)

/** Recarrega a sessão do socket (respeita logout/expiração) e devolve o usuário. */
function getSessionUsername(socket) {
  return new Promise((resolve) => {
    const sess = socket.request.session
    if (!sess || typeof sess.reload !== "function") return resolve(null)
    return sess.reload((err) => {
      if (err) return resolve(null)
      const current = socket.request.session
      return resolve(isLoggedSession(current) ? current.username : null)
    })
  })
}

let roomManager

// ---------- start / shutdown ----------

async function start() {
  await loadAccounts()
  roomManager = createRoomManager({
    io,
    config,
    directory: channels,
    getSessionUsername,
    getClientIp,
    hostTokens: createHostTokens(config.sessionSecret),
    livekit,
    userVersion: (username) => users.sessionVersion(username),
  })
  server.listen(config.port, () => {
    console.log(`DoomTransmit rodando em http://localhost:${config.port} (${config.nodeEnv})`)
  })
}

start().catch((error) => {
  console.error("Falha ao iniciar:", error)
  process.exit(1)
})

let shuttingDown = false
function shutdown(signal) {
  if (shuttingDown) return
  shuttingDown = true
  console.log(`${signal} recebido; encerrando...`)
  try {
    roomManager.notifyShutdown()
  } catch (error) {
    console.error("Erro ao avisar as salas:", error)
  }
  // Dá um instante para as mensagens "room:ended" saírem antes de fechar.
  setTimeout(() => {
    io.close(() => process.exit(0))
    server.closeAllConnections?.()
  }, 300)
  setTimeout(() => process.exit(0), 5000).unref()
}

process.on("SIGTERM", () => shutdown("SIGTERM"))
process.on("SIGINT", () => shutdown("SIGINT"))
process.on("unhandledRejection", (reason) => console.error("Promise rejeitada sem tratamento:", reason))
process.on("uncaughtException", (error) => {
  console.error("Exceção não tratada:", error)
  process.exit(1)
})
