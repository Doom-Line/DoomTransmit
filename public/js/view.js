"use strict"

/*
 * Página do espectador.
 * - Socket.IO: canal, presença, chat, reações e estados (aguardando/ao vivo/encerrada).
 * - Vídeo e áudio chegam do servidor LiveKit (SFU). O espectador entra na sala de
 *   mídia assim que entra no canal e fica lá entre uma transmissão e outra: quando
 *   o transmissor publica, a trilha chega sozinha (sem recarregar a página).
 * - adaptiveStream: o servidor envia a camada do simulcast que cabe no tamanho do
 *   player e na conexão de cada um; com a aba escondida, o vídeo pausa (o áudio segue).
 */
;(() => {
  const {
    $,
    setIcon,
    toast,
    api,
    toMs,
    formatDuration,
    emitAck,
    store,
    formatBitrate,
    plural,
    sanitizeName,
    isTypingTarget,
    floatReaction,
    buildReactionBar,
    createChat,
    mediaServerUrl,
    getChannelFromLocation,
  } = DT

  const LK = window.LivekitClient || null

  // Link fixo por conta: /w/<canal>.
  const channel = getChannelFromLocation()
  const ENDED_TO_WAITING_MS = 5000
  const MEDIA_RETRY_MAX_MS = 15_000

  const dom = {
    topTitle: $("#topTitle"),
    statusPill: $("#statusPill"),
    statusDot: $("#statusDot"),
    statusText: $("#statusText"),
    gateView: $("#gateView"),
    gateCode: $("#gateCode"),
    gateInvalid: $("#gateInvalid"),
    gateNotFound: $("#gateNotFound"),
    gateRetryBtn: $("#gateRetryBtn"),
    gateForm: $("#gateForm"),
    nameInput: $("#nameInput"),
    playerView: $("#playerView"),
    player: $("#player"),
    video: $("#video"),
    reactionLayer: $("#reactionLayer"),
    liveBadge: $("#liveBadge"),
    liveBadgeText: $("#liveBadgeText"),
    viewerBadge: $("#viewerBadge"),
    playerTitle: $("#playerTitle"),
    playerState: $("#playerState"),
    stateSpinner: $("#stateSpinner"),
    stateIcon: $("#stateIcon"),
    stateTitle: $("#stateTitle"),
    stateCountdown: $("#stateCountdown"),
    stateText: $("#stateText"),
    stateRetryBtn: $("#stateRetryBtn"),
    hostBanner: $("#hostBanner"),
    hostBannerText: $("#hostBannerText"),
    hostBannerCount: $("#hostBannerCount"),
    statusBanner: $("#statusBanner"),
    unmuteBtn: $("#unmuteBtn"),
    statsOverlay: $("#statsOverlay"),
    stRes: $("#stRes"),
    stFps: $("#stFps"),
    stBitrate: $("#stBitrate"),
    stLoss: $("#stLoss"),
    stJitter: $("#stJitter"),
    stLayer: $("#stLayer"),
    stCodec: $("#stCodec"),
    stConn: $("#stConn"),
    controls: $("#controls"),
    playBtn: $("#playBtn"),
    muteBtn: $("#muteBtn"),
    volume: $("#volume"),
    liveLabel: $("#liveLabel"),
    statsBtn: $("#statsBtn"),
    pipBtn: $("#pipBtn"),
    theaterBtn: $("#theaterBtn"),
    fullscreenBtn: $("#fullscreenBtn"),
    roomTitle: $("#roomTitle"),
    viewerCountText: $("#viewerCountText"),
    uptimeWrap: $("#uptimeWrap"),
    uptimeText: $("#uptimeText"),
    reactionBar: $("#reactionBar"),
    chatPanel: $("#chatPanel"),
    chatToggle: $("#chatToggle"),
    unread: $("#unread"),
  }

  const state = {
    name: "Espectador",
    /** Nome da conta, quando quem assiste está logado. */
    account: "",
    socket: null,
    joined: false,
    everJoined: false,
    terminal: false,
    current: null,
    title: "",
    owner: "",
    endedTimer: null,
    hostOnline: false,
    hostStatus: { paused: false, sourceLost: false },
    sourceCheck: null,
    /** Sala do LiveKit (LivekitClient.Room). */
    lk: null,
    lkAttempts: 0,
    lkRetryTimer: null,
    /** Identidade assinada pelo servidor: reaproveitada ao reentrar no canal. */
    mediaKey: null,
    /** Passe desta transmissão: prova que o transmissor já aceitou a entrada. */
    pass: null,
    videoTrack: null,
    videoPub: null,
    audioTrack: null,
    graceEnd: 0,
    graceTimer: null,
    restartPending: false,
    restartDeadline: 0,
    /** Preferência de som do usuário (o LiveKit mexe em video.muted ao anexar trilhas). */
    userMuted: false,
    forcedMute: false,
    statsTimer: null,
    statsPrev: null,
    unread: 0,
    reactionTimes: [],
    startedAt: null,
  }

  /* ------------------------------------------------------------------ */
  /* Estados da tela                                                     */
  /* ------------------------------------------------------------------ */

  const STATES = {
    connecting: {
      pill: ["warn", "Conectando"],
      spinner: true,
      title: "Conectando…",
      text: "Entrando no canal.",
    },
    waiting: {
      pill: ["warn", "Aguardando"],
      icon: "clock",
      title: "Aguardando o transmissor",
      text: "A transmissão ainda não começou. O vídeo aparece aqui automaticamente assim que ela iniciar.",
    },
    grace: {
      pill: ["warn", "Transmissor offline"],
      icon: "refresh",
      iconClass: "state-icon--warn",
      title: "O transmissor caiu",
      text: "Aguardando ele voltar. Se não voltar a tempo, a transmissão será encerrada.",
      countdown: true,
    },
    negotiating: {
      pill: ["warn", "Conectando"],
      spinner: true,
      title: "Conectando ao vídeo…",
      text: "Recebendo o vídeo do servidor.",
    },
    reconnecting: {
      pill: ["warn", "Reconectando"],
      spinner: true,
      title: "Reconectando…",
      text: "Tentando restabelecer a conexão.",
    },
    live: {
      pill: ["live", "Ao vivo"],
    },
    nosource: {
      pill: ["warn", "Sem vídeo"],
      icon: "swap",
      iconClass: "state-icon--warn",
      title: "O transmissor está trocando de fonte",
      text: "A conexão continua ativa. O vídeo volta sozinho assim que ele escolher o que compartilhar.",
    },
    ended: {
      pill: ["idle", "Encerrada"],
      icon: "check-circle",
      title: "Transmissão encerrada",
      text: "O transmissor encerrou a transmissão. Valeu por assistir!",
      spinner: false,
    },
    kicked: {
      pill: ["error", "Removido"],
      icon: "ban",
      iconClass: "state-icon--danger",
      title: "Você foi removido",
      text: "O transmissor removeu você desta transmissão.",
    },
    notfound: {
      pill: ["error", "Indisponível"],
      icon: "alert",
      iconClass: "state-icon--danger",
      title: "Canal não encontrado",
      text: "Confira se o link está certo.",
      retry: true,
    },
    unavailable: {
      pill: ["error", "Indisponível"],
      icon: "alert",
      iconClass: "state-icon--danger",
      title: "Vídeo indisponível",
      text: "O servidor de vídeo não está disponível agora. Tente novamente daqui a pouco.",
      retry: true,
    },
    full: {
      pill: ["error", "Sala cheia"],
      icon: "users",
      iconClass: "state-icon--warn",
      title: "Sala cheia",
      text: "Esta transmissão atingiu o limite de espectadores. Tente novamente daqui a pouco.",
      retry: true,
    },
  }

  Object.assign(STATES, {
    asking: {
      pill: ["warn", "Aguardando aceite"],
      spinner: true,
      title: "Pedido enviado",
      text: "O transmissor precisa aceitar a sua entrada. Deixe esta página aberta.",
    },
    rejected: {
      pill: ["error", "Recusado"],
      icon: "ban",
      iconClass: "state-icon--danger",
      title: "Entrada recusada",
      text: "O transmissor não aceitou a sua entrada.",
    },
    expired: {
      pill: ["idle", "Encerrada"],
      icon: "check-circle",
      title: "Este link expirou",
      text: "A transmissão acabou. Peça o link novo a quem transmite.",
    },
  })

  const ENDED_TEXTS = {
    "host-ended": "O transmissor encerrou a transmissão. Valeu por assistir!",
    "host-timeout": "O transmissor não voltou a tempo e a transmissão foi encerrada.",
    "server-restart": "O servidor foi reiniciado e a transmissão não pôde continuar.",
  }

  /** Canal sem transmissão: fica conectado e entra sozinho na próxima. */
  function goWaiting() {
    clearTimeout(state.endedTimer)
    state.endedTimer = null
    if (state.terminal) return
    const who = state.owner || "O transmissor"
    setState("waiting", {
      title: `${who} não está ao vivo agora`,
      text: "Quando a transmissão começar, seu pedido de entrada aparece para o transmissor.",
    })
  }

  /** Fim de uma transmissão: mostra "encerrada" por alguns segundos e volta a aguardar. */
  function broadcastEnded(reason) {
    clearTimeout(state.sourceCheck)
    stopGrace()
    // Cada transmissão tem a própria sala de mídia, e a entrada precisa ser aceita de novo.
    disconnectMedia()
    leaveAudience()
    state.hostOnline = false
    state.startedAt = null
    updateUptime()
    dom.hostBanner.hidden = true
    dom.unmuteBtn.hidden = true
    if (document.pictureInPictureElement) document.exitPictureInPicture().catch(() => {})
    setState("ended", {
      text: `${ENDED_TEXTS[reason] || ENDED_TEXTS["host-ended"]} Deixe esta página aberta para pedir entrada na próxima.`,
    })
    clearTimeout(state.endedTimer)
    state.endedTimer = setTimeout(() => {
      if (state.current === "ended" && !state.hostOnline) goWaiting()
    }, ENDED_TO_WAITING_MS)
  }

  /** Fora da plateia: sem chat, reações nem passe (aguardando aceite ou a próxima transmissão). */
  function leaveAudience() {
    state.joined = false
    state.pass = null
    chat.setHistory([])
    chat.setEnabled(false)
    setReactionsEnabled(false)
    setViewerCount(0)
  }

  function setPill(kind, text) {
    dom.statusPill.className = `pill${kind === "live" ? " pill--live" : kind === "warn" ? " pill--warn" : kind === "error" ? " pill--error" : ""}`
    dom.statusDot.className = `dot${kind === "live" ? " dot--live" : kind === "warn" ? " dot--warn" : kind === "error" ? " dot--error" : ""}`
    dom.statusText.textContent = text
  }

  function setState(kind, options = {}) {
    const def = STATES[kind]
    if (!def) return
    state.current = kind
    setPill(def.pill[0], def.pill[1])

    const isLive = kind === "live"
    // Vídeo ainda chegando, mas o transmissor caiu do servidor: o selo não pode dizer "Ao vivo".
    if (isLive && state.graceTimer) setPill("warn", "Transmissor reconectando")
    dom.playerState.hidden = isLive
    // Controles só fazem sentido com vídeo; fora disso não podem cobrir o aviso.
    dom.player.classList.toggle("is-live", isLive)
    dom.liveBadge.classList.toggle("live-badge--off", !isLive)
    dom.liveBadgeText.textContent = isLive ? "AO VIVO" : state.terminal ? "OFFLINE" : "AGUARDE"
    dom.liveLabel.hidden = !isLive
    if (isLive) {
      wake()
    } else {
      dom.player.classList.remove("is-idle")
    }

    if (!isLive) {
      dom.stateSpinner.hidden = !def.spinner
      dom.stateIcon.hidden = Boolean(def.spinner) || !def.icon
      if (def.icon) {
        dom.stateIcon.className = `state-icon${def.iconClass ? ` ${def.iconClass}` : ""}`
        setIcon(dom.stateIcon.querySelector(".i"), def.icon)
      }
      dom.stateTitle.textContent = options.title || def.title
      dom.stateText.textContent = options.text || def.text || ""
      dom.stateCountdown.hidden = !def.countdown
      dom.stateRetryBtn.hidden = !def.retry
      if (def.countdown) updateCountdown()
    }

    const titleText = state.title || "Transmissão"
    updateStatusBanner()
    if (isLive) document.title = `● ${titleText} · DoomTransmit`
    else if (state.terminal) document.title = `${def.title} · DoomTransmit`
    else document.title = `${titleText} · DoomTransmit`
  }

  function setTitle(title) {
    state.title = typeof title === "string" ? title.trim().slice(0, 80) : ""
    const shown = state.title || "Transmissão sem título"
    dom.roomTitle.textContent = shown
    dom.topTitle.textContent = shown
    dom.topTitle.title = shown
    dom.playerTitle.textContent = shown
  }

  function updateUptime() {
    const show = Boolean(state.startedAt) && !state.terminal
    dom.uptimeWrap.hidden = !show
    if (show) dom.uptimeText.textContent = `No ar há ${formatDuration(Date.now() - state.startedAt)}`
  }

  function setViewerCount(count) {
    const n = Math.max(0, Number(count) || 0)
    dom.viewerBadge.textContent = String(n)
    dom.viewerCountText.textContent = plural(n, "espectador", "espectadores")
  }

  /* ------------------------------------------------------------------ */
  /* Contagem regressiva quando o transmissor cai                        */
  /* ------------------------------------------------------------------ */

  // Os números mudam a cada segundo; ficam fora das regiões "aria-live" (role=timer
  // e aria-hidden) para o leitor de tela não anunciar cada segundo.
  function updateCountdown() {
    const remaining = Math.max(0, Math.ceil((state.graceEnd - Date.now()) / 1000))
    dom.stateCountdown.textContent = remaining > 0 ? `${remaining} s` : "Encerrando…"
    dom.hostBannerCount.textContent = remaining > 0 ? `(${remaining} s)` : ""
    const bannerText = remaining > 0 ? "O transmissor está reconectando…" : "O transmissor não voltou. Encerrando…"
    if (dom.hostBannerText.textContent !== bannerText) dom.hostBannerText.textContent = bannerText
  }

  /* Aviso discreto quando o transmissor pausou (o vídeo fica preto). */
  function updateStatusBanner() {
    dom.statusBanner.hidden = !(state.current === "live" && state.hostStatus.paused && !state.hostStatus.sourceLost)
  }

  function videoHasFrames() {
    const track = state.videoTrack && state.videoTrack.mediaStreamTrack
    return Boolean(track && track.readyState === "live" && !track.muted && dom.video.readyState >= 2)
  }

  /** Vai para "ao vivo" se há quadros chegando. */
  function maybeGoLive() {
    if (state.terminal || !state.videoTrack || state.current === "live") return
    if (state.hostStatus.sourceLost) return
    if (videoHasFrames()) setState("live")
  }

  function applyHostStatus(raw) {
    const next = {
      paused: Boolean(raw && raw.paused === true),
      sourceLost: Boolean(raw && raw.sourceLost === true),
    }
    const wasLost = state.hostStatus.sourceLost
    state.hostStatus = next
    clearTimeout(state.sourceCheck)
    if (state.terminal) return
    if (next.sourceLost) {
      if (state.current === "live" || state.current === "negotiating" || state.videoTrack) setState("nosource")
    } else if (wasLost && state.current === "nosource") {
      setState("negotiating", { text: "O transmissor escolheu uma nova fonte. Carregando o vídeo…" })
      state.sourceCheck = setTimeout(maybeGoLive, 1500)
    }
    updateStatusBanner()
  }

  function startGrace(seconds) {
    stopGrace()
    state.graceEnd = Date.now() + Math.max(1, seconds) * 1000
    updateCountdown()
    state.graceTimer = setInterval(updateCountdown, 500)
  }

  function stopGrace() {
    const wasActive = Boolean(state.graceTimer)
    clearInterval(state.graceTimer)
    state.graceTimer = null
    dom.hostBanner.hidden = true
    if (wasActive && state.current === "live" && !state.terminal) setPill("live", "Ao vivo")
  }

  /* ------------------------------------------------------------------ */
  /* LiveKit (vídeo e áudio)                                             */
  /* ------------------------------------------------------------------ */

  function mediaState() {
    return state.lk ? state.lk.state : "disconnected"
  }

  /** Reaplica a preferência de som (o LiveKit muda video.muted ao anexar trilhas). */
  function applyMutePref() {
    const muted = state.userMuted || state.forcedMute
    if (dom.video.muted !== muted) dom.video.muted = muted
  }

  async function tryPlay() {
    try {
      await dom.video.play()
    } catch (err) {
      if (err && err.name === "NotAllowedError" && !state.userMuted) {
        // O navegador bloqueou o som: toca mudo e oferece o botão.
        state.forcedMute = true
        dom.video.muted = true
        dom.unmuteBtn.hidden = false
        try {
          await dom.video.play()
        } catch {
          /* ignorado */
        }
      }
    }
  }

  function attachTrack(track, publication) {
    if (!track || !dom.video) return
    // Já anexada (ex.: Reconnected/attachExisting): só reaplica som e play, sem novos listeners.
    if (track === state.videoTrack || track === state.audioTrack) {
      if (publication && track === state.videoTrack) state.videoPub = publication
      applyMutePref()
      tryPlay()
      updatePlayUi()
      return
    }
    if (track.kind === "video") {
      if (state.videoTrack && state.videoTrack !== track) state.videoTrack.detach(dom.video)
      state.videoTrack = track
      state.videoPub = publication || null
      state.statsPrev = null
      track.attach(dom.video)
      // Quadros voltaram (ex.: o transmissor retomou ou trocou de fonte).
      const msTrack = track.mediaStreamTrack
      if (msTrack) {
        msTrack.addEventListener("unmute", () => {
          if (state.videoTrack === track) setTimeout(maybeGoLive, 200)
        })
      }
    } else if (track.kind === "audio") {
      if (state.audioTrack && state.audioTrack !== track) state.audioTrack.detach(dom.video)
      state.audioTrack = track
      track.attach(dom.video)
    } else {
      return
    }
    applyMutePref()
    tryPlay()
    updatePlayUi()
  }

  function detachTrack(track) {
    if (!track) return
    if (track === state.videoTrack) {
      track.detach(dom.video)
      state.videoTrack = null
      state.videoPub = null
    } else if (track === state.audioTrack) {
      track.detach(dom.video)
      state.audioTrack = null
    }
    updatePlayUi()
  }

  function detachAll() {
    for (const track of [state.videoTrack, state.audioTrack]) {
      if (!track) continue
      try {
        track.detach(dom.video)
      } catch {
        /* ignorado */
      }
    }
    state.videoTrack = null
    state.videoPub = null
    state.audioTrack = null
    state.statsPrev = null
    dom.video.srcObject = null
    updatePlayUi()
  }

  /** Anexa as trilhas que já estão chegando (ex.: depois de uma transmissão encerrar e outra começar). */
  function attachExisting() {
    const room = state.lk
    if (!room || !room.remoteParticipants) return
    for (const participant of room.remoteParticipants.values()) {
      for (const pub of participant.trackPublications.values()) {
        if (pub.track && pub.isSubscribed) attachTrack(pub.track, pub)
      }
    }
  }

  function onVideoArrived() {
    if (state.terminal) return
    clearTimeout(state.endedTimer)
    state.endedTimer = null
    if (state.hostStatus.sourceLost) {
      if (state.current !== "nosource") setState("nosource")
      return
    }
    if (state.current !== "live") {
      setState("negotiating", { text: "Carregando o vídeo…" })
      setTimeout(maybeGoLive, 300)
    }
  }

  function onVideoGone() {
    if (state.terminal) return
    if (!["live", "negotiating", "nosource", "reconnecting"].includes(state.current)) return
    if (state.hostStatus.sourceLost) setState("nosource")
    else if (!state.hostOnline && state.graceTimer) setState("grace")
    else if (!state.hostOnline) goWaiting()
    else setState("negotiating", { text: "O vídeo foi interrompido. Aguardando o transmissor…" })
  }

  /** Token de mídia novo (para reconectar ao LiveKit). */
  async function fetchMediaToken() {
    if (!state.socket || !state.socket.connected || !state.joined) return null
    const res = await emitAck(state.socket, "media:token", {}, 8000)
    if (res.ok && res.livekit && typeof res.livekit.token === "string") return res.livekit
    if (res.code === "banned") terminal("kicked", res.error)
    return null
  }

  function scheduleMediaReconnect() {
    clearTimeout(state.lkRetryTimer)
    // Sem canal: o próximo viewer:join (ack) reconecta.
    if (state.terminal || !state.joined) return
    state.lkAttempts += 1
    const delay = Math.min(MEDIA_RETRY_MAX_MS, 1000 * 2 ** Math.min(state.lkAttempts - 1, 4))
    state.lkRetryTimer = setTimeout(() => connectMedia(null), delay)
  }

  function wireRoom(room) {
    const E = LK.RoomEvent
    room
      .on(E.TrackSubscribed, (track, publication) => {
        if (state.lk !== room) return
        attachTrack(track, publication)
        if (track.kind === "video") onVideoArrived()
      })
      .on(E.TrackUnsubscribed, (track) => {
        if (state.lk !== room) return
        const wasVideo = track === state.videoTrack
        detachTrack(track)
        if (wasVideo) onVideoGone()
      })
      .on(E.TrackUnmuted, (publication) => {
        if (state.lk === room && publication && publication.kind === "video") setTimeout(maybeGoLive, 200)
      })
      .on(E.Reconnecting, () => {
        if (state.lk !== room || state.terminal) return
        if (state.current === "live") setState("reconnecting", { text: "A conexão de vídeo oscilou. Reconectando…" })
      })
      .on(E.Reconnected, () => {
        if (state.lk !== room || state.terminal) return
        attachExisting()
        if (state.videoTrack) {
          if (state.current === "reconnecting") setState("negotiating", { text: "Reconectado. Carregando o vídeo…" })
          setTimeout(maybeGoLive, 300)
        } else if (state.current === "reconnecting") {
          if (state.hostOnline) setState("negotiating")
          else goWaiting()
        }
      })
      .on(E.Disconnected, (reason) => {
        if (state.lk !== room) return
        state.lk = null
        const hadVideo = Boolean(state.videoTrack)
        detachAll()
        if (state.terminal) return
        if (hadVideo || ["live", "negotiating", "nosource"].includes(state.current)) {
          setState("reconnecting", { text: "A conexão de vídeo caiu. Reconectando…" })
        }
        // Removido pelo transmissor: o aviso "kicked" chega pelo servidor; se não chegar,
        // a reconexão é recusada pelo próprio servidor (bloqueio por IP).
        const removed = LK.DisconnectReason && reason === LK.DisconnectReason.PARTICIPANT_REMOVED
        if (removed) state.lkAttempts = Math.max(state.lkAttempts, 2)
        scheduleMediaReconnect()
      })
      .on(E.AudioPlaybackStatusChanged, () => {
        if (state.lk !== room || state.terminal) return
        if (!room.canPlaybackAudio && !state.userMuted) {
          state.forcedMute = true
          dom.unmuteBtn.hidden = false
        }
      })
  }

  /** Entra na sala de mídia do canal (se ainda não estiver). */
  async function connectMedia(creds) {
    if (state.terminal || !LK) return
    if (state.lk && state.lk.state !== "disconnected") return
    clearTimeout(state.lkRetryTimer)

    const room = new LK.Room({
      // Recebe a camada que cabe no tamanho do player e pausa o vídeo com a aba
      // escondida. Densidade padrão do LiveKit (no máximo 2x): celulares com tela 3x
      // não puxam a camada mais pesada pelo 4G.
      adaptiveStream: true,
      dynacast: true,
      webAudioMix: false, // o áudio sai pelo próprio <video>: volume e mudo continuam funcionando
      disconnectOnPageLeave: true,
    })
    state.lk = room
    wireRoom(room)

    try {
      const c = creds && typeof creds.token === "string" ? creds : await fetchMediaToken()
      if (!c) throw new Error("sem token de mídia")
      if (state.lk !== room || state.terminal) return
      await room.connect(mediaServerUrl(c.url), c.token, { autoSubscribe: true })
      if (state.lk !== room || state.terminal) {
        room.disconnect().catch(() => {})
        return
      }
      state.lkAttempts = 0
      attachExisting()
      if (!state.videoTrack && state.current === "reconnecting") {
        if (state.hostOnline) setState("negotiating")
        else goWaiting()
      }
    } catch (err) {
      if (state.lk !== room) return
      console.warn("LiveKit: falha ao conectar", err)
      state.lk = null
      room.removeAllListeners()
      room.disconnect().catch(() => {})
      if (state.terminal) return
      // Falhas seguidas (ex.: portas de mídia bloqueadas no firewall): avisa em vez de
      // deixar um "Conectando…" eterno. As tentativas continuam.
      if (state.lkAttempts >= 2 && (state.hostOnline || ["negotiating", "reconnecting"].includes(state.current))) {
        setState("negotiating", {
          title: "Sem conexão com o servidor de vídeo",
          text: "Não foi possível conectar ao servidor de vídeo. Tentando de novo…",
        })
      }
      scheduleMediaReconnect()
    }
  }

  function disconnectMedia() {
    clearTimeout(state.lkRetryTimer)
    const room = state.lk
    state.lk = null
    if (room) {
      room.removeAllListeners()
      room.disconnect().catch(() => {})
    }
    detachAll()
  }

  /* ------------------------------------------------------------------ */
  /* Socket.IO                                                           */
  /* ------------------------------------------------------------------ */

  function connect() {
    if (typeof window.io !== "function") {
      terminal("notfound", "Não foi possível carregar a conexão em tempo real. Recarregue a página.")
      return
    }
    const socket = window.io({ transports: ["websocket", "polling"] })
    state.socket = socket

    socket.on("connect", join)

    socket.on("viewer:admitted", (res) => {
      if (!state.terminal && res && res.ok) applyAdmission(res)
    })

    socket.on("request:status", (payload) => {
      if (state.terminal || state.joined) return
      state.hostOnline = Boolean(payload && payload.live)
      if (state.hostOnline) {
        clearTimeout(state.endedTimer)
        state.endedTimer = null
        setState("asking")
      } else if (state.current !== "ended") {
        goWaiting()
      }
    })

    socket.on("request:rejected", () => terminal("rejected"))

    socket.on("link:expired", () => terminal("expired"))

    socket.on("disconnect", (reason) => {
      if (state.terminal) return
      state.joined = false
      chat.setEnabled(false)
      setReactionsEnabled(false)
      stopGrace()
      if (state.current === "live") {
        // O vídeo vem do servidor de mídia e continua tocando; só o chat cai.
        setPill("warn", "Reconectando")
      } else {
        setState("reconnecting", {
          text: state.restartPending
            ? "O servidor está reiniciando. Reconectando automaticamente…"
            : "A conexão com o servidor caiu. Tentando reconectar…",
        })
      }
      if (reason === "io server disconnect") {
        setTimeout(() => {
          if (!state.terminal && !socket.connected) socket.connect()
        }, 1500)
      }
    })

    socket.on("connect_error", () => {
      // Recusa do servidor (ex.: conexões demais por IP): o cliente não tenta sozinho.
      if (!socket.active) {
        setTimeout(() => {
          if (!state.terminal && !socket.connected) socket.connect()
        }, 5000)
      }
      if (state.terminal || state.current === "reconnecting" || state.current === "live") return
      setState("reconnecting", { text: "Sem conexão com o servidor. Tentando novamente…" })
    })

    socket.on("room:viewers", (payload) => {
      if (payload && Number.isFinite(Number(payload.count))) setViewerCount(payload.count)
    })

    socket.on("host:offline", (payload) => {
      if (state.terminal) return
      const grace = Number(payload && payload.graceSeconds)
      state.hostOnline = false
      startGrace(Number.isFinite(grace) && grace > 0 ? grace : 30)
      if (state.current === "live") {
        // O vídeo pode continuar chegando pelo servidor de mídia: só avisa.
        dom.hostBanner.hidden = false
        setPill("warn", "Transmissor reconectando")
      } else {
        setState("grace")
      }
    })

    socket.on("host:online", (payload) => {
      if (state.terminal) return
      state.hostOnline = true
      clearTimeout(state.endedTimer)
      state.endedTimer = null
      if (payload && typeof payload.title === "string") setTitle(payload.title)
      if (payload && payload.newBroadcast) chat.setHistory([])
      if (payload && payload.startedAt) {
        state.startedAt = toMs(payload.startedAt)
        updateUptime()
      }
      stopGrace()
      // Sem recarregar nada: se o vídeo já está chegando, segue; senão aguarda a trilha.
      if (!state.videoTrack) attachExisting()
      if (state.videoTrack) {
        if (state.current !== "live") onVideoArrived()
      } else if (!state.hostStatus.sourceLost) {
        setState("negotiating", {
          text: payload && payload.newBroadcast ? "A transmissão começou! Carregando o vídeo…" : "O transmissor voltou! Carregando o vídeo…",
        })
      }
      if (!state.lk || state.lk.state === "disconnected") connectMedia(null)
    })

    socket.on("room:ended", (payload) => {
      const reason = payload && payload.reason
      if (reason === "server-restart") {
        state.restartPending = true
        state.restartDeadline = Date.now() + 90000
        // O vídeo vem do servidor de mídia (outro processo): continua tocando.
        if (state.current === "live") toast("O servidor do site está reiniciando. O vídeo continua.", { type: "warning" })
        else setState("reconnecting", { text: "O servidor está reiniciando. Reconectando automaticamente…" })
        return
      }
      broadcastEnded(reason)
    })

    socket.on("room:update", (payload) => {
      if (payload && typeof payload.title === "string") setTitle(payload.title)
    })

    socket.on("kicked", () => terminal("kicked"))

    socket.on("host:status", (payload) => applyHostStatus(payload))

    socket.on("chat:message", (msg) => chat.add(msg))

    socket.on("reaction", (payload) => {
      if (payload && typeof payload.emoji === "string") {
        floatReaction(dom.reactionLayer, payload.emoji, payload.name)
      }
    })
  }

  async function join() {
    const socket = state.socket
    if (!socket || state.terminal) return
    if (!state.everJoined) setState("connecting")

    const payload = { channel, name: state.name }
    if (state.mediaKey) payload.mediaKey = state.mediaKey
    if (state.pass) payload.pass = state.pass
    const res = await emitAck(socket, "viewer:join", payload, 10000)
    if (state.terminal || socket !== state.socket) return

    if (!res.ok) {
      if (!socket.connected) return // tenta de novo no próximo "connect"
      if (res.timeout) {
        setTimeout(() => {
          if (socket.connected && !state.joined && !state.terminal) join()
        }, 2000)
        return
      }
      if (res.code === "rate-limited") {
        setTimeout(() => {
          if (socket.connected && !state.joined && !state.terminal) join()
        }, 3000)
        return
      }
      if (res.code === "banned") {
        terminal("kicked", res.error)
        return
      }
      const full = res.code === "full" || (typeof res.error === "string" && /cheia/i.test(res.error))
      if (!full && state.restartPending && Date.now() < state.restartDeadline) {
        // Servidor acabou de reiniciar: tenta de novo em instantes.
        setState("reconnecting", { text: "Aguardando o transmissor voltar após a reinicialização do servidor…" })
        setTimeout(() => {
          if (socket.connected && !state.joined && !state.terminal) join()
        }, 3000)
        return
      }
      if (full) terminal("full", res.error)
      else terminal("notfound", res.error)
      return
    }

    if (res.pending) applyPending(res)
    else applyAdmission(res)
  }

  /** Pedido enviado: nada da transmissão chega até o transmissor aceitar. */
  function applyPending(res) {
    state.everJoined = true
    state.restartPending = false
    if (typeof res.owner === "string") state.owner = res.owner
    if (typeof res.mediaKey === "string") state.mediaKey = res.mediaKey
    state.hostOnline = Boolean(res.live)
    // Sem transmissão no ar e com vídeo chegando: o app reiniciou e o transmissor ainda
    // não voltou. Quando voltar, o passe readmite sem novo pedido.
    if (!res.live && state.videoTrack) return
    disconnectMedia()
    leaveAudience()
    stopGrace()
    if (res.live) setState("asking")
    else if (state.current !== "ended") goWaiting()
  }

  /** Entrada liberada: chat, reações e vídeo. */
  function applyAdmission(res) {
    state.joined = true
    state.everJoined = true
    state.restartPending = false
    if (typeof res.owner === "string") state.owner = res.owner
    setTitle(res.title)
    setViewerCount(res.viewerCount)
    chat.setHistory(res.history)
    chat.setEnabled(true)
    setReactionsEnabled(true)

    state.startedAt = toMs(res.startedAt)
    updateUptime()

    state.hostOnline = Boolean(res.hostOnline)
    applyHostStatus(res.status)

    if (!res.livekit || typeof res.livekit.token !== "string") {
      terminal("unavailable", "O servidor de vídeo (LiveKit) não está configurado. Avise quem transmite.")
      return
    }
    if (typeof res.mediaKey === "string") state.mediaKey = res.mediaKey
    if (typeof res.pass === "string") state.pass = res.pass
    // Outra transmissão (outra sala de mídia): sai da antiga.
    if (state.lk && state.lk.state === "connected" && res.mediaRoom && state.lk.name !== res.mediaRoom) {
      disconnectMedia()
    }
    // Já conectado ao vídeo (queda só do Socket.IO ou reinício do app): não mexe.
    if (!state.lk || state.lk.state === "disconnected") {
      state.lkAttempts = 0
      connectMedia(res.livekit)
    }

    if (state.current === "live") {
      setState("live") // restaura o selo depois de uma queda do servidor
      return
    }
    if (state.videoTrack) {
      onVideoArrived()
      return
    }
    const grace = Number(res.graceSeconds)
    if (state.hostOnline) {
      setState("negotiating")
    } else if (Number.isFinite(grace) && grace > 0) {
      startGrace(grace) // entrou enquanto o transmissor estava caído
      setState("grace")
    } else if (state.current !== "ended") {
      goWaiting()
    }
  }

  function terminal(kind, text) {
    if (state.terminal) return
    state.terminal = true
    state.joined = false
    clearTimeout(state.endedTimer)
    clearTimeout(state.sourceCheck)
    stopGrace()
    disconnectMedia()
    stopStats()
    chat.setEnabled(false)
    setReactionsEnabled(false)
    dom.unmuteBtn.hidden = true
    if (document.pictureInPictureElement) document.exitPictureInPicture().catch(() => {})
    // A contagem de espectadores para de ser atualizada aqui: esconde em vez de mostrar um número velho.
    dom.viewerBadge.parentElement.hidden = true
    dom.viewerCountText.parentElement.hidden = true
    chat.setHistory([])
    if (state.socket) {
      state.socket.removeAllListeners()
      state.socket.disconnect()
    }
    setState(kind, text ? { text } : {})
  }

  /* ------------------------------------------------------------------ */
  /* Chat e reações                                                      */
  /* ------------------------------------------------------------------ */

  const chat = createChat({
    log: $("#chatLog"),
    form: $("#chatForm"),
    input: $("#chatInput"),
    counter: $("#chatCounter"),
    empty: $("#chatEmpty"),
    send: (text) => emitAck(state.socket, "chat:send", { text }),
    onMessage: () => {
      if (dom.chatPanel.classList.contains("is-collapsed")) {
        state.unread = Math.min(99, state.unread + 1)
        dom.unread.textContent = String(state.unread)
      }
    },
  })

  buildReactionBar(dom.reactionBar, (emoji) => {
    if (!state.joined || !state.socket) return
    const now = Date.now()
    state.reactionTimes = state.reactionTimes.filter((t) => now - t < 5000)
    if (state.reactionTimes.length >= 10) {
      toast("Calma! Muitas reações em pouco tempo.", { type: "warning", duration: 2000 })
      return
    }
    state.reactionTimes.push(now)
    state.socket.emit("reaction:send", { emoji })
  })

  function setReactionsEnabled(enabled) {
    for (const btn of dom.reactionBar.querySelectorAll("button")) btn.disabled = !enabled
  }

  function setChatCollapsed(collapsed) {
    dom.chatPanel.classList.toggle("is-collapsed", collapsed)
    dom.chatToggle.setAttribute("aria-expanded", String(!collapsed))
    const label = collapsed ? "Expandir chat (c)" : "Recolher chat (c)"
    dom.chatToggle.setAttribute("aria-label", label)
    dom.chatToggle.title = label
    if (!collapsed) {
      state.unread = 0
      dom.unread.textContent = ""
    }
    store.set("dt-chat-collapsed", collapsed)
  }

  dom.chatToggle.addEventListener("click", () => {
    setChatCollapsed(!dom.chatPanel.classList.contains("is-collapsed"))
  })

  /* ------------------------------------------------------------------ */
  /* Controles do player                                                 */
  /* ------------------------------------------------------------------ */

  const video = dom.video

  function clampVolume(v) {
    const n = Number(v)
    return Number.isFinite(n) ? Math.min(1, Math.max(0, n)) : 1
  }

  function updateVolumeUi() {
    const muted = video.muted || video.volume === 0
    const value = muted ? 0 : video.volume
    dom.volume.value = String(value)
    dom.volume.style.setProperty("--fill", `${Math.round(value * 100)}%`)
    setIcon(dom.muteBtn.querySelector(".i"), muted ? "volume-x" : video.volume < 0.5 ? "volume-low" : "volume")
    const label = muted ? "Ativar som (m)" : "Silenciar (m)"
    dom.muteBtn.setAttribute("aria-label", label)
    dom.muteBtn.title = label
    if (!muted) {
      dom.unmuteBtn.hidden = true
      state.forcedMute = false
    }
  }

  function persistVolume() {
    if (video.volume > 0) store.set("dt-volume", video.volume)
    store.set("dt-muted", state.userMuted)
  }

  function unlockAudio() {
    state.userMuted = false
    state.forcedMute = false
    video.muted = false
    if (video.volume === 0) video.volume = 0.5
    dom.unmuteBtn.hidden = true
    if (state.lk && typeof state.lk.startAudio === "function") state.lk.startAudio().catch(() => {})
    if (video.srcObject) tryPlay()
  }

  function toggleMute() {
    if (video.muted || video.volume === 0) {
      unlockAudio()
    } else {
      state.userMuted = true
      video.muted = true
    }
    persistVolume()
  }

  function updatePlayUi() {
    // Sem mídia, "tocando" não significa nada: mostra como pausado.
    const paused = video.paused || !video.srcObject
    setIcon(dom.playBtn.querySelector(".i"), paused ? "play" : "pause")
    dom.playBtn.setAttribute("aria-label", paused ? "Reproduzir" : "Pausar")
    dom.playBtn.title = paused ? "Reproduzir" : "Pausar"
  }

  function isFullscreen() {
    return Boolean(document.fullscreenElement || document.webkitFullscreenElement)
  }

  function toggleFullscreen() {
    try {
      if (isFullscreen()) {
        const exit = document.exitFullscreen || document.webkitExitFullscreen
        if (exit) {
          const result = exit.call(document)
          if (result && result.catch) result.catch(() => {})
        }
        return
      }
      const request = dom.player.requestFullscreen || dom.player.webkitRequestFullscreen
      if (request) {
        const result = request.call(dom.player)
        if (result && result.catch) result.catch(() => {})
      } else if (video.webkitEnterFullscreen) {
        video.webkitEnterFullscreen() // iPhone
      }
    } catch {
      toast("Não foi possível entrar em tela cheia.", { type: "error" })
    }
  }

  function updateFullscreenUi() {
    const fs = isFullscreen()
    setIcon(dom.fullscreenBtn.querySelector(".i"), fs ? "minimize" : "maximize")
    const label = fs ? "Sair da tela cheia (f)" : "Tela cheia (f)"
    dom.fullscreenBtn.setAttribute("aria-label", label)
    dom.fullscreenBtn.title = label
  }

  function setTheater(on) {
    dom.playerView.classList.toggle("watch--theater", on)
    dom.theaterBtn.setAttribute("aria-pressed", String(on))
    store.set("dt-theater", on)
  }

  async function togglePip() {
    try {
      if (document.pictureInPictureElement) await document.exitPictureInPicture()
      else await video.requestPictureInPicture()
    } catch {
      toast("Picture-in-Picture indisponível agora.", { type: "warning" })
    }
  }

  // Esconde os controles após 3 s parado.
  let idleTimer = null
  let pointerInControls = false

  function goIdle() {
    if (video.paused || state.current !== "live" || pointerInControls) return
    // Mantém os controles só para quem navega pelo teclado; após um clique o foco
    // fica no botão, mas sem :focus-visible.
    const active = document.activeElement
    if (active && dom.controls.contains(active)) {
      let keyboardFocus = true
      try {
        keyboardFocus = active.matches(":focus-visible")
      } catch {
        keyboardFocus = true
      }
      if (keyboardFocus) return
    }
    dom.player.classList.add("is-idle")
  }

  function wake() {
    dom.player.classList.remove("is-idle")
    clearTimeout(idleTimer)
    idleTimer = setTimeout(goIdle, 3000)
  }

  dom.player.addEventListener("pointermove", wake)
  dom.player.addEventListener("pointerdown", wake)
  dom.player.addEventListener("focusin", wake)
  dom.player.addEventListener("pointerleave", () => {
    clearTimeout(idleTimer)
    idleTimer = setTimeout(goIdle, 600)
  })
  dom.controls.addEventListener("pointerenter", () => {
    pointerInControls = true
  })
  dom.controls.addEventListener("pointerleave", () => {
    pointerInControls = false
    wake()
  })

  video.addEventListener("dblclick", toggleFullscreen)
  video.addEventListener("play", updatePlayUi)
  video.addEventListener("pause", () => {
    updatePlayUi()
    wake()
  })
  video.addEventListener("volumechange", updateVolumeUi)
  video.addEventListener("playing", () => {
    if (state.terminal) return
    updatePlayUi()
    if (state.videoTrack && state.current !== "live" && !state.hostStatus.sourceLost) setState("live")
    wake()
  })

  dom.playBtn.addEventListener("click", () => {
    if (video.paused) tryPlay()
    else video.pause()
  })
  dom.muteBtn.addEventListener("click", toggleMute)
  dom.volume.addEventListener("input", () => {
    const v = clampVolume(dom.volume.value)
    video.volume = v
    state.userMuted = v === 0
    if (v > 0) state.forcedMute = false
    video.muted = v === 0
    if (v > 0 && state.lk && typeof state.lk.startAudio === "function") state.lk.startAudio().catch(() => {})
    persistVolume()
  })
  dom.unmuteBtn.addEventListener("click", () => {
    unlockAudio()
    persistVolume()
  })
  dom.fullscreenBtn.addEventListener("click", toggleFullscreen)
  document.addEventListener("fullscreenchange", updateFullscreenUi)
  document.addEventListener("webkitfullscreenchange", updateFullscreenUi)
  dom.theaterBtn.addEventListener("click", () => setTheater(!dom.playerView.classList.contains("watch--theater")))
  dom.statsBtn.addEventListener("click", () => toggleStats())
  dom.stateRetryBtn.addEventListener("click", () => window.location.reload())

  if (document.pictureInPictureEnabled && !video.disablePictureInPicture) {
    dom.pipBtn.hidden = false
    dom.pipBtn.addEventListener("click", togglePip)
    video.addEventListener("enterpictureinpicture", () => dom.pipBtn.setAttribute("aria-pressed", "true"))
    video.addEventListener("leavepictureinpicture", () => dom.pipBtn.setAttribute("aria-pressed", "false"))
  }

  document.addEventListener("keydown", (event) => {
    if (dom.playerView.hidden || event.ctrlKey || event.metaKey || event.altKey) return
    if (isTypingTarget(event.target)) return
    const key = event.key.toLowerCase()
    if (key === "f") toggleFullscreen()
    else if (key === "m") toggleMute()
    else if (key === "t") setTheater(!dom.playerView.classList.contains("watch--theater"))
    else if (key === "c") setChatCollapsed(!dom.chatPanel.classList.contains("is-collapsed"))
    else return
    event.preventDefault()
    wake()
  })

  /* ------------------------------------------------------------------ */
  /* Estatísticas                                                        */
  /* ------------------------------------------------------------------ */

  function toggleStats(force) {
    const show = typeof force === "boolean" ? force : dom.statsOverlay.hidden
    dom.statsOverlay.hidden = !show
    dom.statsBtn.setAttribute("aria-pressed", String(show))
    if (show) {
      updateStats()
      clearInterval(state.statsTimer)
      state.statsTimer = setInterval(updateStats, 1000)
    } else {
      stopStats()
    }
  }

  function stopStats() {
    clearInterval(state.statsTimer)
    state.statsTimer = null
  }

  const MEDIA_STATE_LABELS = {
    disconnected: "sem conexão",
    connecting: "conectando",
    connected: "conectado",
    reconnecting: "reconectando",
    signalReconnecting: "reconectando",
  }
  const CONN_QUALITY_LABELS = { excellent: "ótima", good: "boa", poor: "fraca", lost: "sem sinal" }
  // VideoQuality do LiveKit: 0 = baixa, 1 = média, 2 = alta.
  const LAYER_LABELS = ["baixa", "média", "alta"]

  function connLabel() {
    const room = state.lk
    const base = MEDIA_STATE_LABELS[mediaState()] || mediaState()
    const quality = room && room.localParticipant ? CONN_QUALITY_LABELS[room.localParticipant.connectionQuality] : null
    return quality && mediaState() === "connected" ? `${base} (${quality})` : base
  }

  /** Camada do simulcast que está chegando, pela altura do quadro. */
  function layerLabel(frameHeight) {
    const info = state.videoPub && state.videoPub.trackInfo
    const layers = info && Array.isArray(info.layers) ? info.layers.filter((l) => l && l.height) : []
    if (!frameHeight || layers.length === 0) return "-"
    const sorted = layers.slice().sort((a, b) => a.height - b.height)
    let best = sorted[0]
    for (const layer of sorted) {
      if (Math.abs(layer.height - frameHeight) < Math.abs(best.height - frameHeight)) best = layer
    }
    const index = sorted.indexOf(best)
    const name = LAYER_LABELS[best.quality] || `${index + 1}`
    return `${name} (${index + 1} de ${sorted.length})`
  }

  async function updateStats() {
    const track = state.videoTrack
    dom.stConn.textContent = connLabel()
    if (!track || typeof track.getReceiverStats !== "function") {
      for (const node of [dom.stRes, dom.stFps, dom.stBitrate, dom.stLoss, dom.stJitter, dom.stLayer, dom.stCodec]) {
        node.textContent = "-"
      }
      return
    }
    let st
    try {
      st = await track.getReceiverStats()
    } catch {
      return
    }
    if (state.videoTrack !== track || !st) return

    dom.stRes.textContent = st.frameWidth ? `${st.frameWidth}×${st.frameHeight}` : "-"
    const now = performance.now()
    const bytes = st.bytesReceived || 0
    const frames = st.framesDecoded || 0
    const prev = state.statsPrev
    if (prev && prev.track === track && now > prev.ts && bytes >= prev.bytes) {
      const secs = (now - prev.ts) / 1000
      dom.stBitrate.textContent = formatBitrate(((bytes - prev.bytes) * 8) / secs)
      dom.stFps.textContent = frames >= prev.frames ? String(Math.round((frames - prev.frames) / secs)) : "-"
    }
    state.statsPrev = { track, ts: now, bytes, frames }

    const lost = Math.max(0, st.packetsLost || 0)
    const received = st.packetsReceived || 0
    dom.stLoss.textContent =
      lost + received > 0
        ? `${((lost / (lost + received)) * 100).toLocaleString("pt-BR", { maximumFractionDigits: 2 })}%`
        : "-"
    dom.stJitter.textContent = typeof st.jitter === "number" ? `${Math.round(st.jitter * 1000)} ms` : "-"
    dom.stLayer.textContent = layerLabel(st.frameHeight)
    dom.stCodec.textContent = st.mimeType ? st.mimeType.split("/").pop() : "-"
  }

  /* ------------------------------------------------------------------ */
  /* Início                                                              */
  /* ------------------------------------------------------------------ */

  function initPlayerPrefs() {
    video.volume = clampVolume(store.get("dt-volume", 1))
    state.userMuted = store.get("dt-muted", false) === true
    video.muted = state.userMuted
    updateVolumeUi()
    updatePlayUi()
    updateFullscreenUi()
    setTheater(store.get("dt-theater", false) === true)
    setChatCollapsed(store.get("dt-chat-collapsed", false) === true)
  }

  function startWatching(event) {
    event.preventDefault()
    const typed = sanitizeName(dom.nameInput.value)
    state.name = state.account || typed || "Espectador"
    if (typed && !state.account) store.set("dt-name", typed)

    dom.gateView.hidden = true
    dom.playerView.hidden = false
    setState("connecting")
    if (!LK) {
      terminal("unavailable", "Não foi possível carregar o módulo de vídeo. Recarregue a página.")
      return
    }

    // Este clique é o gesto do usuário que libera o autoplay com som.
    try {
      const primed = video.play()
      if (primed && primed.catch) primed.catch(() => {})
    } catch {
      /* ignorado */
    }

    connect()
    dom.player.focus({ preventScroll: true })
  }

  function init() {
    initPlayerPrefs()
    setViewerCount(0)
    setInterval(updateUptime, 1000)
    // Rede de segurança: sai de "Conectando ao vídeo…" assim que os quadros chegarem.
    setInterval(() => {
      if (state.videoTrack && (state.current === "negotiating" || state.current === "reconnecting")) maybeGoLive()
    }, 700)
    setReactionsEnabled(false)

    if (!channel) {
      dom.gateInvalid.hidden = false
      dom.gateForm.hidden = true
      setPill("error", "Link inválido")
      document.title = "Link inválido · DoomTransmit"
      return
    }

    dom.gateCode.textContent = "Carregando o canal…"
    const savedName = store.get("dt-name", "")
    if (typeof savedName === "string") dom.nameInput.value = sanitizeName(savedName)
    dom.nameInput.focus()
    dom.gateForm.addEventListener("submit", startWatching)
    dom.gateRetryBtn.addEventListener("click", () => window.location.reload())
    loadRoomInfo()
    loadOwnerPhoto()
    loadAccount()
  }

  /** Logado: usa o nome da conta e não pede um nome de convidado. */
  async function loadAccount() {
    try {
      const session = await api("/api/session", { timeout: 6000 })
      if (!session.authenticated || state.socket) return
      state.account = session.username
      $("#accountName strong").textContent = session.username
      $("#accountName").hidden = false
      $("#nameField").hidden = true
      $("#watchBtn").focus()
    } catch {
      /* sem sessão: segue como convidado */
    }
  }

  function loadOwnerPhoto() {
    const photo = $("#ownerPhoto")
    photo.onload = () => {
      photo.hidden = false
      $(".gate__play").hidden = true
    }
    photo.src = `/api/channels/${encodeURIComponent(channel)}/avatar`
  }

  /** Mostra dono/título do canal no portão (ou avisa logo se ele não existe). */
  async function loadRoomInfo() {
    try {
      const info = await api(`/api/channels/${encodeURIComponent(channel)}/public`, { timeout: 8000 })
      if (state.socket) return // já clicou em Assistir; o ack cuida do título
      if (info && typeof info.owner === "string") state.owner = info.owner
      const owner = state.owner || channel
      const status = info && info.live ? "ao vivo" : "offline"
      const how = info && info.open ? "entrada livre por este link" : "o transmissor precisa aceitar você"
      dom.gateCode.textContent = `Canal de ${owner} · ${status} (${how})`
      document.title = `Canal de ${owner} · DoomTransmit`
      dom.gateCode.title = dom.gateCode.textContent
    } catch (err) {
      if (state.socket || !err || err.status !== 404) return
      dom.gateNotFound.hidden = false
      dom.gateForm.hidden = true
      setPill("error", "Indisponível")
      document.title = "Canal não encontrado · DoomTransmit"
    }
  }

  init()
})()
