"use strict"

const crypto = require("crypto")

/*
 * Integração com o LiveKit (SFU).
 *
 * - O transmissor publica UMA trilha de tela (simulcast) + uma de áudio no LiveKit;
 *   o LiveKit repassa para cada espectador a camada que a conexão dele aguenta.
 * - Aqui só geramos os tokens de acesso (JWT HS256, sem dependências) e chamamos a
 *   API RoomService (Twirp) para remover participantes. Nada disso derruba o app:
 *   falhas são registradas no log e pronto.
 */

// Os tokens só servem para (re)conectar (o LiveKit renova o das sessões abertas):
// prazo curto limita o reuso por quem foi removido.
const VIEWER_TOKEN_TTL_S = 2 * 60
const HOST_TOKEN_TTL_S = 5 * 60
const ADMIN_TOKEN_TTL_S = 60
const ROOM_SERVICE_TIMEOUT_MS = 5000
const HOST_IDENTITY_PREFIX = "h-"
const VIEWER_IDENTITY_PREFIX = "v-"
const VIEWER_IDENTITY_RE = /^v-[A-Za-z0-9_-]{12}$/

function b64url(input) {
  return Buffer.from(input).toString("base64url")
}

function signJwt(payload, secret) {
  const header = b64url(JSON.stringify({ alg: "HS256", typ: "JWT" }))
  const body = b64url(JSON.stringify(payload))
  const signature = crypto.createHmac("sha256", secret).update(`${header}.${body}`).digest("base64url")
  return `${header}.${body}.${signature}`
}

function safeEqual(a, b) {
  const ba = Buffer.from(String(a))
  const bb = Buffer.from(String(b))
  return ba.length === bb.length && crypto.timingSafeEqual(ba, bb)
}

/**
 * @param {object} opts
 * @param {string} opts.apiKey      LIVEKIT_API_KEY
 * @param {string} opts.apiSecret   LIVEKIT_API_SECRET
 * @param {string} opts.internalUrl URL interna do LiveKit (ex.: http://livekit:7880) para a RoomService
 * @param {string} opts.publicUrl   URL que os navegadores usam ("" = mesma origem, via Caddy)
 * @param {string} opts.identitySecret segredo para assinar as identidades dos espectadores
 */
function createLiveKit({ apiKey, apiSecret, internalUrl, publicUrl, identitySecret }) {
  const enabled = Boolean(apiKey && apiSecret)
  const baseUrl = String(internalUrl || "").replace(/\/+$/, "")
  const identityKey = crypto
    .createHmac("sha256", String(identitySecret || crypto.randomBytes(32).toString("hex")))
    .update("doomtransmit:livekit-identity")
    .digest()

  function issue({ identity, name, grant, ttl }) {
    const now = Math.floor(Date.now() / 1000)
    const payload = {
      iss: apiKey,
      sub: identity,
      nbf: now - 10,
      exp: now + ttl,
      jti: crypto.randomBytes(8).toString("base64url"),
      video: grant,
    }
    if (name) payload.name = name
    return signJwt(payload, apiSecret)
  }

  function credentials(token, identity) {
    return { url: publicUrl || "", token, identity }
  }

  /**
   * Identidade do transmissor no LiveKit: uma por transmissão (h-<canal>-<sufixo>).
   * Assim a remoção (assíncrona) do transmissor de uma transmissão que acabou
   * nunca derruba o de uma transmissão nova que já se conectou.
   */
  function newHostIdentity(channel) {
    return `${HOST_IDENTITY_PREFIX}${channel}-${Date.now().toString(36)}${crypto.randomBytes(2).toString("hex")}`
  }

  /** Aceita uma identidade de transmissor já em uso, se for deste canal (após reinício do app). */
  function isHostIdentityOf(channel, identity) {
    if (typeof identity !== "string" || identity.length > 128) return false
    const prefix = `${HOST_IDENTITY_PREFIX}${channel}-`
    return identity.startsWith(prefix) && /^[a-z0-9]{4,24}$/.test(identity.slice(prefix.length))
  }

  /** Token do transmissor: só publica (tela, áudio da tela e microfone), não assina nada. */
  function hostCredentials(channel, identity, name) {
    if (!enabled || !identity) return null
    return credentials(
      issue({
        identity,
        name,
        ttl: HOST_TOKEN_TTL_S,
        grant: {
          room: channel,
          roomJoin: true,
          canPublish: true,
          canSubscribe: false,
          canPublishData: false,
          canPublishSources: ["screen_share", "screen_share_audio", "microphone"],
          canUpdateOwnMetadata: false,
        },
      }),
      identity,
    )
  }

  /** Token do espectador: só assiste. */
  function viewerCredentials(channel, identity, name) {
    if (!enabled) return null
    return credentials(
      issue({
        identity,
        name,
        ttl: VIEWER_TOKEN_TTL_S,
        grant: {
          room: channel,
          roomJoin: true,
          canPublish: false,
          canSubscribe: true,
          canPublishData: false,
          canUpdateOwnMetadata: false,
          hidden: false,
        },
      }),
      identity,
    )
  }

  function identityMac(channel, identity) {
    return crypto.createHmac("sha256", identityKey).update(`${channel}\n${identity}`).digest("base64url").slice(0, 22)
  }

  /**
   * Passe de entrada: prova que o transmissor aceitou esta identidade NESTA transmissão
   * (sala de mídia). Sem estado, para sobreviver a um reinício do app.
   */
  function viewerPass(channel, identity, mediaRoom) {
    return identityMac(channel, `${identity}\n${mediaRoom}`)
  }

  function isViewerPass(pass, channel, identity, mediaRoom) {
    return typeof pass === "string" && Boolean(mediaRoom) && safeEqual(pass, viewerPass(channel, identity, mediaRoom))
  }

  /**
   * Identidade do espectador no LiveKit. Se o navegador mandar uma "mediaKey" válida
   * (assinada por nós, para este canal), reaproveita a identidade: assim uma queda
   * do Socket.IO ou um reinício do app não derruba o vídeo que já está chegando.
   */
  function viewerIdentity(channel, mediaKey) {
    if (typeof mediaKey === "string" && mediaKey.length <= 64) {
      const dot = mediaKey.indexOf(".")
      const identity = dot > 0 ? mediaKey.slice(0, dot) : ""
      const mac = dot > 0 ? mediaKey.slice(dot + 1) : ""
      if (VIEWER_IDENTITY_RE.test(identity) && safeEqual(mac, identityMac(channel, identity))) {
        return { identity, mediaKey }
      }
    }
    const identity = `${VIEWER_IDENTITY_PREFIX}${crypto.randomBytes(9).toString("base64url")}`
    return { identity, mediaKey: `${identity}.${identityMac(channel, identity)}` }
  }

  async function roomService(method, body, room) {
    if (!enabled || !baseUrl) return false
    const token = issue({
      identity: "doomtransmit-server",
      ttl: ADMIN_TOKEN_TTL_S,
      grant: { room, roomAdmin: true },
    })
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), ROOM_SERVICE_TIMEOUT_MS)
    timer.unref?.()
    try {
      const res = await fetch(`${baseUrl}/twirp/livekit.RoomService/${method}`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify(body),
        signal: controller.signal,
      })
      if (res.ok) return true
      // 404 = sala/participante já não existe: não é erro.
      if (res.status !== 404) {
        let detail = ""
        try {
          detail = (await res.text()).slice(0, 200)
        } catch {
          /* ignora */
        }
        console.warn(`[livekit] ${method} falhou (HTTP ${res.status}) ${detail}`)
      }
      return false
    } catch (error) {
      console.warn(`[livekit] ${method} falhou: ${error && error.message ? error.message : error}`)
      return false
    } finally {
      clearTimeout(timer)
    }
  }

  /** Tira um participante da sala de mídia (fire-and-forget; nunca lança). */
  function removeParticipant(room, identity) {
    if (!room || !identity) return Promise.resolve(false)
    return roomService("RemoveParticipant", { room, identity }, room).catch(() => false)
  }

  return {
    enabled,
    newHostIdentity,
    isHostIdentityOf,
    hostCredentials,
    viewerCredentials,
    viewerIdentity,
    viewerPass,
    isViewerPass,
    removeParticipant,
  }
}

module.exports = { createLiveKit, signJwt }
