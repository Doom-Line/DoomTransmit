"use strict"

/*
 * Estúdio do transmissor.
 * - A mídia vai para o servidor LiveKit (SFU): o navegador codifica e envia UMA
 *   cópia (com simulcast: 2–3 resoluções) e o servidor repassa para cada espectador
 *   a camada que a conexão dele aguenta. Upload e CPU não crescem com o público.
 * - O Socket.IO continua cuidando do canal: presença, chat, reações, título, remoção.
 * - Trocar de fonte ou ligar o microfone usa replaceTrack (sem derrubar ninguém);
 *   trocar a qualidade republica a trilha de vídeo (pisca por ~1 s para quem assiste).
 */
;(() => {
  const {
    $,
    el,
    icon,
    setIcon,
    toast,
    api,
    emitAck,
    copyText,
    store,
    formatDuration,
    formatBitrate,
    toMs,
    sanitizeName,
    initials,
    hueFor,
    confirmDialog,
    floatReaction,
    createChat,
    mediaServerUrl,
    channelUrl,
  } = DT

  const LK = window.LivekitClient || null

  /* ------------------------------------------------------------------ */
  /* Configuração                                                        */
  /* ------------------------------------------------------------------ */

  // Presets pensados para serem leves. Os números valem para o envio TOTAL do
  // transmissor (uma cópia só, o servidor repassa): não multiplicam por espectador.
  // "layers" são as camadas menores do simulcast (a maior é a própria captura);
  // espectadores com internet fraca ou janela pequena recebem uma delas.
  const QUALITY_PRESETS = [
    {
      id: "light",
      label: "Leve (720p, 30 fps) — recomendado",
      hint: "Fluido e leve: envia até ~2 Mbps no total, não importa quantos assistem.",
      frameRate: 30,
      height: 720,
      contentHint: "motion",
      maxBitrate: 1_700_000,
      degradationPreference: "balanced",
      layers: [{ height: 360, fps: 30, bitrate: 400_000 }],
    },
    {
      id: "gaming",
      label: "Jogos (720p, 60 fps)",
      hint: "Movimento mais fluido: envia até ~3,5 Mbps no total.",
      frameRate: 60,
      height: 720,
      contentHint: "motion",
      maxBitrate: 3_000_000,
      degradationPreference: "maintain-framerate",
      layers: [{ height: 360, fps: 30, bitrate: 500_000 }],
    },
    {
      id: "hd",
      label: "Alta (1080p, 30 fps)",
      hint: "Mais definição: envia até ~4,3 Mbps no total. Precisa de um bom upload e de um PC razoável.",
      frameRate: 30,
      height: 1080,
      contentHint: "motion",
      maxBitrate: 3_500_000,
      degradationPreference: "balanced",
      // Uma só camada extra (2 codificações, como nos outros presets): 3 camadas VP8 em
      // software (1080+720+360) pesam demais em PCs modestos.
      layers: [{ height: 540, fps: 30, bitrate: 800_000 }],
    },
    {
      id: "text",
      label: "Texto/código (1080p, 10 fps)",
      hint: "Nitidez para ler textos com pouco upload: até ~1,8 Mbps no total.",
      frameRate: 10,
      height: 1080,
      contentHint: "detail",
      maxBitrate: 1_200_000,
      degradationPreference: "maintain-resolution",
      layers: [{ height: 720, fps: 10, bitrate: 500_000 }],
    },
    {
      id: "saver",
      label: "Economia (480p, 24 fps)",
      hint: "Para internet fraca: envia até ~0,9 Mbps no total.",
      frameRate: 24,
      height: 480,
      contentHint: "motion",
      maxBitrate: 600_000,
      degradationPreference: "balanced",
      layers: [{ height: 240, fps: 24, bitrate: 200_000 }],
    },
  ]
  // VP8: codec padrão do LiveKit, com o simulcast mais testado em todos os navegadores.
  const VIDEO_CODEC = "vp8"
  // Áudio do jogo/vídeo: Opus estéreo para música, sem DTX (não corta trechos baixos).
  // RED (redundância) fica desligado: o LiveKit também o desliga em estéreo.
  const AUDIO_PUBLISH_OPTIONS = {
    name: "audio",
    audioPreset: { maxBitrate: 96_000 },
    dtx: false,
    red: false,
    forceStereo: true,
  }
  const MEDIA_RETRY_MAX_MS = 15_000
  // Aviso de processador sobrecarregado: no máximo um por minuto.
  const CPU_WARN_INTERVAL_MS = 60_000
  const QUALITY_KEY = "dt-quality-v2"
  const OPEN_KEY = "dt-open-mode"
  const PRESET_BY_ID = Object.fromEntries(QUALITY_PRESETS.map((p) => [p.id, p]))

  const SOURCES = [
    {
      id: "monitor",
      icon: "monitor",
      title: "Tela inteira",
      desc: "Tudo o que aparece no monitor, com o áudio do sistema.",
    },
    {
      id: "window",
      icon: "window",
      title: "Janela",
      desc: "Um aplicativo ou jogo específico, com o áudio da própria janela.",
    },
    {
      id: "browser",
      icon: "globe",
      title: "Aba do navegador",
      desc: "Uma aba específica, com o áudio da aba. Ótimo para vídeos.",
    },
  ]
  const SOURCE_BY_ID = Object.fromEntries(SOURCES.map((s) => [s.id, s]))

  const VIEWER_STATE_LABELS = {
    new: "Entrando…",
    connecting: "Conectando ao vídeo…",
    connected: "Assistindo",
  }

  const LIMIT_LABELS = {
    bandwidth: "Upload insuficiente",
    cpu: "Processador sobrecarregado",
    other: "Outro motivo",
  }

  /* ------------------------------------------------------------------ */
  /* Estado e elementos                                                  */
  /* ------------------------------------------------------------------ */

  // O canal é fixo por conta e vem da sessão (GET /api/session) no init().
  let channel = null
  let shareUrl = ""
  const DASHBOARD_TITLE_KEY = "dt-broadcast-title"
  const TITLE_MAX = 80
  const canCapture = Boolean(navigator.mediaDevices && navigator.mediaDevices.getDisplayMedia)

  const state = {
    username: "",
    socket: null,
    joined: false,
    hasJoinedOnce: false,
    stopped: false,
    /** Há um título salvo (mesmo vazio) ainda não enviado ao servidor. */
    sendTitle: typeof store.get("dt-broadcast-title", null) === "string",
    live: false,
    capturing: false,
    paused: false,
    sourceLost: false,
    sourceId: null,
    quality: PRESET_BY_ID[store.get(QUALITY_KEY)] ? store.get(QUALITY_KEY) : "light",
    displayStream: null,
    videoTrack: null,
    outAudioTrack: null,
    micStream: null,
    micOn: false,
    micBusy: false,
    audioCtx: null,
    mixDest: null,
    mixNodes: [],
    meterRaf: 0,
    /** Sala do LiveKit (LivekitClient.Room) enquanto conectada/conectando. */
    lk: null,
    lkAttempts: 0,
    lkRetryTimer: null,
    syncRetryTimer: null,
    /** Fila que serializa publicar/trocar/despublicar trilhas. */
    mediaQueue: Promise.resolve(),
    /** Preset com que a trilha de vídeo publicada foi codificada. */
    publishedPreset: null,
    /** Dimensões (largura/altura) da captura quando o vídeo foi publicado. */
    publishedDims: null,
    /** Invólucro LocalVideoTrack reaproveitado: { room, ms, lt }. */
    lkVideo: null,
    cpuWarnedAt: 0,
    statsPrev: null,
    /** Modo aberto: entra quem tiver o link com chave. Desligado, cada entrada é aceita à mão. */
    open: store.get(OPEN_KEY, false) === true,
    openKey: null,
    /** viewerId (socket) -> linha do pedido de entrada */
    requests: new Map(),
    /** viewerId (socket) -> { id, name, mediaId, row, avatarEl, stateEl } */
    viewers: new Map(),
    title: (() => {
      const saved = store.get(DASHBOARD_TITLE_KEY, "")
      return typeof saved === "string" ? saved.trim().slice(0, TITLE_MAX) : ""
    })(),
    startedAt: null,
    viewerCount: 0,
    timers: [],
    hostToken: null,
  }

  /* Token de transmissor: permite retomar ESTA sala depois de um reinício do
   * servidor (sessões ficam só em memória). Guardado por sala, com validade. */
  const TOKEN_KEY = "dt-host-tokens"
  const TOKEN_MAX_AGE_MS = 12 * 60 * 60 * 1000

  function loadHostToken() {
    const all = store.get(TOKEN_KEY, {})
    if (!channel) return null
    const entry = all && typeof all === "object" ? all[channel] : null
    if (!entry || typeof entry.token !== "string" || Date.now() - Number(entry.at) > TOKEN_MAX_AGE_MS) return null
    return entry.token
  }

  function saveHostToken(token) {
    if (!channel) return
    const raw = store.get(TOKEN_KEY, {})
    const all = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {}
    const now = Date.now()
    for (const [id, entry] of Object.entries(all)) {
      if (!entry || now - Number(entry.at) > TOKEN_MAX_AGE_MS) delete all[id]
    }
    if (token) all[channel] = { token, at: now }
    else delete all[channel]
    store.set(TOKEN_KEY, all)
  }

  const dom = {
    titleForm: $("#titleForm"),
    titleInput: $("#titleInput"),
    titleSaveBtn: $("#titleSaveBtn"),
    roomTitleLabel: $("#roomTitleLabel"),
    connPill: $("#connPill"),
    connDot: $("#connDot"),
    connText: $("#connText"),
    pickerView: $("#pickerView"),
    studioView: $("#studioView"),
    stoppedView: $("#stoppedView"),
    unsupportedNotice: $("#unsupportedNotice"),
    qualitySelect: $("#qualitySelect"),
    qualityHint: $("#qualityHint"),
    sourceOptions: $("#sourceOptions"),
    preview: $("#preview"),
    liveBadge: $("#liveBadge"),
    liveBadgeText: $("#liveBadgeText"),
    uptime: $("#uptime"),
    viewerBadge: $("#viewerBadge"),
    reactionLayer: $("#reactionLayer"),
    pausedOverlay: $("#pausedOverlay"),
    resumeBtn: $("#resumeBtn"),
    sourceLostOverlay: $("#sourceLostOverlay"),
    lostPickBtn: $("#lostPickBtn"),
    lostEndBtn: $("#lostEndBtn"),
    switchBtn: $("#switchBtn"),
    liveQuality: $("#liveQuality"),
    micBtn: $("#micBtn"),
    micLabel: $("#micLabel"),
    micMeter: $("#micMeter"),
    pauseBtn: $("#pauseBtn"),
    pauseLabel: $("#pauseLabel"),
    endBtn: $("#endBtn"),
    infoSource: $("#infoSource"),
    infoAudio: $("#infoAudio"),
    shareLink: $("#shareLink"),
    copyLinkBtn: $("#copyLinkBtn"),
    copyLinkLabel: $("#copyLinkLabel"),
    shareBtn: $("#shareBtn"),
    viewerCount: $("#viewerCount"),
    viewerList: $("#viewerList"),
    viewersEmpty: $("#viewersEmpty"),
    openToggle: $("#openToggle"),
    linkHint: $("#linkHint"),
    requestsPanel: $("#requestsPanel"),
    requestList: $("#requestList"),
    requestCount: $("#requestCount"),
    statBitrate: $("#statBitrate"),
    statResolution: $("#statResolution"),
    statFps: $("#statFps"),
    statPeers: $("#statPeers"),
    statLayers: $("#statLayers"),
    statLimitWrap: $("#statLimitWrap"),
    statLimit: $("#statLimit"),
    switchDialog: $("#switchDialog"),
    switchOptions: $("#switchOptions"),
    switchCancelBtn: $("#switchCancelBtn"),
    stoppedIcon: $("#stoppedIcon"),
    stoppedTitle: $("#stoppedTitle"),
    stoppedText: $("#stoppedText"),
    stoppedRetryBtn: $("#stoppedRetryBtn"),
    stoppedRetryLabel: $("#stoppedRetryLabel"),
  }

  const chat = createChat({
    log: $("#chatLog"),
    form: $("#chatForm"),
    input: $("#chatInput"),
    counter: $("#chatCounter"),
    empty: $("#chatEmpty"),
    send: (text) => emitAck(state.socket, "chat:send", { text }),
  })

  /* ------------------------------------------------------------------ */
  /* Utilidades de interface                                             */
  /* ------------------------------------------------------------------ */

  function currentPreset() {
    return PRESET_BY_ID[state.quality] || QUALITY_PRESETS[0]
  }

  function setConn(kind, text) {
    dom.connPill.className = `pill${kind === "live" ? " pill--live" : kind === "warn" ? " pill--warn" : kind === "error" ? " pill--error" : ""}`
    dom.connDot.className = `dot${kind === "live" ? " dot--live" : kind === "warn" ? " dot--warn" : kind === "error" ? " dot--error" : ""}`
    dom.connText.textContent = text
  }

  function mediaState() {
    return state.lk ? state.lk.state : "disconnected"
  }

  function mediaReady() {
    return mediaState() === "connected"
  }

  /** Selo de conexão: considera o servidor (Socket.IO) e o servidor de vídeo (LiveKit). */
  function updateConnPill() {
    if (state.stopped || !state.joined) return
    const media = mediaState()
    if (media === "connected") setConn("live", "Conectado")
    else if (media === "reconnecting" || media === "signalReconnecting") setConn("warn", "Vídeo reconectando")
    else setConn("warn", "Conectando vídeo")
  }

  /** Avisa os espectadores se a transmissão está pausada ou sem fonte. */
  function currentStatus() {
    return { paused: state.paused, sourceLost: state.sourceLost }
  }

  function emitStatus() {
    if (state.socket && state.socket.connected && state.joined) {
      state.socket.emit("host:status", currentStatus())
    }
  }

  function showView(name) {
    dom.pickerView.hidden = name !== "picker"
    dom.studioView.hidden = name !== "studio"
    dom.stoppedView.hidden = name !== "stopped"
  }

  function displayTitle() {
    return state.title || "Transmissão sem título"
  }

  function updateDocumentTitle() {
    if (state.stopped) {
      document.title = "Transmissão encerrada · DoomTransmit"
    } else if (state.live) {
      const prefix = state.sourceLost || state.paused ? "Pausado" : "● Ao vivo"
      document.title = `${prefix} · ${displayTitle()} · DoomTransmit`
    } else {
      document.title = "Estúdio · DoomTransmit"
    }
  }

  function fillQualitySelect(select) {
    select.replaceChildren(
      ...QUALITY_PRESETS.map((preset) => el("option", { text: preset.label, attrs: { value: preset.id } })),
    )
    select.value = state.quality
  }

  function renderSourceOptions(container, onPick) {
    const last = store.get("dt-source")
    container.replaceChildren(
      ...SOURCES.map((source) => {
        const btn = el(
          "button",
          {
            className: "source-option",
            attrs: { type: "button", "data-source": source.id, disabled: !canCapture },
          },
          [
            el("span", { className: "source-option__icon" }, [icon(source.icon)]),
            el("span", { className: "source-option__text" }, [
              el("span", { className: "source-option__title", text: source.title }),
              el("span", { className: "source-option__desc", text: source.desc }),
            ]),
            last === source.id ? el("span", { className: "tag tag--accent source-option__last", text: "Última usada" }) : null,
          ],
        )
        btn.addEventListener("click", () => onPick(source.id))
        return btn
      }),
    )
  }

  function setSourceButtonsDisabled(disabled) {
    for (const btn of document.querySelectorAll(".source-option")) btn.disabled = disabled || !canCapture
  }

  function updateLiveBadge() {
    const connected = state.joined && mediaReady()
    const off = state.paused || state.sourceLost || !connected
    dom.liveBadge.classList.toggle("live-badge--off", off)
    dom.liveBadgeText.textContent = state.sourceLost
      ? "SEM FONTE"
      : state.paused
        ? "PAUSADO"
        : connected
          ? "AO VIVO"
          : "CONECTANDO"
    updateDocumentTitle()
  }

  function updateSourceInfo() {
    if (state.sourceLost || !state.videoTrack) {
      dom.infoSource.textContent = "Fonte: nenhuma"
    } else {
      const source = SOURCE_BY_ID[state.sourceId]
      // Só mostra rótulos legíveis (ex.: título da janela), não IDs internos do navegador.
      const raw = String(state.videoTrack.label || "")
      const readable = raw && !/^(screen|window|web-contents-media-stream):/i.test(raw) && !/^[\w+/=:-]{24,}$/.test(raw)
      const label = readable ? ` (${raw})` : ""
      const text = `Fonte: ${source ? source.title : "Tela"}${label}`
      dom.infoSource.textContent = text
      dom.infoSource.title = text
    }
    const hasDisplayAudio =
      !state.sourceLost &&
      Boolean(state.displayStream && state.displayStream.getAudioTracks().some((t) => t.readyState === "live"))
    const parts = []
    if (hasDisplayAudio) parts.push("da fonte")
    if (state.micOn) parts.push("microfone")
    dom.infoAudio.textContent = parts.length ? `Áudio: ${parts.join(" + ")}` : "Áudio: nenhum"
  }

  function updateCounts() {
    const count = state.viewers.size
    state.viewerCount = count
    dom.viewerCount.textContent = String(count)
    dom.viewerBadge.textContent = String(count)
    dom.viewersEmpty.hidden = count > 0
  }

  /* ------------------------------------------------------------------ */
  /* Captura de tela                                                     */
  /* ------------------------------------------------------------------ */

  function displayMediaOptions(sourceId, preset) {
    const options = {
      video: {
        displaySurface: sourceId,
        frameRate: { ideal: preset.frameRate, max: preset.frameRate },
        height: { max: preset.height },
      },
      audio: {
        echoCancellation: false,
        noiseSuppression: false,
        autoGainControl: false,
      },
      surfaceSwitching: "include",
    }
    if (sourceId === "monitor") {
      options.systemAudio = "include"
    } else if (sourceId === "window") {
      // esconde "tela inteira" e o áudio do sistema: só a janela e o áudio dela
      options.monitorTypeSurfaces = "exclude"
      options.systemAudio = "exclude"
      options.windowAudio = "window"
    } else if (sourceId === "browser") {
      options.preferCurrentTab = false
      options.selfBrowserSurface = "exclude"
    }
    return options
  }

  async function requestDisplay(sourceId, preset) {
    try {
      return await navigator.mediaDevices.getDisplayMedia(displayMediaOptions(sourceId, preset))
    } catch (err) {
      // navegadores que não entendem alguma opção: tenta o básico
      if (err && (err.name === "TypeError" || err.name === "OverconstrainedError")) {
        try {
          return await navigator.mediaDevices.getDisplayMedia({ video: true, audio: true })
        } catch (err2) {
          if (err2 && err2.name === "TypeError") {
            return navigator.mediaDevices.getDisplayMedia({ video: true })
          }
          throw err2
        }
      }
      throw err
    }
  }

  function captureErrorMessage(err) {
    const name = (err && err.name) || ""
    if (name === "NotAllowedError" || name === "AbortError") {
      return state.live ? "Troca de fonte cancelada." : "Compartilhamento cancelado ou sem permissão."
    }
    if (name === "NotFoundError") return "Nenhuma fonte disponível para captura."
    if (name === "NotReadableError") {
      return "Não foi possível capturar esta fonte. Feche outros programas de captura e tente novamente."
    }
    return `Não foi possível iniciar a captura (${name || "erro desconhecido"}).`
  }

  async function captureSource(sourceId) {
    if (state.capturing || state.stopped || !canCapture) return
    state.capturing = true
    setSourceButtonsDisabled(true)
    dom.switchBtn.disabled = true
    if (!state.live) setConn("warn", "Aguardando permissão")

    const preset = currentPreset()
    let stream
    try {
      stream = await requestDisplay(sourceId, preset)
    } catch (err) {
      state.capturing = false
      setSourceButtonsDisabled(false)
      dom.switchBtn.disabled = false
      if (!state.live) setConn("idle", "Pronto")
      const cancelled = err && (err.name === "NotAllowedError" || err.name === "AbortError")
      toast(captureErrorMessage(err), { type: cancelled ? "warning" : "error" })
      return
    }

    // A transmissão pode ter terminado com a janela de escolha ainda aberta:
    // releaseMedia() já rodou, então esta captura precisa ser parada aqui.
    if (state.stopped) {
      stream.getTracks().forEach((t) => t.stop())
      return
    }

    const videoTrack = stream.getVideoTracks()[0]
    if (!videoTrack) {
      stream.getTracks().forEach((t) => t.stop())
      state.capturing = false
      setSourceButtonsDisabled(false)
      dom.switchBtn.disabled = false
      toast("A fonte escolhida não tem vídeo.", { type: "error" })
      return
    }

    try {
      videoTrack.contentHint = preset.contentHint
    } catch {
      /* navegador sem suporte a contentHint */
    }

    const oldStream = state.displayStream
    if (state.videoTrack) state.videoTrack.removeEventListener("ended", onVideoEnded)

    state.displayStream = stream
    state.videoTrack = videoTrack
    state.sourceId = SOURCE_BY_ID[sourceId] ? sourceId : "monitor"
    state.sourceLost = false
    store.set("dt-source", state.sourceId)

    videoTrack.addEventListener("ended", onVideoEnded)
    videoTrack.enabled = !state.paused
    for (const t of stream.getAudioTracks()) t.enabled = !state.paused

    dom.preview.srcObject = new MediaStream([videoTrack])
    dom.preview.play().catch(() => {})

    // Troca no LiveKit ANTES de parar a captura antiga (os espectadores não piscam).
    await rebuildAudio({ sync: false })
    await syncMedia()

    if (oldStream) oldStream.getTracks().forEach((t) => t.stop())

    dom.sourceLostOverlay.hidden = true
    dom.pausedOverlay.hidden = !state.paused
    emitStatus()
    state.capturing = false
    setSourceButtonsDisabled(false)
    dom.switchBtn.disabled = false
    updateSourceInfo()
    updateLiveBadge()

    if (!stream.getAudioTracks().length) {
      toast("Esta fonte está sem áudio. Para enviar som, marque “Compartilhar áudio” ao escolher a fonte.", {
        type: "warning",
        duration: 7000,
      })
    } else if (oldStream) {
      toast("Fonte trocada.", { type: "success" })
    }

    if (!state.live) enterStudio()
  }

  function onVideoEnded() {
    if (state.stopped) return
    state.sourceLost = true
    dom.preview.srcObject = null
    rebuildAudio() // também sincroniza: o LiveKit tira a trilha de tela que acabou
    dom.pausedOverlay.hidden = true
    dom.sourceLostOverlay.hidden = false
    updateSourceInfo()
    updateLiveBadge()
    emitStatus()
    toast("O compartilhamento foi interrompido pelo navegador.", { type: "warning" })
    dom.lostPickBtn.focus()
  }

  function outgoingVideoTrack() {
    return !state.sourceLost && state.videoTrack && state.videoTrack.readyState === "live" ? state.videoTrack : null
  }

  /* ------------------------------------------------------------------ */
  /* Áudio: fonte + microfone mixados em UMA trilha de saída             */
  /* ------------------------------------------------------------------ */

  function ensureAudioCtx() {
    if (!state.audioCtx) {
      const Ctx = window.AudioContext || window.webkitAudioContext
      state.audioCtx = new Ctx({ latencyHint: "interactive" })
      state.mixDest = state.audioCtx.createMediaStreamDestination()
    }
    if (state.audioCtx.state === "suspended") state.audioCtx.resume().catch(() => {})
    return state.audioCtx
  }

  function stopMeter() {
    cancelAnimationFrame(state.meterRaf)
    state.meterRaf = 0
    dom.micMeter.style.setProperty("--level", "0")
  }

  function startMeter(analyser) {
    const data = new Uint8Array(analyser.fftSize)
    let smooth = 0
    const loop = () => {
      analyser.getByteTimeDomainData(data)
      let sum = 0
      for (let i = 0; i < data.length; i++) {
        const v = (data[i] - 128) / 128
        sum += v * v
      }
      const rms = Math.sqrt(sum / data.length)
      smooth = Math.max(rms * 3, smooth * 0.85)
      dom.micMeter.style.setProperty("--level", Math.min(1, smooth).toFixed(3))
      state.meterRaf = requestAnimationFrame(loop)
    }
    state.meterRaf = requestAnimationFrame(loop)
  }

  async function rebuildAudio({ sync = true } = {}) {
    const displayAudio =
      state.sourceLost || !state.displayStream
        ? null
        : state.displayStream.getAudioTracks().find((t) => t.readyState === "live") || null
    const micTrack =
      state.micOn && state.micStream
        ? state.micStream.getAudioTracks().find((t) => t.readyState === "live") || null
        : null

    for (const node of state.mixNodes) {
      try {
        node.disconnect()
      } catch {
        /* já desconectado */
      }
    }
    state.mixNodes = []
    stopMeter()

    // Só a fonte: envia a trilha original (melhor qualidade, sem reamostragem).
    let out = displayAudio
    if (micTrack) {
      try {
        const ctx = ensureAudioCtx()
        if (displayAudio) {
          const displaySrc = ctx.createMediaStreamSource(new MediaStream([displayAudio]))
          displaySrc.connect(state.mixDest)
          state.mixNodes.push(displaySrc)
        }
        const micSrc = ctx.createMediaStreamSource(new MediaStream([micTrack]))
        const micGain = ctx.createGain()
        micGain.gain.value = 1
        micSrc.connect(micGain)
        micGain.connect(state.mixDest)
        const analyser = ctx.createAnalyser()
        analyser.fftSize = 512
        micSrc.connect(analyser)
        state.mixNodes.push(micSrc, micGain, analyser)
        startMeter(analyser)
        out = state.mixDest.stream.getAudioTracks()[0] || displayAudio
      } catch (err) {
        console.error("Falha ao mixar o áudio", err)
        toast("Não foi possível mixar o microfone com o áudio da fonte.", { type: "error" })
        out = displayAudio
      }
    }

    state.outAudioTrack = out
    if (sync) await syncMedia()
    updateSourceInfo()
  }

  function updateMicUi() {
    dom.micBtn.setAttribute("aria-pressed", String(state.micOn))
    dom.micLabel.textContent = state.micOn ? "Microfone ligado" : "Microfone"
    setIcon(dom.micBtn.querySelector(".i"), state.micOn ? "mic" : "mic-off")
    dom.micBtn.title = state.micOn ? "Desligar o microfone" : "Ligar o microfone"
  }

  async function toggleMic() {
    if (state.micBusy) return
    state.micBusy = true
    dom.micBtn.disabled = true
    try {
      if (state.micOn) {
        state.micOn = false
        if (state.micStream) state.micStream.getTracks().forEach((t) => t.stop())
        state.micStream = null
        await rebuildAudio()
        toast("Microfone desligado.")
      } else {
        if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
          toast("Este navegador não permite usar o microfone.", { type: "error" })
          return
        }
        ensureAudioCtx() // criado dentro do clique: evita bloqueio de autoplay
        const stream = await navigator.mediaDevices.getUserMedia({
          audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
          video: false,
        })
        if (state.stopped) {
          stream.getTracks().forEach((t) => t.stop())
          return
        }
        state.micStream = stream
        state.micOn = true
        const track = stream.getAudioTracks()[0]
        if (track) {
          track.addEventListener("ended", () => {
            if (state.micStream === stream && state.micOn) {
              state.micOn = false
              state.micStream = null
              rebuildAudio()
              updateMicUi()
              toast("O microfone foi desconectado.", { type: "warning" })
            }
          })
        }
        await rebuildAudio()
        toast("Microfone ligado.", { type: "success" })
      }
    } catch (err) {
      const denied = err && (err.name === "NotAllowedError" || err.name === "SecurityError")
      toast(
        denied
          ? "Permissão do microfone negada. Libere o acesso nas configurações do site."
          : "Não foi possível acessar o microfone.",
        { type: "error" },
      )
    } finally {
      state.micBusy = false
      dom.micBtn.disabled = false
      updateMicUi()
    }
  }

  /* ------------------------------------------------------------------ */
  /* Pausa e qualidade                                                   */
  /* ------------------------------------------------------------------ */

  function setPaused(paused) {
    state.paused = paused
    if (state.videoTrack) state.videoTrack.enabled = !paused
    if (state.displayStream) for (const t of state.displayStream.getAudioTracks()) t.enabled = !paused
    dom.pauseBtn.setAttribute("aria-pressed", String(paused))
    dom.pauseLabel.textContent = paused ? "Retomar" : "Pausar"
    setIcon(dom.pauseBtn.querySelector(".i"), paused ? "play" : "pause")
    dom.pausedOverlay.hidden = !paused || state.sourceLost
    updateLiveBadge()
    emitStatus()
    syncMedia() // muta/desmuta a trilha de vídeo no LiveKit (o servidor para de repassar)
  }

  async function applyQuality(id, announce) {
    const preset = PRESET_BY_ID[id] || QUALITY_PRESETS[0]
    const changed = preset.id !== state.quality
    state.quality = preset.id
    store.set(QUALITY_KEY, preset.id)
    dom.qualitySelect.value = preset.id
    dom.liveQuality.value = preset.id
    dom.qualityHint.textContent = preset.hint

    const track = state.videoTrack
    if (track && track.readyState === "live") {
      try {
        track.contentHint = preset.contentHint
      } catch {
        /* ignorado */
      }
      try {
        await track.applyConstraints({
          frameRate: { ideal: preset.frameRate, max: preset.frameRate },
          height: { max: preset.height },
        })
      } catch (err) {
        console.warn("applyConstraints falhou", err)
      }
    }
    // Republica o vídeo com as camadas/bitrates do novo preset.
    if (changed || state.publishedPreset !== preset.id) await syncMedia()
    if (announce) toast(`Qualidade alterada: ${preset.label}.`, { type: "success" })
  }

  /* ------------------------------------------------------------------ */
  /* LiveKit (servidor de mídia)                                         */
  /* ------------------------------------------------------------------ */

  function videoPublishOptions(preset) {
    return {
      name: "tela",
      source: LK.Track.Source.ScreenShare,
      videoCodec: VIDEO_CODEC,
      backupCodec: false,
      simulcast: true,
      screenShareEncoding: { maxBitrate: preset.maxBitrate, maxFramerate: preset.frameRate, priority: "high" },
      screenShareSimulcastLayers: preset.layers.map(
        (layer) => new LK.VideoPreset(Math.round((layer.height * 16) / 9), layer.height, layer.bitrate, layer.fps),
      ),
      degradationPreference: preset.degradationPreference,
    }
  }

  /** Enfileira uma sincronização: o que está publicado passa a refletir o estado local. */
  function syncMedia() {
    const run = state.mediaQueue.then(doSyncMedia).catch((err) => {
      console.warn("LiveKit: falha ao publicar", err)
      if (!state.stopped && mediaReady()) {
        toast("Não foi possível enviar o vídeo agora. Tentando de novo…", { type: "warning" })
        clearTimeout(state.syncRetryTimer)
        state.syncRetryTimer = setTimeout(() => syncMedia(), 3000)
      }
    })
    state.mediaQueue = run
    return run
  }

  async function doSyncMedia() {
    const room = state.lk
    if (state.stopped || !room || room.state !== "connected") return
    const lp = room.localParticipant
    const { Source } = LK.Track

    // Vídeo (tela)
    const preset = currentPreset()
    const wantVideo = outgoingVideoTrack()
    let videoPub = lp.getTrackPublication(Source.ScreenShare)
    // As camadas do simulcast são calculadas no publishTrack a partir do tamanho da
    // captura: se a fonte nova tiver outro tamanho, republica em vez de replaceTrack.
    const needsRepublish =
      videoPub &&
      videoPub.track &&
      (!wantVideo ||
        state.publishedPreset !== preset.id ||
        (videoPub.track.mediaStreamTrack !== wantVideo && dimsChanged(state.publishedDims, trackDims(wantVideo))))
    if (needsRepublish) {
      await lp.unpublishTrack(videoPub.track, false)
      videoPub = null
    }
    if (state.lk !== room) return
    if (wantVideo) {
      if (videoPub && videoPub.track) {
        if (videoPub.track.mediaStreamTrack !== wantVideo) {
          await videoPub.track.replaceTrack(wantVideo, { userProvidedTrack: true })
          state.lkVideo = { room, ms: wantVideo, lt: videoPub.track }
        }
      } else {
        // Reaproveita o mesmo invólucro para a mesma captura (sem acumular listeners)
        // e o deixa mutado ANTES de publicar se a transmissão estiver pausada:
        // assim nenhum quadro escapa durante a pausa.
        let lt = state.lkVideo && state.lkVideo.room === room && state.lkVideo.ms === wantVideo ? state.lkVideo.lt : null
        if (!lt) {
          lt = new LK.LocalVideoTrack(wantVideo, undefined, true)
          state.lkVideo = { room, ms: wantVideo, lt }
        }
        if (state.paused && !lt.isMuted) await lt.mute()
        else if (!state.paused && lt.isMuted) await lt.unmute()
        if (state.lk !== room) return
        videoPub = await lp.publishTrack(lt, videoPublishOptions(preset))
        state.publishedPreset = preset.id
        state.publishedDims = trackDims(wantVideo)
      }
      if (state.lk !== room) return
      if (state.paused && !videoPub.isMuted) await videoPub.mute()
      else if (!state.paused && videoPub.isMuted) await videoPub.unmute()
    }

    // Áudio (fonte, ou fonte + microfone mixados)
    const out = state.outAudioTrack
    const wantAudio = out && out.readyState === "live" ? out : null
    let audioPub = lp.getTrackPublication(Source.ScreenShareAudio)
    if (audioPub && audioPub.track && !wantAudio) {
      await lp.unpublishTrack(audioPub.track, false)
      audioPub = null
    }
    if (state.lk !== room) return
    if (wantAudio) {
      if (audioPub && audioPub.track) {
        if (audioPub.track.mediaStreamTrack !== wantAudio) {
          await audioPub.track.replaceTrack(wantAudio, { userProvidedTrack: true })
        }
      } else {
        await lp.publishTrack(wantAudio, { ...AUDIO_PUBLISH_OPTIONS, source: Source.ScreenShareAudio })
      }
    }
    // O LiveKit regrava track.enabled ao criar/trocar a trilha de áudio: reaplica a pausa
    // no áudio da fonte (o microfone continua, para quem transmite poder falar).
    if (state.displayStream) for (const t of state.displayStream.getAudioTracks()) t.enabled = !state.paused
  }

  function trackDims(track) {
    const s = (track && track.getSettings && track.getSettings()) || {}
    return { width: s.width || 0, height: s.height || 0 }
  }

  function dimsChanged(a, b) {
    if (!a || !b || !a.width || !a.height || !b.width || !b.height) return true
    return Math.abs(a.width - b.width) / a.width > 0.15 || Math.abs(a.height - b.height) / a.height > 0.15
  }

  /** Token de mídia novo (após queda do LiveKit ou token velho). */
  async function fetchMediaToken() {
    if (!state.socket || !state.socket.connected || !state.joined) return null
    const res = await emitAck(state.socket, "media:token", {}, 8000)
    if (res.ok && res.livekit && typeof res.livekit.token === "string") return res.livekit
    if (res.code === "session-expired") stop("session")
    return null
  }

  function scheduleMediaReconnect() {
    clearTimeout(state.lkRetryTimer)
    // Sem socket/canal: o próximo host:join (ack) reconecta.
    if (state.stopped || !state.joined) return
    state.lkAttempts += 1
    const delay = Math.min(MEDIA_RETRY_MAX_MS, 1000 * 2 ** Math.min(state.lkAttempts - 1, 4))
    state.lkRetryTimer = setTimeout(() => connectMedia(null), delay)
  }

  function wireRoom(room) {
    const E = LK.RoomEvent
    const onState = () => {
      if (state.lk !== room) return
      updateConnPill()
      updateLiveBadge()
    }
    room
      .on(E.ConnectionStateChanged, onState)
      .on(E.Reconnected, () => {
        if (state.lk !== room) return
        onState()
        syncMedia()
      })
      .on(E.Disconnected, (reason) => {
        if (state.lk !== room) return
        state.lk = null
        state.publishedPreset = null
        onState()
        renderAllViewers()
        if (state.stopped) return
        if (LK.DisconnectReason && reason === LK.DisconnectReason.DUPLICATE_IDENTITY) {
          // Outra aba/janela assumiu a transmissão no servidor de vídeo.
          stop("replaced")
          return
        }
        toast("A conexão de vídeo caiu. Reconectando…", { type: "warning" })
        scheduleMediaReconnect()
      })
      .on(E.LocalTrackUnpublished, (pub) => {
        if (state.lk === room && pub && pub.source === LK.Track.Source.ScreenShare) state.publishedPreset = null
      })
      .on(E.ParticipantConnected, () => renderAllViewers())
      .on(E.ParticipantDisconnected, () => renderAllViewers())
    // O codificador do PC de quem transmite não está dando conta (qualityLimitationReason=cpu).
    room.localParticipant.on(LK.ParticipantEvent.LocalTrackCpuConstrained, () => {
      if (state.lk !== room || state.stopped) return
      const now = Date.now()
      if (now - state.cpuWarnedAt < CPU_WARN_INTERVAL_MS) return
      state.cpuWarnedAt = now
      const light = state.quality === "light" || state.quality === "saver"
      toast(
        light
          ? "Seu processador não está dando conta de transmitir: feche programas pesados ou use a qualidade Economia."
          : "Seu processador não está dando conta de transmitir: use a qualidade Leve ou Economia.",
        { type: "warning" },
      )
    })
  }

  /** Conecta ao LiveKit (se ainda não estiver) e publica a tela. */
  async function connectMedia(creds) {
    if (state.stopped || !LK) return
    if (state.lk && state.lk.state !== "disconnected") return
    clearTimeout(state.lkRetryTimer)

    const room = new LK.Room({
      adaptiveStream: false,
      dynacast: true, // camadas que ninguém está vendo param de ser codificadas
      stopLocalTrackOnUnpublish: false, // as trilhas são nossas: trocar fonte/qualidade não pode pará-las
      disconnectOnPageLeave: true,
    })
    state.lk = room
    wireRoom(room)
    updateConnPill()
    updateLiveBadge()

    try {
      const c = creds && typeof creds.token === "string" ? creds : await fetchMediaToken()
      if (!c) throw new Error("sem token de mídia")
      if (state.lk !== room || state.stopped) return
      await room.connect(mediaServerUrl(c.url), c.token, { autoSubscribe: false })
      if (state.lk !== room || state.stopped) {
        room.disconnect().catch(() => {})
        return
      }
      state.lkAttempts = 0
      state.publishedPreset = null
      updateConnPill()
      updateLiveBadge()
      renderAllViewers()
      await syncMedia()
    } catch (err) {
      if (state.lk !== room) return
      console.warn("LiveKit: falha ao conectar", err)
      state.lk = null
      room.removeAllListeners()
      room.disconnect().catch(() => {})
      updateConnPill()
      updateLiveBadge()
      if (state.stopped) return
      if (state.lkAttempts === 0) {
        toast("Não foi possível conectar ao servidor de vídeo. Tentando de novo…", { type: "warning" })
      }
      scheduleMediaReconnect()
    }
  }

  function currentMediaIdentity() {
    const room = state.lk
    if (!room || room.state !== "connected" || !room.localParticipant) return ""
    return room.localParticipant.identity || ""
  }

  function disconnectMedia() {
    clearTimeout(state.lkRetryTimer)
    clearTimeout(state.syncRetryTimer)
    const room = state.lk
    state.lk = null
    state.publishedPreset = null
    state.lkVideo = null
    if (room) {
      room.removeAllListeners()
      room.disconnect().catch(() => {})
    }
  }

  /* ------------------------------------------------------------------ */
  /* Espectadores (lista vem do Socket.IO; o estado do vídeo, do LiveKit) */
  /* ------------------------------------------------------------------ */

  /** Avatar do espectador: a foto da conta, se estiver logado e tiver; senão a inicial. */
  function viewerAvatar(name, accountChannel) {
    const avatar = el("span", { className: "avatar", text: initials(name), attrs: { "aria-hidden": "true" } })
    avatar.style.setProperty("--hue", String(hueFor(name)))
    if (typeof accountChannel === "string" && accountChannel) {
      const photo = new Image()
      photo.className = "avatar__photo"
      photo.alt = ""
      photo.onload = () => avatar.replaceChildren(photo)
      photo.src = `/api/channels/${encodeURIComponent(accountChannel)}/avatar`
    }
    return avatar
  }

  function addViewer(viewer) {
    if (!viewer || typeof viewer.id !== "string") return null
    const existing = state.viewers.get(viewer.id)
    if (existing) return existing
    const entry = {
      id: viewer.id,
      name: sanitizeName(viewer.name) || "Espectador",
      mediaId: typeof viewer.mediaId === "string" ? viewer.mediaId : null,
      channel: viewer.channel,
      row: null,
      avatarEl: null,
      stateEl: null,
    }
    state.viewers.set(entry.id, entry)
    renderViewer(entry)
    updateCounts()
    updatePeerStat()
    return entry
  }

  function removeViewer(viewerId) {
    const entry = state.viewers.get(viewerId)
    if (!entry) return
    if (entry.row) entry.row.remove()
    state.viewers.delete(viewerId)
    updateCounts()
    updatePeerStat()
  }

  function mediaParticipantOf(entry) {
    const room = state.lk
    if (!room || !entry.mediaId || !room.remoteParticipants) return null
    return room.remoteParticipants.get(entry.mediaId) || null
  }

  function renderViewer(entry) {
    if (!entry.row) {
      entry.avatarEl = viewerAvatar(entry.name, entry.channel)
      entry.stateEl = el("span", { className: "viewer__state" })
      const kickBtn = el(
        "button",
        {
          className: "btn btn-ghost btn-icon btn-sm viewer__kick",
          attrs: { type: "button", "aria-label": `Remover ${entry.name}`, title: "Remover espectador" },
        },
        [icon("user-x")],
      )
      kickBtn.addEventListener("click", () => kickViewer(entry))
      entry.row = el("li", { className: "viewer" }, [
        entry.avatarEl,
        el("div", { className: "viewer__info" }, [
          el("span", { className: "viewer__name", text: entry.name, attrs: { title: entry.name } }),
          entry.stateEl,
        ]),
        kickBtn,
      ])
      dom.viewerList.appendChild(entry.row)
    }
    const participant = mediaParticipantOf(entry)
    const connState = participant ? "connected" : mediaReady() ? "connecting" : "new"
    entry.avatarEl.dataset.state = connState
    entry.stateEl.textContent = VIEWER_STATE_LABELS[connState]
  }

  function renderAllViewers() {
    for (const entry of state.viewers.values()) renderViewer(entry)
    updatePeerStat()
  }

  async function kickViewer(entry) {
    const ok = await confirmDialog({
      title: `Remover ${entry.name}?`,
      message: "A pessoa será desconectada desta transmissão.",
      confirmLabel: "Remover",
      danger: true,
    })
    if (!ok || !state.socket || !state.viewers.has(entry.id)) return
    const res = await emitAck(state.socket, "host:kick", { viewerId: entry.id }, 5000)
    if (state.stopped) return
    if (res.ok) toast(`${entry.name} foi removido da transmissão.`)
    else toast(res.error || "Não foi possível remover o espectador.", { type: "error" })
  }

  /* ------------------------------------------------------------------ */
  /* Acesso: pedidos de entrada e modo aberto                            */
  /* ------------------------------------------------------------------ */

  function renderAccess(link) {
    if (typeof link === "string" && link) {
      shareUrl = `${window.location.origin}${link}`
      dom.shareLink.value = shareUrl
    }
    dom.openToggle.checked = state.open
    dom.linkHint.textContent = state.open
      ? "Modo aberto: quem tiver este link entra direto. Ele deixa de valer quando a transmissão acabar."
      : "O link é sempre o mesmo, e você precisa aceitar cada pessoa que abrir."
  }

  function removeRequest(viewerId) {
    const row = state.requests.get(viewerId)
    if (row) row.remove()
    state.requests.delete(viewerId)
    dom.requestCount.textContent = String(state.requests.size)
    dom.requestsPanel.hidden = state.requests.size === 0
  }

  function addRequest(viewer) {
    if (!viewer || typeof viewer.id !== "string" || state.requests.has(viewer.id)) return false
    const name = sanitizeName(viewer.name) || "Espectador"
    const answer = async (accept) => {
      for (const btn of row.querySelectorAll("button")) btn.disabled = true
      const res = await emitAck(state.socket, "host:admit", { viewerId: viewer.id, accept }, 5000)
      if (res.ok) return removeRequest(viewer.id)
      for (const btn of row.querySelectorAll("button")) btn.disabled = false
      if (!state.stopped) toast(res.error || "Não foi possível responder ao pedido.", { type: "error" })
      return undefined
    }
    const button = (label, className, accept) => {
      const btn = el("button", { className, text: label, attrs: { type: "button", "aria-label": `${label} ${name}` } })
      btn.addEventListener("click", () => answer(accept))
      return btn
    }
    const row = el("li", { className: "viewer" }, [
      viewerAvatar(name, viewer.channel),
      el("div", { className: "viewer__info" }, [el("span", { className: "viewer__name", text: name, attrs: { title: name } })]),
      button("Aceitar", "btn btn-primary btn-sm", true),
      button("Recusar", "btn btn-ghost btn-sm", false),
    ])
    state.requests.set(viewer.id, row)
    dom.requestList.appendChild(row)
    dom.requestCount.textContent = String(state.requests.size)
    dom.requestsPanel.hidden = false
    return true
  }

  async function toggleOpen() {
    const open = dom.openToggle.checked
    if (!state.joined || !state.socket) {
      // Ainda sem canal: vale no próximo host:join.
      state.open = open
      store.set(OPEN_KEY, open)
      return
    }
    dom.openToggle.disabled = true
    const res = await emitAck(state.socket, "host:set-access", { open }, 5000)
    dom.openToggle.disabled = false
    if (res.ok) {
      state.open = res.open === true
      state.openKey = res.openKey || null
      store.set(OPEN_KEY, state.open)
      renderAccess(res.link)
      toast(state.open ? "Modo aberto: copie o link novo." : "Agora cada entrada precisa ser aceita.", { type: "success" })
    } else {
      renderAccess()
      toast(res.error || "Não foi possível mudar o modo de acesso.", { type: "error" })
    }
  }

  /* ------------------------------------------------------------------ */
  /* Estatísticas  /* ------------------------------------------------------------------ */
  /* Estatísticas                                                        */
  /* ------------------------------------------------------------------ */

  function updatePeerStat() {
    let connected = 0
    for (const entry of state.viewers.values()) if (mediaParticipantOf(entry)) connected++
    dom.statPeers.textContent = `${connected}/${state.viewers.size}`
  }

  async function collectStats() {
    if (state.stopped || !state.live) return
    const room = state.lk
    const lp = room && room.state === "connected" ? room.localParticipant : null
    const videoPub = lp ? lp.getTrackPublication(LK.Track.Source.ScreenShare) : null
    const audioPub = lp ? lp.getTrackPublication(LK.Track.Source.ScreenShareAudio) : null
    let bytes = 0
    let width = null
    let height = null
    let fps = null
    let limit = null
    let layers = 0

    try {
      if (videoPub && videoPub.track && typeof videoPub.track.getSenderStats === "function") {
        // Uma entrada por camada do simulcast, a maior primeiro.
        const items = await videoPub.track.getSenderStats()
        for (const item of items) {
          bytes += item.bytesSent || 0
          if (item.frameWidth && item.framesPerSecond > 0) layers++
        }
        const top = items.find((item) => item.frameWidth && item.framesPerSecond > 0) || items[0]
        if (top) {
          if (top.frameWidth) {
            width = top.frameWidth
            height = top.frameHeight || null
          }
          if (typeof top.framesPerSecond === "number") fps = top.framesPerSecond
          if (top.qualityLimitationReason && top.qualityLimitationReason !== "none") limit = top.qualityLimitationReason
        }
      }
      if (audioPub && audioPub.track && typeof audioPub.track.getRTCStatsReport === "function") {
        const report = await audioPub.track.getRTCStatsReport()
        if (report) {
          report.forEach((s) => {
            if (s.type === "outbound-rtp") bytes += s.bytesSent || 0
          })
        }
      }
    } catch {
      /* estatística indisponível agora */
    }
    if (state.stopped || state.lk !== room) return

    let bitrate = null
    const now = performance.now()
    const prev = state.statsPrev
    if (lp && prev && prev.room === room && now > prev.ts && bytes >= prev.bytes) {
      bitrate = ((bytes - prev.bytes) * 8) / ((now - prev.ts) / 1000)
    }
    state.statsPrev = lp ? { room, ts: now, bytes } : null

    const track = outgoingVideoTrack()
    if (!width && track) {
      const settings = track.getSettings ? track.getSettings() : {}
      width = settings.width || null
      height = settings.height || null
      if (fps === null && settings.frameRate) fps = settings.frameRate
    }

    dom.statBitrate.textContent = bitrate !== null && videoPub ? formatBitrate(bitrate) : "-"
    dom.statResolution.textContent = width && height ? `${width}×${height}` : "-"
    dom.statFps.textContent = fps !== null && track ? String(Math.round(fps)) : "-"
    dom.statLayers.textContent = videoPub && layers ? String(layers) : "-"
    dom.statLimitWrap.hidden = !limit
    dom.statLimit.textContent = limit ? LIMIT_LABELS[limit] || limit : "-"
    updatePeerStat()
    // Qualidade da conexão dos espectadores muda sem evento às vezes: redesenha a lista.
    renderAllViewers()
  }

  /* ------------------------------------------------------------------ */
  /* Socket.IO  /* ------------------------------------------------------------------ */
  /* Socket.IO                                                           */
  /* ------------------------------------------------------------------ */

  function connectSocket() {
    if (typeof window.io !== "function") {
      stop("error", "Não foi possível carregar a conexão em tempo real. Recarregue a página.")
      return
    }
    const socket = window.io({ transports: ["websocket", "polling"] })
    state.socket = socket
    setConn("warn", "Conectando")

    socket.on("connect", () => {
      joinRoom()
    })

    socket.on("disconnect", (reason) => {
      if (state.stopped) return
      state.joined = false
      chat.setEnabled(false)
      setConn("warn", "Reconectando")
      updateLiveBadge()
      // O vídeo segue pelo LiveKit enquanto o servidor do site volta.
      toast("Conexão com o servidor perdida. Reconectando… O vídeo continua sendo enviado.", {
        type: "warning",
      })
      if (reason === "io server disconnect") {
        setTimeout(() => {
          if (!state.stopped && !socket.connected) socket.connect()
        }, 1500)
      }
    })

    socket.on("connect_error", () => {
      if (state.stopped) return
      setConn("error", "Sem conexão")
      // Recusa do servidor (ex.: conexões demais por IP): o cliente não tenta sozinho.
      if (!socket.active) {
        setTimeout(() => {
          if (!state.stopped && !socket.connected) socket.connect()
        }, 5000)
      }
    })

    socket.on("request:new", (payload) => {
      const viewer = payload && payload.viewer
      if (state.stopped || !addRequest(viewer)) return
      toast(`${sanitizeName(viewer.name) || "Espectador"} quer entrar.`, { type: "warning", duration: 7000 })
    })

    socket.on("request:gone", (payload) => {
      if (payload && typeof payload.viewerId === "string") removeRequest(payload.viewerId)
    })

    socket.on("viewer:joined", (payload) => {
      const viewer = payload && payload.viewer
      // O servidor só envia isto para o socket que é o transmissor atual, então não
      // depende de state.joined (o evento pode chegar no mesmo pacote que o ack).
      if (state.stopped || !viewer || typeof viewer.id !== "string") return
      removeRequest(viewer.id)
      if (state.viewers.has(viewer.id)) removeViewer(viewer.id)
      const entry = addViewer(viewer)
      if (entry) toast(`${entry.name} entrou para assistir.`)
    })

    socket.on("viewer:left", (payload) => {
      if (!payload || typeof payload.viewerId !== "string") return
      removeViewer(payload.viewerId)
    })

    socket.on("room:update", (payload) => {
      if (payload && typeof payload.title === "string") {
        state.title = payload.title.trim()
        renderTitle()
      }
    })

    socket.on("room:viewers", (payload) => {
      const count = payload && Number(payload.count)
      if (Number.isFinite(count) && count >= 0) dom.viewerBadge.textContent = String(count)
    })

    socket.on("host:replaced", () => stop("replaced"))

    socket.on("session:ended", () => stop("session"))

    socket.on("room:ended", (payload) => {
      const reason = payload && payload.reason
      if (reason === "server-restart") {
        toast("O servidor está reiniciando. Reconectando automaticamente…", { type: "warning" })
        return
      }
      stop("remote-ended", reason)
    })

    socket.on("chat:message", (msg) => chat.add(msg))

    socket.on("reaction", (payload) => {
      if (payload && typeof payload.emoji === "string") {
        floatReaction(dom.reactionLayer, payload.emoji, payload.name)
      }
    })
  }

  function joinRoom() {
    const socket = state.socket
    if (!socket || state.stopped) return
    setConn("warn", "Entrando no canal")
    // O servidor descobre o canal pela sessão (ou pelo token, após um reinício do servidor).
    const payload = { status: currentStatus() }
    // Vazio também é enviado: significa "voltar ao título padrão".
    if (state.title || state.sendTitle) payload.title = state.title
    const token = state.hostToken || loadHostToken()
    if (token) payload.hostToken = token
    // Ainda publicando no LiveKit (ex.: o app reiniciou): o servidor reaproveita a identidade.
    const mediaIdentity = currentMediaIdentity()
    if (mediaIdentity) payload.mediaIdentity = mediaIdentity
    if (mediaIdentity && state.lk.name) payload.mediaRoom = state.lk.name
    payload.open = state.open
    if (state.openKey) payload.openKey = state.openKey

    // O ack é tratado de forma SÍNCRONA (sem await): um "viewer:joined" que chegue
    // no mesmo pacote logo depois do ack já encontra a lista de espectadores reconstruída.
    socket.timeout(10000).emit("host:join", payload, (err, res) => {
      if (state.stopped || socket !== state.socket) return
      if (err) {
        if (!socket.connected) return // tenta de novo no próximo "connect"
        setTimeout(() => {
          if (socket.connected && !state.joined && !state.stopped) joinRoom()
        }, 2000)
        return
      }
      handleJoinAck(socket, res && typeof res === "object" ? res : { ok: false })
    })
  }

  function handleJoinAck(socket, res) {
    if (!res.ok) {
      if (!socket.connected) return
      if (res.code === "rate-limited") {
        setTimeout(() => {
          if (socket.connected && !state.joined && !state.stopped) joinRoom()
        }, 4000)
        return
      }
      if (res.code === "session-expired") {
        stop("session")
        return
      }
      if (res.code === "not-found") saveHostToken(null)
      stop("error", res.error || "Não foi possível entrar no seu canal.")
      return
    }

    state.joined = true
    state.sendTitle = false
    if (typeof res.hostToken === "string") {
      state.hostToken = res.hostToken
      saveHostToken(res.hostToken)
    }
    const room = res.room && typeof res.room === "object" ? res.room : {}
    state.title = typeof room.title === "string" ? room.title.trim() : ""
    state.startedAt = toMs(room.startedAt) || state.startedAt || Date.now()
    renderTitle()
    state.open = res.open === true
    state.openKey = typeof res.openKey === "string" ? res.openKey : null
    renderAccess(res.link)
    for (const id of [...state.requests.keys()]) removeRequest(id)
    for (const request of Array.isArray(res.requests) ? res.requests : []) addRequest(request)

    chat.setHistory(res.history)
    chat.setEnabled(true)

    // Reconstrói a lista de espectadores a partir da lista oficial do servidor.
    for (const id of [...state.viewers.keys()]) removeViewer(id)
    const viewers = Array.isArray(res.viewers) ? res.viewers : []
    for (const viewer of viewers) addViewer(viewer)
    updateCounts()
    updatePeerStat()

    if (!res.livekit || typeof res.livekit.token !== "string") {
      stop("error", "O servidor de vídeo (LiveKit) não está configurado. Avise quem administra o site.")
      return
    }
    // Conecta ao LiveKit só se ainda não estiver conectado: uma queda do Socket.IO
    // (ou um reinício do app) não interrompe o vídeo que já está sendo enviado.
    // Se o servidor deu outra identidade (outra transmissão), reconecta com ela.
    const current = currentMediaIdentity()
    const otherRoom = current && res.mediaRoom && state.lk.name !== res.mediaRoom
    if (current && (otherRoom || (res.livekit.identity && current !== res.livekit.identity))) disconnectMedia()
    if (!state.lk || state.lk.state === "disconnected") {
      state.lkAttempts = 0
      connectMedia(res.livekit)
    }

    updateConnPill()
    updateLiveBadge()
    toast(
      state.hasJoinedOnce ? "Reconectado ao servidor." : "Você está ao vivo! Envie o link para a galera.",
      { type: "success" },
    )
    state.hasJoinedOnce = true
  }

  /* ------------------------------------------------------------------ */
  /* Ciclo de vida                                                       */
  /* ------------------------------------------------------------------ */

  function onBeforeUnload(event) {
    if (state.live && !state.stopped) {
      event.preventDefault()
      event.returnValue = ""
    }
  }

  function enterStudio() {
    if (!LK) {
      releaseMedia()
      stop("error", "Não foi possível carregar o módulo de vídeo. Recarregue a página.")
      return
    }
    state.live = true
    showView("studio")
    window.addEventListener("beforeunload", onBeforeUnload)
    updateLiveBadge()
    connectSocket()

    state.timers.push(
      setInterval(() => {
        dom.uptime.textContent = state.startedAt ? formatDuration(Date.now() - state.startedAt) : "00:00"
      }, 1000),
      setInterval(collectStats, 2000),
    )
    collectStats()
  }

  function releaseMedia() {
    if (state.videoTrack) state.videoTrack.removeEventListener("ended", onVideoEnded)
    if (state.displayStream) state.displayStream.getTracks().forEach((t) => t.stop())
    if (state.micStream) state.micStream.getTracks().forEach((t) => t.stop())
    stopMeter()
    for (const node of state.mixNodes) {
      try {
        node.disconnect()
      } catch {
        /* ignorado */
      }
    }
    state.mixNodes = []
    if (state.audioCtx) state.audioCtx.close().catch(() => {})
    state.audioCtx = null
    state.displayStream = null
    state.videoTrack = null
    state.micStream = null
    state.micOn = false
    dom.preview.srcObject = null
  }

  function stop(kind, detail) {
    if (state.stopped) return
    state.stopped = true
    state.joined = false
    updateTitleSaveBtn()
    state.timers.forEach(clearInterval)
    state.timers = []
    for (const id of [...state.viewers.keys()]) removeViewer(id)
    for (const id of [...state.requests.keys()]) removeRequest(id)
    disconnectMedia()
    releaseMedia()
    if (dom.switchDialog.open) dom.switchDialog.close()
    if (state.socket) {
      state.socket.removeAllListeners()
      state.socket.disconnect()
    }
    window.removeEventListener("beforeunload", onBeforeUnload)

    const duration = state.startedAt ? formatDuration(Date.now() - state.startedAt) : null
    let iconName = "check-circle"
    let iconClass = "state-icon state-icon--ok"
    let title = "Transmissão encerrada"
    let text = duration ? `Duração: ${duration}. Valeu por transmitir!` : "Valeu por transmitir!"
    let retry = null

    if (kind === "replaced") {
      iconName = "alert"
      iconClass = "state-icon state-icon--warn"
      title = "Transmissão aberta em outra aba"
      text = "Esta transmissão foi assumida por outra aba ou janela, então esta aba foi desconectada."
      retry = "Retomar nesta aba"
    } else if (kind === "remote-ended") {
      iconName = "info"
      iconClass = "state-icon"
      text =
        detail === "host-timeout"
          ? "A conexão ficou fora do ar por tempo demais e a sala foi encerrada."
          : "A sala foi encerrada pelo servidor."
    } else if (kind === "session") {
      iconName = "alert"
      iconClass = "state-icon state-icon--warn"
      title = "Sua sessão terminou"
      text =
        "Você saiu da conta ou a sessão expirou. Entre novamente para voltar a transmitir; os espectadores aguardam alguns segundos."
      retry = "Entrar novamente"
    } else if (kind === "error") {
      iconName = "alert"
      iconClass = "state-icon state-icon--danger"
      title = "Não foi possível continuar"
      text = detail || "Ocorreu um erro inesperado."
      retry = "Tentar novamente"
    }

    if (kind === "ended" || kind === "remote-ended") saveHostToken(null)

    dom.stoppedIcon.className = iconClass
    setIcon(dom.stoppedIcon.querySelector(".i"), iconName)
    dom.stoppedTitle.textContent = title
    dom.stoppedText.textContent = text
    dom.stoppedRetryBtn.hidden = !retry
    if (retry) dom.stoppedRetryLabel.textContent = retry
    const isError = kind === "error" || kind === "session"
    setConn(isError ? "error" : "idle", isError ? (kind === "session" ? "Sessão encerrada" : "Erro") : "Encerrada")
    showView("stopped")
    updateDocumentTitle()
  }

  async function endBroadcast() {
    const ok = await confirmDialog({
      title: "Encerrar transmissão?",
      message: "A transmissão termina para todos. O link do seu canal continua o mesmo: quem estiver nele fica aguardando a próxima.",
      confirmLabel: "Encerrar",
      danger: true,
    })
    if (!ok || state.stopped) return
    dom.endBtn.disabled = true
    dom.lostEndBtn.disabled = true
    let ended = false
    if (state.socket && state.socket.connected && state.joined) {
      const res = await emitAck(state.socket, "host:end", {}, 4000)
      ended = Boolean(res.ok)
    }
    if (!ended && !state.stopped) {
      // Socket caído ou sem resposta: encerra pelo HTTP para os espectadores verem
      // "o transmissor encerrou" em vez de esperar o tempo de tolerância.
      try {
        if (!channel) throw Object.assign(new Error("sem canal"), { status: 0 })
        await api(`/api/channels/${encodeURIComponent(channel)}/live`, { method: "DELETE", timeout: 6000 })
        ended = true
      } catch (err) {
        ended = err && err.status === 404 // não estava mais ao vivo
      }
      if (!ended) {
        toast("Não foi possível avisar o servidor. A transmissão será encerrada automaticamente em instantes.", {
          type: "warning",
          duration: 7000,
        })
      }
    }
    stop("ended")
  }

  function openSwitchDialog() {
    if (state.capturing || state.stopped) return
    if (typeof dom.switchDialog.showModal === "function") {
      dom.switchDialog.showModal()
    }
  }

  /* ------------------------------------------------------------------ */
  /* Eventos da interface                                                */
  /* ------------------------------------------------------------------ */

  dom.qualitySelect.addEventListener("change", () => applyQuality(dom.qualitySelect.value, false))
  dom.liveQuality.addEventListener("change", () => applyQuality(dom.liveQuality.value, true))
  dom.switchBtn.addEventListener("click", openSwitchDialog)
  dom.lostPickBtn.addEventListener("click", openSwitchDialog)
  dom.lostEndBtn.addEventListener("click", endBroadcast)
  dom.endBtn.addEventListener("click", endBroadcast)
  dom.micBtn.addEventListener("click", toggleMic)
  dom.openToggle.addEventListener("change", toggleOpen)
  dom.pauseBtn.addEventListener("click", () => setPaused(!state.paused))
  dom.resumeBtn.addEventListener("click", () => setPaused(false))
  dom.switchCancelBtn.addEventListener("click", () => dom.switchDialog.close())
  dom.switchDialog.addEventListener("click", (event) => {
    if (event.target === dom.switchDialog) dom.switchDialog.close()
  })
  dom.stoppedRetryBtn.addEventListener("click", () => window.location.reload())

  dom.copyLinkBtn.addEventListener("click", async () => {
    const ok = await copyText(shareUrl)
    if (!ok) {
      dom.shareLink.select()
      toast("Não foi possível copiar. Selecione o link e copie manualmente.", { type: "error" })
      return
    }
    dom.copyLinkLabel.textContent = "Copiado!"
    setIcon(dom.copyLinkBtn.querySelector(".i"), "check")
    toast("Link copiado! Agora é só enviar.", { type: "success" })
    setTimeout(() => {
      dom.copyLinkLabel.textContent = "Copiar"
      setIcon(dom.copyLinkBtn.querySelector(".i"), "copy")
    }, 1800)
  })

  if (typeof navigator.share === "function") {
    dom.shareBtn.hidden = false
    dom.shareBtn.addEventListener("click", () => {
      navigator
        .share({ title: displayTitle(), text: "Vem assistir minha transmissão no DoomTransmit!", url: shareUrl })
        .catch(() => {})
    })
  }

  // Mesmo "Copiar" do cartão do link, sem precisar rolar a página.
  $("#quickCopyBtn").addEventListener("click", () => dom.copyLinkBtn.click())

  dom.shareLink.addEventListener("focus", () => dom.shareLink.select())

  /* ------------------------------------------------------------------ */
  /* Início                                                              */
  /* ------------------------------------------------------------------ */

  /* ------------------------------------------------------------------ */
  /* Título (editável ao vivo)                                           */
  /* ------------------------------------------------------------------ */

  function renderTitle() {
    dom.roomTitleLabel.textContent = displayTitle()
    dom.roomTitleLabel.title = displayTitle()
    if (document.activeElement !== dom.titleInput) dom.titleInput.value = state.title
    updateTitleSaveBtn()
    updateDocumentTitle()
  }

  function updateTitleSaveBtn() {
    const value = dom.titleInput.value.trim()
    dom.titleSaveBtn.disabled = !state.joined || state.stopped || value === state.title
  }

  dom.titleInput.addEventListener("input", updateTitleSaveBtn)

  dom.titleForm.addEventListener("submit", async (event) => {
    event.preventDefault()
    const value = dom.titleInput.value.trim().slice(0, TITLE_MAX)
    if (!state.joined || state.stopped || !state.socket) return
    dom.titleSaveBtn.disabled = true
    const res = await emitAck(state.socket, "host:set-title", { title: value }, 5000)
    if (res.ok) {
      state.title = typeof res.title === "string" ? res.title : value
      store.set(DASHBOARD_TITLE_KEY, value)
      dom.titleInput.value = state.title
      renderTitle()
      toast("Título atualizado.", { type: "success" })
    } else {
      toast(res.error || "Não foi possível mudar o título.", { type: "error" })
      updateTitleSaveBtn()
    }
  })

  async function init() {
    renderTitle()
    fillQualitySelect(dom.qualitySelect)
    fillQualitySelect(dom.liveQuality)
    dom.qualityHint.textContent = currentPreset().hint
    renderSourceOptions(dom.sourceOptions, (id) => captureSource(id))
    renderSourceOptions(dom.switchOptions, (id) => {
      dom.switchDialog.close()
      captureSource(id)
    })
    dom.unsupportedNotice.hidden = canCapture
    updateMicUi()
    renderAccess()
    updateCounts()
    updatePeerStat()

    try {
      const session = await api("/api/session")
      if (!session.authenticated) {
        window.location.replace(`/login.html?next=${encodeURIComponent(window.location.pathname + window.location.search)}`)
        return
      }
      state.username = session.username || ""
      channel = typeof session.channel === "string" && session.channel ? session.channel : null
      if (!channel) {
        stop("error", "Sua conta não tem um canal configurado.")
        return
      }
      shareUrl = channelUrl(channel)
      dom.shareLink.value = shareUrl
      if (!state.title) dom.titleInput.placeholder = `Transmissão de ${state.username}`
    } catch (err) {
      if (err.status === 401) {
        window.location.replace(`/login.html?next=${encodeURIComponent(window.location.pathname + window.location.search)}`)
        return
      }
    }
    setConn("idle", canCapture ? "Pronto" : "Sem suporte")
  }

  showView("picker")
  init()
})()
