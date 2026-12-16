"use strict"

const crypto = require("crypto")

const TOKEN_TTL_MS = 12 * 60 * 60 * 1000

/**
 * Tokens de transmissor: provam que um usuário é o dono de um canal.
 *
 * Servem para o transmissor retomar a transmissão do SEU canal depois de um
 * reinício do servidor (sessões ficam só em memória) sem precisar fazer login
 * de novo. O token é amarrado ao canal (slug) E ao usuário: quem valida ainda
 * confere se aquele usuário continua sendo o dono daquele canal.
 *
 * Formato: base64url(JSON {c, u, s, e}) + "." + base64url(HMAC-SHA256)
 *   c = canal (slug), u = usuário, s = marca da sessão (para revogar no logout), e = expiração.
 */
function createHostTokens(secret) {
  const key = crypto.createHmac("sha256", String(secret)).update("doomtransmit:host-token:v2").digest()
  /** sessionTag -> expiresAt (sessões encerradas via logout) */
  const revoked = new Map()

  const cleanup = setInterval(() => {
    const now = Date.now()
    for (const [tag, until] of revoked) if (until <= now) revoked.delete(tag)
  }, 10 * 60 * 1000)
  cleanup.unref()

  function sign(payload) {
    return crypto.createHmac("sha256", key).update(payload).digest("base64url")
  }

  function sessionTag(sessionId) {
    if (typeof sessionId !== "string" || !sessionId) return null
    return crypto.createHmac("sha256", key).update(`sid:${sessionId}`).digest("base64url").slice(0, 16)
  }

  function issue(channel, username, tag, version) {
    const payload = Buffer.from(
      JSON.stringify({ c: channel, u: username, s: tag || null, v: version ?? null, e: Date.now() + TOKEN_TTL_MS }),
      "utf8",
    ).toString("base64url")
    return `${payload}.${sign(payload)}`
  }

  /** Retorna { channel, username, tag } se o token for válido, senão null. */
  function verify(token) {
    if (typeof token !== "string" || token.length > 1024) return null
    const dot = token.indexOf(".")
    if (dot <= 0) return null
    const payload = token.slice(0, dot)
    const given = Buffer.from(token.slice(dot + 1), "base64url")
    const expected = Buffer.from(sign(payload), "base64url")
    if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) return null
    let data
    try {
      data = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"))
    } catch {
      return null
    }
    if (!data || typeof data !== "object") return null
    if (typeof data.c !== "string" || !data.c || typeof data.u !== "string" || !data.u) return null
    if (typeof data.e !== "number" || data.e <= Date.now()) return null
    const tag = typeof data.s === "string" ? data.s : null
    if (tag && revoked.has(tag)) return null
    return { channel: data.c, username: data.u, tag, version: data.v ?? null }
  }

  /** Invalida todos os tokens emitidos para uma sessão (logout). */
  function revokeSession(sessionId) {
    const tag = sessionTag(sessionId)
    if (tag) revoked.set(tag, Date.now() + TOKEN_TTL_MS)
  }

  return { issue, verify, sessionTag, revokeSession }
}

module.exports = { createHostTokens }
