"use strict"

const crypto = require("crypto")
const {
  REACTION_EMOJIS,
  isPlainObject,
  cleanText,
  truncate,
  charLength,
  createRateLimiter,
} = require("./util")
const { channelPath } = require("./channels")

/*
 * Canais fixos por conta.
 *
 * - Cada conta tem UM canal (slug do usuário) e o link /w/<slug> nunca muda.
 * - O objeto "sala" de um canal existe enquanto houver transmissor, espectadores
 *   ou uma transmissão em andamento (inclusive no tempo de tolerância); vazio, é apagado.
 * - "Transmissão" (broadcast) = período entre o host:join que a inicia e o
 *   host:end / fim da tolerância. Os espectadores continuam no canal entre uma
 *   transmissão e outra (estado "aguardando") e entram sozinhos na próxima.
 * - O histórico do chat é por transmissão: zera quando uma nova começa.
 * - Pelo link fixo (/w/<slug>) ninguém entra sem o transmissor aceitar: até lá o
 *   socket fica em `room.pending`, fora da sala e sem chat, contagem ou token.
 * - No modo aberto, a transmissão ganha um link com chave aleatória (/w/<chave>),
 *   que entra direto e deixa de valer quando ela termina.
 * - A sala de mídia do LiveKit é nova a cada transmissão: um token antigo não serve.
 * - A mídia NÃO passa por aqui: o transmissor publica no LiveKit (SFU) e cada
 *   espectador assina de lá. Este módulo só entrega os tokens de acesso
 *   (host:join, viewer:join e media:token) e tira do LiveKit quem é removido.
 */

const CHAT_HISTORY_LIMIT = 50
const CHAT_MAX_CHARS = 500
const NAME_MAX_CHARS = 32
const TITLE_MAX_CHARS = 80
const VIEWER_COUNT_DEBOUNCE_MS = 400
// Remoção pelo transmissor bloqueia o IP no canal só por um tempo (o canal é permanente).
const KICK_BAN_MS = 10 * 60 * 1000

// Pedidos de token de mídia (reconexões ao LiveKit) por socket.
const MEDIA_TOKENS_MAX = 10
const MEDIA_TOKENS_WINDOW_MS = 10_000

// Proteção grosseira contra flood de eventos por socket.
const SOCKET_EVENTS_MAX = 2000
const SOCKET_EVENTS_WINDOW_MS = 10_000
// Entradas em canal (host:join / viewer:join) por socket.
const JOINS_MAX = 5
const JOINS_WINDOW_MS = 10_000
// Limites por IP dentro de um canal (somam todas as abas/sockets do mesmo IP).
const CHAT_PER_IP_MAX = 10
const REACTIONS_PER_IP_MAX = 20
const PER_IP_WINDOW_MS = 5000
// Conexões Socket.IO simultâneas por IP.
const MAX_SOCKETS_PER_IP = 20
const TITLE_CHANGES_MAX = 10 // por 10 s, por transmissor
// Pedidos de entrada aguardando o transmissor.
const MAX_PENDING_PER_ROOM = 30
const MAX_PENDING_PER_IP = 4
// 96 bits em hexadecimal: cabe no formato de id de canal e não dá para adivinhar.
const OPEN_KEY_RE = /^[a-f0-9]{24}$/

const MSG = {
  notFound: "Canal não encontrado.",
  notLive: "Seu canal não está ao vivo.",
  noChannel: "Sua conta não tem um canal configurado.",
  full: "Sala cheia.",
  banned: "Você foi removido desta transmissão pelo transmissor.",
  sessionExpired: "Sessão expirada. Faça login novamente.",
  notInRoom: "Você não está em um canal.",
  notHost: "Apenas o transmissor pode fazer isso.",
  joinRate: "Muitas tentativas de entrada seguidas. Aguarde alguns segundos.",
  titleInvalid: "Título inválido.",
  titleRate: "Muitas mudanças de título seguidas. Aguarde um instante.",
  chatEmpty: "Digite uma mensagem.",
  chatTooLong: `Mensagem muito longa (máximo de ${CHAT_MAX_CHARS} caracteres).`,
  chatRate: "Calma! Você está enviando mensagens rápido demais.",
  reactionInvalid: "Reação inválida.",
  reactionRate: "Muitas reações seguidas. Aguarde um instante.",
  viewerNotFound: "Espectador não encontrado.",
  tooManyConnections: "Muitas conexões abertas a partir do seu endereço.",
  mediaRate: "Muitas reconexões de vídeo seguidas. Aguarde alguns segundos.",
  mediaUnavailable: "O servidor de vídeo não está configurado.",
  internal: "Erro interno. Tente novamente.",
  rejected: "O transmissor não aceitou a sua entrada.",
  tooManyRequests: "Há pedidos de entrada demais neste canal. Tente daqui a pouco.",
  notLiveYet: "A transmissão não está no ar.",
}

function sanitizeName(value) {
  const name = truncate(cleanText(value), NAME_MAX_CHARS)
  return name || "Espectador"
}

function sanitizeTitle(value, fallback) {
  const title = truncate(cleanText(value), TITLE_MAX_CHARS)
  return title || fallback
}

function defaultTitle(username) {
  return truncate(`Transmissão de ${username}`, TITLE_MAX_CHARS)
}

function sanitizeStatus(value) {
  const src = isPlainObject(value) ? value : {}
  return { paused: src.paused === true, sourceLost: src.sourceLost === true }
}

/**
 * Gerencia os canais em memória e os eventos do Socket.IO.
 * `directory` vem de buildChannelDirectory (src/channels.js); `livekit` de src/livekit.js.
 */
function createRoomManager({
  io,
  config,
  directory,
  getSessionUsername,
  getClientIp,
  hostTokens,
  livekit,
  userVersion = () => null,
}) {
  /** canal -> sala ativa */
  const rooms = new Map()
  /** canal -> título escolhido pelo dono (sobrevive entre transmissões, só em memória) */
  const titles = new Map()
  /** canal -> Map(ip -> expiraEm) */
  const bans = new Map()
  /** ip -> número de sockets abertos */
  const socketsPerIp = new Map()
  /** chave de link aberto (ativa ou aposentada nesta transmissão) -> canal */
  const openLinks = new Map()

  const banCleanup = setInterval(() => {
    const now = Date.now()
    for (const [channel, map] of bans) {
      for (const [ip, until] of map) if (until <= now) map.delete(ip)
      if (map.size === 0) bans.delete(channel)
    }
  }, 60 * 1000)
  banCleanup.unref()

  // ---------- helpers de canal ----------

  function titleOf(channel, owner) {
    return titles.get(channel) || defaultTitle(owner)
  }

  function isBanned(channel, ip) {
    if (!ip) return false
    const map = bans.get(channel)
    const until = map && map.get(ip)
    if (!until) return false
    if (until <= Date.now()) {
      map.delete(ip)
      return false
    }
    return true
  }

  function ban(channel, ip) {
    let map = bans.get(channel)
    if (!map) {
      map = new Map()
      bans.set(channel, map)
    }
    map.set(ip, Date.now() + KICK_BAN_MS)
  }

  function getOrCreateRoom(channel) {
    let room = rooms.get(channel)
    if (room) return room
    room = {
      id: channel,
      owner: directory.ownerOf(channel),
      live: false,
      startedAt: null,
      hostSocketId: null,
      hostIp: null,
      status: { paused: false, sourceLost: false },
      viewers: new Map(), // socketId -> { id, name, mediaId }
      chat: [],
      ipLimiters: new Map(), // ip -> { chat, reaction }
      graceTimer: null,
      graceUntil: null,
      viewerCountTimer: null,
      mediaHostId: null, // identidade do transmissor no LiveKit (uma por transmissão)
      mediaRoom: null, // sala do LiveKit (uma por transmissão)
      pending: new Map(), // socketId -> { id, name, mediaId, mediaKey, pass }
      revoked: new Set(), // identidades removidas/recusadas: o passe delas não vale mais
      open: false, // modo aberto (link com chave aleatória)
      openKey: null,
      keys: new Set(), // chaves já usadas nesta transmissão
    }
    rooms.set(channel, room)
    return room
  }

  function clearTimers(room) {
    if (room.graceTimer) clearTimeout(room.graceTimer)
    if (room.viewerCountTimer) clearTimeout(room.viewerCountTimer)
    room.graceTimer = null
    room.viewerCountTimer = null
    room.graceUntil = null
  }

  /** Apaga a sala se ela ficou vazia (sem transmissor, espectadores nem transmissão). */
  function maybeDeleteRoom(room) {
    if (rooms.get(room.id) !== room) return
    if (room.hostSocketId || room.live || room.viewers.size > 0 || room.pending.size > 0) return
    clearTimers(room)
    room.ipLimiters.clear()
    rooms.delete(room.id)
  }

  function publicViewers(room) {
    return Array.from(room.viewers.values(), (v) => ({ id: v.id, name: v.name, mediaId: v.mediaId, channel: v.channel }))
  }

  /** Estado público de um canal (portão do espectador, painel). null se o canal não existe. */
  function getChannelInfo(channelId) {
    const channel = directory.resolve(channelId)
    if (!channel) return null
    const owner = directory.ownerOf(channel)
    const room = rooms.get(channel)
    const live = Boolean(room && room.live)
    return {
      channel,
      owner,
      live,
      hostOnline: Boolean(room && room.hostSocketId),
      title: titleOf(channel, owner),
      viewerCount: room ? room.viewers.size : 0,
      pendingCount: room ? room.pending.size : 0,
      startedAt: live ? room.startedAt : null,
      link: channelPath(channel),
    }
  }

  /** Canais ao vivo agora (opcionalmente sem o do próprio usuário). */
  function listLive({ excludeOwner = null } = {}) {
    return Array.from(rooms.values())
      .filter((room) => room.live && room.owner !== excludeOwner)
      .sort((a, b) => (b.startedAt || 0) - (a.startedAt || 0))
      .map((room) => getChannelInfo(room.id))
  }

  /** Link fixo ou com chave -> { channel, viaKey, active } (null se não existe). */
  function resolveLink(id) {
    const fixed = directory.resolve(id)
    if (fixed) return { channel: fixed, viaKey: false, active: false }
    const key = typeof id === "string" ? id.toLowerCase() : ""
    const channel = openLinks.get(key)
    if (!channel) return null
    const room = rooms.get(channel)
    return { channel, viaKey: true, key, active: Boolean(room && room.openKey === key) }
  }

  /** Liga/desliga o modo aberto. A chave nova pode ser a que o dono já usava antes de um reinício. */
  function setOpen(room, open, wantedKey) {
    room.open = open
    if (!open) {
      room.openKey = null
      return
    }
    if (room.openKey) return
    const reuse = typeof wantedKey === "string" && OPEN_KEY_RE.test(wantedKey) && !openLinks.has(wantedKey)
    room.openKey = reuse ? wantedKey : crypto.randomBytes(12).toString("hex")
    room.keys.add(room.openKey)
    openLinks.set(room.openKey, room.id)
  }

  function sharePath(room) {
    return channelPath(room.openKey || room.id)
  }

  function publicPending(room) {
    return Array.from(room.pending.values(), (v) => ({ id: v.id, name: v.name, channel: v.channel }))
  }

  function admissionPayload(room, viewer) {
    return {
      ok: true,
      pending: false,
      owner: room.owner,
      live: room.live,
      title: titleOf(room.id, room.owner),
      viewerCount: room.viewers.size,
      startedAt: room.startedAt,
      hostOnline: Boolean(room.hostSocketId),
      graceSeconds: graceRemainingSeconds(room),
      status: room.status,
      history: room.chat.slice(),
      mediaKey: viewer.mediaKey,
      pass: livekit.viewerPass(room.id, viewer.mediaId, room.mediaRoom),
      mediaEnabled: livekit.enabled,
      mediaRoom: room.mediaRoom,
      livekit: livekit.viewerCredentials(room.mediaRoom, viewer.mediaId, viewer.name),
    }
  }

  /** Coloca o socket na sala como espectador e avisa o transmissor. */
  function admit(room, socket, viewer) {
    room.pending.delete(socket.id)
    room.viewers.set(socket.id, viewer)
    socket.join(room.id)
    socket.data.channel = room.id
    socket.data.role = "viewer"
    if (room.hostSocketId) {
      io.to(room.hostSocketId).emit("viewer:joined", {
        viewer: { id: viewer.id, name: viewer.name, mediaId: viewer.mediaId, channel: viewer.channel },
      })
    }
    emitViewerCount(room)
    return admissionPayload(room, viewer)
  }

  function emitToPending(room, event, payload) {
    for (const id of room.pending.keys()) io.to(id).emit(event, payload)
  }

  /** Fim da transmissão: links com chave morrem e quem entrou precisa ser aceito de novo. */
  function demoteViewers(room) {
    emitToPending(room, "request:status", { live: false })
    for (const viewer of room.pending.values()) viewer.pass = null
    for (const [id, viewer] of Array.from(room.viewers)) {
      const socket = io.sockets.sockets.get(id)
      room.viewers.delete(id)
      if (!socket) continue
      socket.leave(room.id)
      if (socket.data.viaKey) {
        socket.emit("link:expired")
        detachSocket(socket)
      } else {
        socket.data.role = "pending"
        room.pending.set(id, { ...viewer, pass: null })
      }
    }
    for (const key of room.keys) openLinks.delete(key)
    room.keys.clear()
    room.openKey = null
    room.revoked.clear()
    room.mediaRoom = null
  }

  function detachSocket(socket) {
    socket.data.channel = null
    socket.data.role = null
    socket.data.hostToken = null
    socket.data.mediaId = null
  }

  /** Avisa a contagem de espectadores (inclui quem está aguardando), agrupando rajadas. */
  function emitViewerCount(room) {
    if (room.viewerCountTimer) return
    room.viewerCountTimer = setTimeout(() => {
      room.viewerCountTimer = null
      if (rooms.get(room.id) !== room) return
      io.to(room.id).emit("room:viewers", { count: room.viewers.size })
    }, VIEWER_COUNT_DEBOUNCE_MS)
    room.viewerCountTimer.unref()
  }

  /** Começa uma transmissão nova no canal: zera chat, status e uptime. */
  function startBroadcast(room) {
    room.live = true
    room.startedAt = Date.now()
    room.chat = []
    room.status = { paused: false, sourceLost: false }
    // Identidade do transmissor no LiveKit para ESTA transmissão.
    room.mediaHostId = livekit.newHostIdentity(room.id)
    room.mediaRoom = room.mediaHostId
    console.log(`[canal] ${room.id}: transmissão iniciada por ${room.owner}`)
  }

  /**
   * Encerra a transmissão do canal. Os espectadores NÃO saem do canal: recebem
   * "room:ended" e voltam a aguardar a próxima transmissão.
   */
  function endBroadcast(room, reason) {
    if (rooms.get(room.id) !== room || !room.live) return
    if (room.graceTimer) clearTimeout(room.graceTimer)
    room.graceTimer = null
    room.graceUntil = null
    room.live = false
    room.startedAt = null
    room.status = { paused: false, sourceLost: false }
    const hostId = room.hostSocketId
    const viewerTarget = hostId ? io.to(room.id).except(hostId) : io.to(room.id)
    viewerTarget.emit("room:ended", { reason })
    if (hostId) {
      const hostSocket = io.sockets.sockets.get(hostId)
      if (hostSocket && hostSocket.data.channel === room.id) {
        hostSocket.leave(room.id)
        detachSocket(hostSocket)
      }
      room.hostSocketId = null
    }
    room.hostIp = null
    // Tira o transmissor do LiveKit: os espectadores param de receber na hora
    // (continuam conectados à sala de mídia, aguardando a próxima transmissão).
    livekit.removeParticipant(room.mediaRoom, room.mediaHostId)
    room.mediaHostId = null
    demoteViewers(room)
    console.log(`[canal] ${room.id}: transmissão encerrada (${reason})`)
    maybeDeleteRoom(room)
  }

  /** Remove o socket do canal em que está. */
  function leaveCurrentRoom(socket, { disconnecting = false } = {}) {
    const channel = socket.data.channel
    const role = socket.data.role
    if (!channel) return
    const room = rooms.get(channel)
    socket.leave(channel)
    detachSocket(socket)
    if (!room) return

    if (role === "pending" && room.pending.delete(socket.id)) {
      if (room.hostSocketId) io.to(room.hostSocketId).emit("request:gone", { viewerId: socket.id })
      maybeDeleteRoom(room)
      return
    }

    if (role === "viewer" && room.viewers.delete(socket.id)) {
      if (room.hostSocketId) io.to(room.hostSocketId).emit("viewer:left", { viewerId: socket.id })
      emitViewerCount(room)
      maybeDeleteRoom(room)
      return
    }

    if (role === "host" && room.hostSocketId === socket.id) {
      room.hostSocketId = null
      if (!room.live) {
        maybeDeleteRoom(room)
        return
      }
      const grace = config.hostGraceSeconds
      room.graceUntil = Date.now() + grace * 1000
      if (room.graceTimer) clearTimeout(room.graceTimer)
      room.graceTimer = setTimeout(() => {
        if (rooms.get(room.id) === room && !room.hostSocketId) endBroadcast(room, "host-timeout")
      }, grace * 1000)
      room.graceTimer.unref()
      io.to(room.id).emit("host:offline", { graceSeconds: grace })
      emitToPending(room, "request:status", { live: false })
      console.log(`[canal] ${room.id}: transmissor ${disconnecting ? "desconectou" : "saiu"}; aguardando ${grace}s`)
    }
  }

  function graceRemainingSeconds(room) {
    if (room.hostSocketId || !room.graceUntil) return null
    return Math.max(0, Math.ceil((room.graceUntil - Date.now()) / 1000))
  }

  function hostRoomOf(socket) {
    const room = socket.data.channel ? rooms.get(socket.data.channel) : null
    if (!room || socket.data.role !== "host" || room.hostSocketId !== socket.id) return null
    return room
  }

  function memberRoomOf(socket) {
    const room = socket.data.channel ? rooms.get(socket.data.channel) : null
    if (!room) return null
    if (socket.data.role === "host" && room.hostSocketId === socket.id) return room
    if (socket.data.role === "viewer" && room.viewers.has(socket.id)) return room
    return null
  }

  function ipLimitersOf(room, ip) {
    const key = ip || "?"
    let entry = room.ipLimiters.get(key)
    if (!entry) {
      entry = {
        chat: createRateLimiter(CHAT_PER_IP_MAX, PER_IP_WINDOW_MS),
        reaction: createRateLimiter(REACTIONS_PER_IP_MAX, PER_IP_WINDOW_MS),
      }
      room.ipLimiters.set(key, entry)
    }
    return entry
  }

  /** Tira o papel de transmissor de um socket cuja sessão acabou (logout/expiração). */
  function revokeHost(socket, room) {
    socket.emit("session:ended")
    if (hostRoomOf(socket) !== room) return
    leaveCurrentRoom(socket)
    // Corta a mídia já (não espera a tolerância acabar): a aba revogada, ou um cliente
    // que ignore "session:ended", não pode continuar publicando. Se o dono voltar
    // dentro da tolerância, entra com uma identidade nova (a remoção, assíncrona,
    // não o atinge).
    if (room.live && room.mediaHostId) {
      livekit.removeParticipant(room.mediaRoom, room.mediaHostId)
      room.mediaHostId = livekit.newHostIdentity(room.id)
    }
  }

  /**
   * Descobre quem está pedindo para transmitir e em qual canal: a sessão do
   * usuário decide; sem sessão, vale um token de transmissor válido cujo
   * usuário ainda é o dono do canal do token.
   */
  function resolveHostIdentity(sessionUser, rawToken) {
    if (sessionUser) {
      const channel = directory.channelOf(sessionUser)
      if (!channel) return { error: MSG.noChannel, code: "no-channel" }
      return { username: sessionUser, channel, fromSession: true }
    }
    const token = hostTokens.verify(rawToken)
    if (token && directory.channelOf(token.username) === token.channel && userVersion(token.username) === token.version) {
      return { username: token.username, channel: token.channel, fromSession: false, tag: token.tag }
    }
    return { error: MSG.sessionExpired, code: "session-expired" }
  }

  /** Confere se o socket ainda tem direito de ser transmissor da sala. */
  async function stillAuthorized(socket, room) {
    const sessionUser = await getSessionUsername(socket)
    if (sessionUser) return sessionUser === room.owner
    const token = hostTokens.verify(socket.data.hostToken)
    return Boolean(
      token && token.username === room.owner && token.channel === room.id && userVersion(token.username) === token.version,
    )
  }

  // ---------- handlers ----------

  async function onHostJoin(socket, rawPayload, ack) {
    const payload = isPlainObject(rawPayload) ? rawPayload : {}
    if (!socket.data.joinLimiter()) return ack({ ok: false, error: MSG.joinRate, code: "rate-limited" })
    const sessionUser = await getSessionUsername(socket)
    if (!socket.connected) return undefined

    const identity = resolveHostIdentity(sessionUser, payload.hostToken)
    if (identity.error) return ack({ ok: false, error: identity.error, code: identity.code })
    const { username, channel } = identity

    // Se este socket estava em outro canal (ou era espectador), sai primeiro.
    if (socket.data.channel && !(socket.data.channel === channel && socket.data.role === "host")) {
      leaveCurrentRoom(socket)
    }

    const room = getOrCreateRoom(channel)
    const owner = room.owner

    let titleChanged = false
    // Título vazio volta ao padrão só ao começar uma transmissão: retomar uma que
    // está no ar (ex.: por outro aparelho) não apaga o título atual.
    if (typeof payload.title === "string" && (payload.title.trim() || !(room && room.live))) {
      const next = sanitizeTitle(payload.title, defaultTitle(owner))
      titleChanged = next !== titleOf(channel, owner)
      titles.set(channel, next)
    }

    const previousHostId = room.hostSocketId
    if (previousHostId && previousHostId !== socket.id) {
      const old = io.sockets.sockets.get(previousHostId)
      if (old) {
        old.emit("host:replaced")
        old.leave(room.id)
        detachSocket(old)
      }
    }

    if (room.graceTimer) clearTimeout(room.graceTimer)
    room.graceTimer = null
    room.graceUntil = null
    const newBroadcast = !room.live
    if (newBroadcast) {
      startBroadcast(room)
      // Após um reinício do app o navegador continua publicando no LiveKit:
      // reaproveita a identidade dele (do próprio canal) para não cortar o vídeo.
      if (livekit.isHostIdentityOf(channel, payload.mediaIdentity)) room.mediaHostId = payload.mediaIdentity
      room.mediaRoom = livekit.isHostIdentityOf(channel, payload.mediaRoom) ? payload.mediaRoom : room.mediaHostId
      // Modo de acesso: vale o do dono ao começar; no ar, muda só por "host:set-access".
      setOpen(room, payload.open === true, payload.openKey)
    }
    room.hostSocketId = socket.id
    room.hostIp = socket.data.ip || null
    if (payload.status !== undefined) room.status = sanitizeStatus(payload.status)

    // Token novo a cada entrada (renova a validade). Mantém a marca da sessão
    // de origem para que o logout continue podendo revogá-lo.
    const sessionId = socket.request.session && socket.request.session.id
    const tag = identity.fromSession ? hostTokens.sessionTag(sessionId) : identity.tag
    const hostToken = hostTokens.issue(channel, username, tag, userVersion(username))

    socket.join(room.id)
    socket.data.channel = room.id
    socket.data.role = "host"
    socket.data.name = username
    socket.data.hostToken = hostToken

    const title = titleOf(channel, owner)
    if (previousHostId !== socket.id) {
      socket.to(room.id).emit("host:online", {
        title,
        startedAt: room.startedAt,
        newBroadcast,
      })
    } else if (titleChanged) {
      socket.to(room.id).emit("room:update", { title })
    }
    socket.to(room.id).emit("host:status", room.status)

    // Quem já tinha sido aceito nesta transmissão (ex.: reinício do app) volta direto.
    for (const [id, waiting] of Array.from(room.pending)) {
      const viewerSocket = io.sockets.sockets.get(id)
      if (!viewerSocket) continue
      if (livekit.isViewerPass(waiting.pass, channel, waiting.mediaId, room.mediaRoom)) {
        viewerSocket.emit("viewer:admitted", admit(room, viewerSocket, waiting))
      } else {
        viewerSocket.emit("request:status", { live: true })
      }
    }

    ack({
      ok: true,
      channel,
      owner,
      link: sharePath(room),
      open: room.open,
      openKey: room.openKey,
      mediaRoom: room.mediaRoom,
      requests: publicPending(room),
      newBroadcast,
      room: { channel, title, startedAt: room.startedAt },
      viewers: publicViewers(room),
      history: room.chat.slice(),
      hostToken,
      livekit: livekit.hostCredentials(room.mediaRoom, room.mediaHostId, username),
    })
    return undefined
  }

  function onHostSetTitle(socket, payload, ack) {
    const room = hostRoomOf(socket)
    if (!room) return ack({ ok: false, error: MSG.notHost })
    const raw = isPlainObject(payload) ? payload.title : undefined
    if (raw !== null && raw !== undefined && typeof raw !== "string") {
      return ack({ ok: false, error: MSG.titleInvalid })
    }
    if (!socket.data.titleLimiter()) return ack({ ok: false, error: MSG.titleRate })
    const title = sanitizeTitle(raw, defaultTitle(room.owner))
    titles.set(room.id, title)
    io.to(room.id).emit("room:update", { title })
    return ack({ ok: true, title })
  }

  async function onViewerJoin(socket, payload, ack) {
    if (!isPlainObject(payload)) return ack({ ok: false, error: MSG.notFound, code: "not-found" })
    if (!socket.data.joinLimiter()) return ack({ ok: false, error: MSG.joinRate, code: "rate-limited" })
    // Quem está logado entra com o nome da conta, não com o que o navegador mandar.
    const account = await getSessionUsername(socket)
    if (!socket.connected) return undefined
    const link = resolveLink(payload.channel)
    if (!link) return ack({ ok: false, error: MSG.notFound, code: "not-found" })
    const { channel } = link
    if (isBanned(channel, socket.data.ip)) return ack({ ok: false, error: MSG.banned, code: "banned" })

    // Reentrada/troca de canal: sai do atual antes.
    if (socket.data.channel) leaveCurrentRoom(socket)

    const room = getOrCreateRoom(channel)
    // Identidade no LiveKit: reaproveitada quando o navegador já tinha uma (mediaKey assinada).
    const media = livekit.viewerIdentity(channel, payload.mediaKey)
    const pass = typeof payload.pass === "string" ? payload.pass.slice(0, 64) : null
    const accepted =
      room.live && !room.revoked.has(media.identity) && livekit.isViewerPass(pass, channel, media.identity, room.mediaRoom)
    // Chave desativada ou vencida só serve para quem já tinha entrado.
    const direct = link.viaKey && link.active && !room.revoked.has(media.identity)
    const reject = (error, code) => {
      maybeDeleteRoom(room)
      return ack({ ok: false, error, code })
    }
    if (link.viaKey && !direct && !accepted) return reject(MSG.notFound, "not-found")
    if ((direct || accepted) && room.viewers.size >= config.maxViewersPerRoom) return reject(MSG.full, "full")

    const viewer = {
      id: socket.id,
      name: sanitizeName(account || payload.name),
      mediaId: media.identity,
      mediaKey: media.mediaKey,
      pass,
      // Canal de quem está logado: é por ele que o estúdio mostra a foto da conta.
      channel: account ? directory.channelOf(account) : null,
    }
    socket.data.name = viewer.name
    socket.data.mediaId = media.identity
    socket.data.viaKey = link.viaKey

    if (direct || accepted) return ack(admit(room, socket, viewer))

    const sameIp = Array.from(room.pending.keys()).filter(
      (id) => io.sockets.sockets.get(id)?.data.ip === socket.data.ip,
    ).length
    if (room.pending.size >= MAX_PENDING_PER_ROOM || (socket.data.ip && sameIp >= MAX_PENDING_PER_IP)) {
      return reject(MSG.tooManyRequests, "full")
    }
    room.pending.set(socket.id, viewer)
    socket.data.channel = room.id
    socket.data.role = "pending"
    if (room.hostSocketId) io.to(room.hostSocketId).emit("request:new", { viewer: { id: viewer.id, name: viewer.name, channel: viewer.channel } })
    // Nada sobre a transmissão além de "está no ar" antes de o transmissor aceitar.
    return ack({
      ok: true,
      pending: true,
      owner: room.owner,
      live: Boolean(room.live && room.hostSocketId),
      mediaKey: media.mediaKey,
    })
  }

  /** O transmissor aceita ou recusa um pedido de entrada. */
  async function onHostAdmit(socket, payload, ack) {
    let room = hostRoomOf(socket)
    if (!room) return ack({ ok: false, error: MSG.notHost })
    if (!(await stillAuthorized(socket, room))) {
      revokeHost(socket, room)
      return ack({ ok: false, error: MSG.sessionExpired, code: "session-expired" })
    }
    room = hostRoomOf(socket)
    if (!room) return ack({ ok: false, error: MSG.notHost })
    const viewerId = isPlainObject(payload) ? payload.viewerId : null
    const viewer = typeof viewerId === "string" ? room.pending.get(viewerId) : null
    const target = viewer ? io.sockets.sockets.get(viewerId) : null
    if (!target) return ack({ ok: false, error: MSG.viewerNotFound })

    if (payload.accept === true) {
      if (room.viewers.size >= config.maxViewersPerRoom) return ack({ ok: false, error: MSG.full })
      room.revoked.delete(viewer.mediaId)
      target.emit("viewer:admitted", admit(room, target, viewer))
      return ack({ ok: true })
    }
    room.revoked.add(viewer.mediaId)
    const ip = target.data.ip
    if (ip && ip !== room.hostIp && ip !== socket.data.ip) ban(room.id, ip)
    target.emit("request:rejected")
    leaveCurrentRoom(target)
    return ack({ ok: true })
  }

  async function onHostSetAccess(socket, payload, ack) {
    let room = hostRoomOf(socket)
    if (!room) return ack({ ok: false, error: MSG.notHost })
    if (!(await stillAuthorized(socket, room))) {
      revokeHost(socket, room)
      return ack({ ok: false, error: MSG.sessionExpired, code: "session-expired" })
    }
    room = hostRoomOf(socket)
    if (!room) return ack({ ok: false, error: MSG.notHost })
    if (!socket.data.titleLimiter()) return ack({ ok: false, error: MSG.titleRate })
    setOpen(room, isPlainObject(payload) && payload.open === true)
    return ack({ ok: true, open: room.open, openKey: room.openKey, link: sharePath(room) })
  }

  /**
   * Token novo para (re)conectar ao LiveKit, no papel atual do socket.
   * Transmissor: só o dono do canal enquanto é o transmissor da sala.
   * Espectador: só quem entrou no canal (e não foi removido).
   */
  async function onMediaToken(socket, _payload, ack) {
    if (!livekit.enabled) return ack({ ok: false, error: MSG.mediaUnavailable, code: "unavailable" })
    if (!socket.data.mediaTokenLimiter()) return ack({ ok: false, error: MSG.mediaRate, code: "rate-limited" })
    const room = memberRoomOf(socket)
    if (!room) return ack({ ok: false, error: MSG.notInRoom, code: "not-in-room" })

    if (socket.data.role === "host") {
      if (!(await stillAuthorized(socket, room))) {
        revokeHost(socket, room)
        return ack({ ok: false, error: MSG.sessionExpired, code: "session-expired" })
      }
      if (hostRoomOf(socket) !== room) return ack({ ok: false, error: MSG.notHost, code: "not-host" })
      return ack({ ok: true, livekit: livekit.hostCredentials(room.mediaRoom, room.mediaHostId, room.owner) })
    }

    const viewer = room.viewers.get(socket.id)
    if (!viewer) return ack({ ok: false, error: MSG.notInRoom, code: "not-in-room" })
    if (isBanned(room.id, socket.data.ip)) return ack({ ok: false, error: MSG.banned, code: "banned" })
    if (!room.live) return ack({ ok: false, error: MSG.notLiveYet, code: "not-live" })
    return ack({ ok: true, livekit: livekit.viewerCredentials(room.mediaRoom, viewer.mediaId, viewer.name) })
  }

  function onHostStatus(socket, payload, ack) {
    const room = hostRoomOf(socket)
    if (!room) return ack({ ok: false, error: MSG.notHost })
    const status = sanitizeStatus(payload)
    if (status.paused === room.status.paused && status.sourceLost === room.status.sourceLost) return ack({ ok: true })
    room.status = status
    socket.to(room.id).emit("host:status", status)
    return ack({ ok: true })
  }

  function onChatSend(socket, payload, ack) {
    const room = memberRoomOf(socket)
    if (!room) return ack({ ok: false, error: MSG.notInRoom })
    const text = cleanText(isPlainObject(payload) ? payload.text : "")
    if (!text) return ack({ ok: false, error: MSG.chatEmpty })
    if (charLength(text) > CHAT_MAX_CHARS) return ack({ ok: false, error: MSG.chatTooLong })
    const isHost = room.hostSocketId === socket.id
    if (!socket.data.chatLimiter()) return ack({ ok: false, error: MSG.chatRate })
    if (!isHost && !ipLimitersOf(room, socket.data.ip).chat()) return ack({ ok: false, error: MSG.chatRate })

    const message = {
      id: crypto.randomBytes(6).toString("base64url"),
      name: isHost ? room.owner : socket.data.name || "Espectador",
      role: isHost ? "host" : "viewer",
      text,
      ts: Date.now(),
    }
    room.chat.push(message)
    if (room.chat.length > CHAT_HISTORY_LIMIT) room.chat.splice(0, room.chat.length - CHAT_HISTORY_LIMIT)
    io.to(room.id).emit("chat:message", message)
    return ack({ ok: true })
  }

  function onReaction(socket, payload, ack) {
    const room = memberRoomOf(socket)
    if (!room) return ack({ ok: false, error: MSG.notInRoom })
    const emoji = isPlainObject(payload) ? payload.emoji : null
    if (typeof emoji !== "string" || !REACTION_EMOJIS.includes(emoji)) {
      return ack({ ok: false, error: MSG.reactionInvalid })
    }
    const isHost = room.hostSocketId === socket.id
    if (!socket.data.reactionLimiter()) return ack({ ok: false, error: MSG.reactionRate })
    if (!isHost && !ipLimitersOf(room, socket.data.ip).reaction()) return ack({ ok: false, error: MSG.reactionRate })
    io.to(room.id).emit("reaction", { emoji, name: isHost ? room.owner : socket.data.name || "Espectador" })
    return ack({ ok: true })
  }

  async function onKick(socket, payload, ack) {
    let room = hostRoomOf(socket)
    if (!room) return ack({ ok: false, error: MSG.notHost })
    if (!(await stillAuthorized(socket, room))) {
      revokeHost(socket, room)
      return ack({ ok: false, error: MSG.sessionExpired, code: "session-expired" })
    }
    room = hostRoomOf(socket)
    if (!room) return ack({ ok: false, error: MSG.notHost })
    const viewerId = isPlainObject(payload) ? payload.viewerId : null
    if (typeof viewerId !== "string" || !room.viewers.has(viewerId)) {
      return ack({ ok: false, error: MSG.viewerNotFound })
    }
    const kicked = room.viewers.get(viewerId)
    // Corta o vídeo na hora, mesmo que o navegador ignore o aviso "kicked".
    if (kicked && kicked.mediaId) {
      room.revoked.add(kicked.mediaId)
      livekit.removeParticipant(room.mediaRoom, kicked.mediaId)
    }
    const target = io.sockets.sockets.get(viewerId)
    if (target) {
      // Impede a volta imediata pelo mesmo link por KICK_BAN_MS. Não bloqueia o IP
      // do próprio transmissor (amigos na mesma rede/LAN compartilham o IP).
      const ip = target.data.ip
      if (ip && ip !== room.hostIp && ip !== socket.data.ip) ban(room.id, ip)
      target.emit("kicked")
      leaveCurrentRoom(target)
      // Pequeno atraso para o evento "kicked" ser entregue antes de desconectar.
      setTimeout(() => target.disconnect(true), 200).unref()
    } else {
      room.viewers.delete(viewerId)
      socket.emit("viewer:left", { viewerId })
      emitViewerCount(room)
    }
    console.log(`[canal] ${room.id}: espectador removido pelo transmissor`)
    return ack({ ok: true })
  }

  async function onHostEnd(socket, _payload, ack) {
    const room = hostRoomOf(socket)
    if (!room) return ack({ ok: false, error: MSG.notHost })
    if (!(await stillAuthorized(socket, room))) {
      revokeHost(socket, room)
      return ack({ ok: false, error: MSG.sessionExpired, code: "session-expired" })
    }
    if (hostRoomOf(socket) !== room) return ack({ ok: false, error: MSG.notHost })
    endBroadcast(room, "host-ended")
    return ack({ ok: true })
  }

  // ---------- registro ----------

  const noop = () => {}

  function on(socket, event, handler) {
    socket.on(event, async (...args) => {
      const ack = typeof args[args.length - 1] === "function" ? args.pop() : noop
      let answered = false
      const safeAck = (response) => {
        if (answered) return
        answered = true
        try {
          ack(response)
        } catch {
          /* ignora */
        }
      }
      try {
        await handler(socket, args[0], safeAck)
      } catch (error) {
        console.error(`[socket] erro em "${event}":`, error)
        safeAck({ ok: false, error: MSG.internal })
      }
    })
  }

  // Limite de conexões simultâneas por IP (dificulta encher o canal com bots).
  io.use((socket, next) => {
    let ip = null
    try {
      ip = getClientIp(socket.request) || null
    } catch {
      ip = null
    }
    socket.data.ip = ip
    if (!ip) return next()
    const count = socketsPerIp.get(ip) || 0
    if (count >= MAX_SOCKETS_PER_IP) {
      console.warn(`[socket] conexão recusada: limite de ${MAX_SOCKETS_PER_IP} conexões por IP`)
      return next(new Error(MSG.tooManyConnections))
    }
    socketsPerIp.set(ip, count + 1)
    socket.data.ipCounted = true
    return next()
  })

  io.on("connection", (socket) => {
    socket.data.channel = null
    socket.data.role = null
    socket.data.chatLimiter = createRateLimiter(5, 5000)
    socket.data.reactionLimiter = createRateLimiter(10, 5000)
    socket.data.joinLimiter = createRateLimiter(JOINS_MAX, JOINS_WINDOW_MS)
    socket.data.mediaTokenLimiter = createRateLimiter(MEDIA_TOKENS_MAX, MEDIA_TOKENS_WINDOW_MS)
    socket.data.titleLimiter = createRateLimiter(TITLE_CHANGES_MAX, 10_000)
    const floodLimiter = createRateLimiter(SOCKET_EVENTS_MAX, SOCKET_EVENTS_WINDOW_MS)

    socket.use((_packet, next) => {
      if (floodLimiter()) return next()
      console.warn(`[socket] ${socket.id} desconectado por excesso de eventos`)
      socket.disconnect(true)
      return undefined
    })

    on(socket, "host:join", onHostJoin)
    on(socket, "host:set-title", onHostSetTitle)
    on(socket, "viewer:join", onViewerJoin)
    on(socket, "media:token", onMediaToken)
    on(socket, "host:status", onHostStatus)
    on(socket, "chat:send", onChatSend)
    on(socket, "reaction:send", onReaction)
    on(socket, "host:kick", onKick)
    on(socket, "host:admit", onHostAdmit)
    on(socket, "host:set-access", onHostSetAccess)
    on(socket, "host:end", onHostEnd)

    socket.on("disconnect", () => {
      try {
        leaveCurrentRoom(socket, { disconnecting: true })
      } catch (error) {
        console.error("[socket] erro ao desconectar:", error)
      }
      if (socket.data.ipCounted && socket.data.ip) {
        socket.data.ipCounted = false
        const left = (socketsPerIp.get(socket.data.ip) || 1) - 1
        if (left > 0) socketsPerIp.set(socket.data.ip, left)
        else socketsPerIp.delete(socket.data.ip)
      }
    })
  })

  /** Encerra a transmissão do canal do usuário pelo HTTP (fallback do "Encerrar" sem socket). */
  function endBroadcastByOwner(channelId, username) {
    const channel = directory.resolve(channelId)
    if (!channel) return { status: 404, error: MSG.notFound }
    if (directory.ownerOf(channel) !== username) return { status: 403, error: "Este canal pertence a outra conta." }
    const room = rooms.get(channel)
    if (!room || !room.live) return { status: 404, error: MSG.notLive }
    if (room.hostSocketId) {
      const hostSocket = io.sockets.sockets.get(room.hostSocketId)
      if (hostSocket) hostSocket.emit("room:ended", { reason: "host-ended" })
    }
    endBroadcast(room, "host-ended")
    return { status: 200 }
  }

  /**
   * A sessão HTTP foi encerrada (logout): revoga os tokens de transmissor dela
   * e tira o papel de transmissor dos sockets abertos com essa sessão.
   */
  function onSessionEnded(sessionId) {
    if (typeof sessionId !== "string" || !sessionId) return
    hostTokens.revokeSession(sessionId)
    for (const socket of io.sockets.sockets.values()) {
      const sess = socket.request && socket.request.session
      if (!sess || sess.id !== sessionId) continue
      const room = hostRoomOf(socket)
      if (room) revokeHost(socket, room)
    }
  }

  /** A conta tem transmissão no ar ou um transmissor conectado. */
  function isBroadcasting(username) {
    const room = rooms.get(directory.channelOf(username))
    return Boolean(room && (room.live || room.hostSocketId))
  }

  /** Conta apagada, renomeada ou com a senha redefinida: encerra o que era dela. */
  function revokeUser(username) {
    const channel = directory.channelOf(username)
    const room = channel && rooms.get(channel)
    if (!room) return
    const hostSocket = room.hostSocketId && io.sockets.sockets.get(room.hostSocketId)
    if (hostSocket) hostSocket.emit("session:ended")
    endBroadcast(room, "host-ended")
    if (hostSocket && hostSocket.data.channel === room.id) leaveCurrentRoom(hostSocket)
    for (const id of Array.from(room.pending.keys())) {
      const socket = io.sockets.sockets.get(id)
      if (!socket) continue
      socket.emit("link:expired")
      leaveCurrentRoom(socket)
    }
    maybeDeleteRoom(room)
  }

  /** Avisa todos os canais ao vivo que o servidor vai reiniciar. */
  function notifyShutdown() {
    for (const room of rooms.values()) {
      if (room.live) io.to(room.id).emit("room:ended", { reason: "server-restart" })
    }
  }

  return {
    getChannelInfo,
    resolveLink,
    isBroadcasting,
    revokeUser,
    listLive,
    endBroadcastByOwner,
    onSessionEnded,
    notifyShutdown,
    get size() {
      return rooms.size
    },
    get liveCount() {
      let n = 0
      for (const room of rooms.values()) if (room.live) n += 1
      return n
    },
  }
}

module.exports = { createRoomManager, sanitizeTitle, defaultTitle, TITLE_MAX_CHARS }
