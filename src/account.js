"use strict"

/*
 * Rotas da própria conta (/api/account) e do painel de contas (/api/admin).
 * Trocar nome, senha ou OTP pede a senha atual; o painel exige papel admin.
 */

const express = require("express")
const { UserError, assertNewPassword } = require("./users")

const AVATAR_LIMIT = "500kb" // folga para um JPEG de 600×600

function sendAvatar(res, avatar) {
  if (!avatar) return res.status(404).end()
  res.setHeader("Cache-Control", "no-cache")
  return res.type(avatar.type).send(avatar.data)
}

function createAccountRouter({ users, limiter, requireAuth, getRoomManager, reloadChannels, channelOf, buildSlug }) {
  const router = express.Router()

  /** Erros esperados viram 400 com a mensagem; o resto segue para o tratador geral. */
  const handle = (fn) => async (req, res, next) => {
    try {
      await fn(req, res)
    } catch (error) {
      if (!(error instanceof UserError)) return next(error)
      const text = error.message.charAt(0).toUpperCase() + error.message.slice(1)
      return res.status(400).json({ error: `${text}.` })
    }
    return undefined
  }

  const body = (req) => (req.body && typeof req.body === "object" ? req.body : {})

  async function checkCurrentPassword(req, res) {
    const key = `account:${req.session.username}`
    const retryAfter = limiter.retryAfter(key)
    if (retryAfter > 0) {
      res.status(429).json({ error: "Muitas tentativas. Aguarde alguns minutos.", retryAfter })
      return false
    }
    limiter.fail(key)
    if (!(await users.verifyPassword(req.session.username, String(body(req).currentPassword || "")))) {
      // 403, não 401: a sessão continua valendo.
      res.status(403).json({ error: "Senha atual incorreta." })
      return false
    }
    limiter.reset(key)
    return true
  }

  /** Depois de mudar a própria conta, esta sessão continua; as outras caem. */
  function keepSession(req, username) {
    req.session.username = username
    req.session.sv = users.sessionVersion(username)
  }

  /** O canal de cada conta não pode mudar o de outra. */
  function assertChannelFree(username, except = null) {
    const slug = buildSlug(username)
    if (users.list().some((u) => u.username !== except && channelOf(u.username) === slug)) {
      throw new UserError("esse nome gera o mesmo link de outra conta")
    }
  }

  // ---------- própria conta ----------

  router.get("/account", requireAuth, handle((req, res) => {
    const user = users.get(req.session.username)
    res.setHeader("Cache-Control", "no-store")
    res.json({
      username: user.username,
      role: user.role,
      otp: Boolean(user.otp_confirmed),
      avatar: Boolean(user.avatar),
      channel: channelOf(user.username),
    })
  }))

  router.get("/account/avatar", requireAuth, (req, res) => sendAvatar(res, users.getAvatar(req.session.username)))

  router.put(
    "/account/avatar",
    requireAuth,
    express.raw({ type: ["image/jpeg", "image/png", "image/webp"], limit: AVATAR_LIMIT }),
    handle((req, res) => {
      users.setAvatar(req.session.username, Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0))
      res.json({ ok: true })
    }),
  )

  router.delete("/account/avatar", requireAuth, handle((req, res) => {
    users.setAvatar(req.session.username, null)
    res.json({ ok: true })
  }))

  router.post("/account/username", requireAuth, handle(async (req, res) => {
    if (!(await checkCurrentPassword(req, res))) return
    const current = req.session.username
    const next = String(body(req).username || "").trim()
    if (next === current) throw new UserError("esse já é o seu nome")
    users.assertNewUsername(next, current)
    assertChannelFree(next, current)
    const rooms = getRoomManager()
    if (rooms.isBroadcasting(current)) throw new UserError("encerre a transmissão antes de trocar o nome")
    rooms.revokeUser(current)
    users.rename(current, next)
    reloadChannels()
    keepSession(req, next)
    res.json({ ok: true, username: next, channel: channelOf(next) })
  }))

  router.post("/account/password", requireAuth, handle(async (req, res) => {
    if (!(await checkCurrentPassword(req, res))) return
    assertNewPassword(body(req).password)
    await users.setPassword(req.session.username, body(req).password)
    keepSession(req, req.session.username)
    res.json({ ok: true })
  }))

  router.post("/account/otp/setup", requireAuth, handle(async (req, res) => {
    if (!(await checkCurrentPassword(req, res))) return
    if (users.get(req.session.username).otp_confirmed) throw new UserError("o autenticador já está ativo")
    users.resetOtp(req.session.username)
    res.setHeader("Cache-Control", "no-store")
    res.json(await users.otpSetup(req.session.username))
  }))

  router.post("/account/otp/confirm", requireAuth, handle((req, res) => {
    const key = `otp:${req.session.username}`
    if (limiter.retryAfter(key) > 0) return res.status(429).json({ error: "Muitas tentativas. Aguarde alguns minutos." })
    limiter.fail(key)
    if (!users.useOtp(req.session.username, String(body(req).otp || ""))) throw new UserError("código inválido")
    limiter.reset(key)
    return res.json({ ok: true })
  }))

  router.post("/account/otp/disable", requireAuth, handle(async (req, res) => {
    if (!(await checkCurrentPassword(req, res))) return
    if (!users.useOtp(req.session.username, String(body(req).otp || ""))) throw new UserError("código inválido ou já usado")
    users.resetOtp(req.session.username)
    res.json({ ok: true })
  }))

  // ---------- painel admin ----------

  function requireAdmin(req, res, next) {
    if (users.get(req.session.username)?.role !== "admin") return res.status(403).json({ error: "Apenas administradores." })
    return next()
  }
  const admin = [requireAuth, requireAdmin]

  /** Conta alvo do painel (a própria é mexida em Configurações). */
  function target(req) {
    const username = req.params.username
    if (!users.get(username)) throw new UserError("essa conta não existe")
    if (username === req.session.username) throw new UserError("use Configurações para mudar a sua conta")
    return username
  }

  router.get("/admin/users", admin, handle((req, res) => {
    res.setHeader("Cache-Control", "no-store")
    res.json({
      users: users.list().map((u) => ({
        username: u.username,
        role: u.role,
        otp: Boolean(u.otp_confirmed),
        createdAt: u.created_at,
        channel: channelOf(u.username),
        live: getRoomManager().isBroadcasting(u.username),
      })),
    })
  }))

  router.post("/admin/users", admin, handle(async (req, res) => {
    const { password, role } = body(req)
    const username = String(body(req).username || "").trim()
    users.assertNewUsername(username)
    assertChannelFree(username)
    assertNewPassword(password)
    await users.add(username, password, role === "admin" ? "admin" : "user")
    reloadChannels()
    res.json({ ok: true })
  }))

  router.post("/admin/users/:username/password", admin, handle(async (req, res) => {
    const username = target(req)
    assertNewPassword(body(req).password)
    await users.setPassword(username, body(req).password)
    getRoomManager().revokeUser(username)
    res.json({ ok: true })
  }))

  router.post("/admin/users/:username/reset-otp", admin, handle((req, res) => {
    users.resetOtp(target(req))
    res.json({ ok: true })
  }))

  router.post("/admin/users/:username/role", admin, handle((req, res) => {
    users.setRole(target(req), body(req).role)
    res.json({ ok: true })
  }))

  router.delete("/admin/users/:username", admin, handle((req, res) => {
    const username = target(req)
    getRoomManager().revokeUser(username)
    users.remove(username)
    reloadChannels()
    res.json({ ok: true })
  }))

  return router
}

module.exports = { createAccountRouter, sendAvatar }
