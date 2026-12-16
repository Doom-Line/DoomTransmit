"use strict"

;(() => {
  const { $, el, icon, setIcon, api, toast, copyText, store, formatDuration, plural, toMs, channelUrl } = DT

  const REFRESH_MS = 10000
  const TITLE_KEY = "dt-broadcast-title"
  const TITLE_MAX = 80

  const greeting = $("#greeting")
  const usernameLabel = $("#usernameLabel")
  const logoutBtn = $("#logoutBtn")
  const supportNotice = $("#supportNotice")

  const channel = {
    pill: $("#channelPill"),
    dot: $("#channelDot"),
    pillText: $("#channelPillText"),
    viewers: $("#channelViewers"),
    uptimeWrap: $("#channelUptimeWrap"),
    uptime: $("#channelUptime"),
    liveTitle: $("#channelLiveTitle"),
    link: $("#channelLink"),
    copyBtn: $("#copyLinkBtn"),
    copyLabel: $("#copyLinkLabel"),
    shareBtn: $("#shareLinkBtn"),
  }

  const startForm = $("#startForm")
  const titleInput = $("#broadcastTitle")
  const titleHint = $("#titleHint")
  const startIcon = $("#startIcon")
  const startLabel = $("#startLabel")

  const refreshBtn = $("#refreshBtn")
  const list = $("#liveList")
  const loadingEl = $("#liveLoading")
  const emptyEl = $("#liveEmpty")
  const errorEl = $("#liveError")
  const errorText = $("#liveErrorText")
  const retryBtn = $("#retryBtn")
  const announceEl = $("#liveAnnounce")

  const state = {
    username: "",
    channel: null,
    link: "",
    live: false,
    startedAt: null,
    title: "",
  }

  let refreshTimer = null
  let loading = false
  let firstLoad = true
  let lastCount = null

  const canHost = Boolean(navigator.mediaDevices && navigator.mediaDevices.getDisplayMedia)
  supportNotice.hidden = canHost

  function goToLogin() {
    window.location.replace("/login.html?next=%2F")
  }

  /* ---------------- sessão ---------------- */

  async function init() {
    const saved = store.get(TITLE_KEY, "")
    if (typeof saved === "string") titleInput.value = saved.slice(0, TITLE_MAX)

    try {
      const session = await api("/api/session")
      if (!session.authenticated) return goToLogin()
      state.username = session.username || ""
      usernameLabel.textContent = state.username
      greeting.hidden = !state.username
      if (typeof session.channel === "string" && session.channel) {
        state.channel = session.channel
        state.link = channelUrl(session.channel)
        channel.link.value = state.link
        channel.copyBtn.disabled = false
        if (typeof navigator.share === "function") channel.shareBtn.hidden = false
      }
      titleInput.placeholder = state.username ? `Transmissão de ${state.username}` : titleInput.placeholder
    } catch (err) {
      if (err.status === 401) return goToLogin()
    }
    refreshAll()
    refreshTimer = setInterval(refreshAll, REFRESH_MS)
    setInterval(tickUptimes, 1000)
  }

  function refreshAll() {
    loadMyChannel()
    loadLive()
  }

  logoutBtn.addEventListener("click", async () => {
    logoutBtn.disabled = true
    try {
      await api("/api/logout", { method: "POST" })
    } catch {
      /* mesmo com erro, sai da tela */
    }
    window.location.replace("/login.html")
  })

  /* ---------------- seu canal ---------------- */

  function setPill(kind, text) {
    channel.pill.className = `pill${kind === "live" ? " pill--live" : kind === "warn" ? " pill--warn" : ""}`
    channel.dot.className = `dot${kind === "live" ? " dot--live" : kind === "warn" ? " dot--warn" : ""}`
    channel.pillText.textContent = text
  }

  async function loadMyChannel() {
    if (document.hidden) return
    try {
      const info = await api("/api/channels/mine")
      renderMyChannel(info)
    } catch (err) {
      if (err.status === 401) return goToLogin()
      if (err.status === 404) setPill("", "Sem canal")
    }
  }

  function renderMyChannel(info) {
    state.live = Boolean(info.live)
    state.startedAt = state.live ? toMs(info.startedAt) : null
    state.title = typeof info.title === "string" ? info.title : ""
    const viewers = Math.max(0, Number(info.viewerCount) || 0)

    if (state.live) setPill(info.hostOnline === false ? "warn" : "live", info.hostOnline === false ? "Reconectando" : "Ao vivo")
    else setPill("", "Offline")

    const waiting = Math.max(0, Number(info.pendingCount) || 0)
    channel.viewers.textContent = state.live
      ? plural(viewers, "espectador", "espectadores")
      : waiting > 0
        ? `${plural(waiting, "pessoa aguardando", "pessoas aguardando")}`
        : plural(0, "espectador", "espectadores")
    channel.uptimeWrap.hidden = !state.startedAt
    channel.liveTitle.hidden = !state.live
    channel.liveTitle.textContent = state.live ? state.title : ""
    channel.liveTitle.title = state.live ? state.title : ""
    tickUptimes()

    // Ao vivo: o título é mudado no estúdio (vale na hora para quem assiste).
    titleInput.disabled = state.live
    titleHint.textContent = state.live
      ? "Você está ao vivo. Para mudar o título agora, use o estúdio."
      : "Aparece para quem estiver assistindo. Pode ser mudado ao vivo no estúdio."
    startLabel.textContent = state.live ? "Voltar ao estúdio" : "Iniciar transmissão"
    setIcon(startIcon, state.live ? "external" : "zap")
  }

  titleInput.addEventListener("input", () => {
    store.set(TITLE_KEY, titleInput.value.slice(0, TITLE_MAX))
  })

  startForm.addEventListener("submit", (event) => {
    event.preventDefault()
    if (!titleInput.disabled) store.set(TITLE_KEY, titleInput.value.trim().slice(0, TITLE_MAX))
    window.location.href = "/host.html"
  })

  channel.copyBtn.addEventListener("click", async () => {
    if (!state.link) return
    const ok = await copyText(state.link)
    if (!ok) {
      channel.link.select()
      toast("Não foi possível copiar. Selecione o link e copie manualmente.", { type: "error" })
      return
    }
    channel.copyLabel.textContent = "Copiado!"
    setIcon(channel.copyBtn.querySelector(".i"), "check")
    toast("Link copiado! Agora é só enviar.", { type: "success" })
    setTimeout(() => {
      channel.copyLabel.textContent = "Copiar"
      setIcon(channel.copyBtn.querySelector(".i"), "copy")
    }, 1800)
  })

  channel.shareBtn.addEventListener("click", () => {
    if (!state.link || typeof navigator.share !== "function") return
    navigator
      .share({
        title: state.username ? `Canal de ${state.username}` : "DoomTransmit",
        text: "Vem assistir minhas transmissões no DoomTransmit!",
        url: state.link,
      })
      .catch(() => {})
  })

  channel.link.addEventListener("focus", () => channel.link.select())

  /* ---------------- ao vivo agora ---------------- */

  // A lista em si NÃO é região "live" (os tempos mudam a cada segundo); só a
  // quantidade de canais ao vivo é anunciada, e apenas quando muda.
  function announceCount(count) {
    if (lastCount !== null && count !== lastCount) {
      announceEl.textContent =
        count === 0 ? "Ninguém mais está ao vivo." : `${plural(count, "canal ao vivo", "canais ao vivo")}.`
    }
    lastCount = count
  }

  function show(which) {
    loadingEl.hidden = which !== "loading"
    list.hidden = which !== "list"
    emptyEl.hidden = which !== "empty"
    errorEl.hidden = which !== "error"
  }

  async function loadLive() {
    if (loading || document.hidden) return
    loading = true
    if (firstLoad) show("loading")
    try {
      const data = await api("/api/channels/live")
      const channels = Array.isArray(data.channels) ? data.channels : []
      render(channels)
      firstLoad = false
    } catch (err) {
      if (err.status === 401) return goToLogin()
      if (firstLoad) {
        errorText.textContent = err.message || "Não foi possível carregar as transmissões ao vivo."
        show("error")
      }
    } finally {
      loading = false
    }
  }

  function render(channels) {
    const others = channels.filter((c) => c && typeof c.channel === "string" && c.channel !== state.channel)
    announceCount(others.length)
    if (!others.length) {
      list.replaceChildren()
      show("empty")
      return
    }
    others.sort((a, b) => (toMs(b.startedAt) || 0) - (toMs(a.startedAt) || 0))
    list.replaceChildren(...others.map(renderChannel))
    show("list")
    tickUptimes()
  }

  /** Foto do dono; sem foto, o ícone de sempre. */
  function ownerIcon(channelId) {
    const holder = el("span", { className: "room-card__icon" }, [icon("logo")])
    const photo = new Image()
    photo.className = "avatar-img avatar-img--card"
    photo.alt = ""
    photo.onload = () => holder.replaceChildren(photo)
    photo.src = `/api/channels/${encodeURIComponent(channelId)}/avatar`
    return holder
  }

  function renderChannel(item) {
    const owner = typeof item.owner === "string" ? item.owner : item.channel
    const title = (typeof item.title === "string" && item.title.trim()) || `Transmissão de ${owner}`
    const viewers = Math.max(0, Number(item.viewerCount) || 0)
    const startedAt = toMs(item.startedAt)

    const uptime = el("span", { className: "meta" }, [icon("clock")])
    const uptimeText = el("span")
    if (startedAt) {
      uptimeText.dataset.since = String(startedAt)
      uptimeText.textContent = formatDuration(Date.now() - startedAt)
    } else {
      uptimeText.textContent = "-"
    }
    uptime.appendChild(uptimeText)

    const watchBtn = el(
      "a",
      {
        className: "btn btn-primary btn-sm",
        attrs: { href: `/w/${encodeURIComponent(item.channel)}`, "aria-label": `Assistir ${title}` },
      },
      [icon("play"), el("span", { text: "Assistir" })],
    )

    return el("li", { className: "room-card" }, [
      ownerIcon(item.channel),
      el("div", { className: "room-card__main" }, [
        el("h3", { className: "room-card__title", text: title, attrs: { title } }),
        el("div", { className: "room-card__meta" }, [
          el("span", { className: "pill pill--live" }, [el("span", { className: "dot dot--live" }), "Ao vivo"]),
          el("span", { className: "meta" }, [icon("user"), el("span", { text: owner })]),
          el("span", { className: "meta" }, [
            icon("users"),
            el("span", { text: plural(viewers, "espectador", "espectadores") }),
          ]),
          uptime,
        ]),
      ]),
      el("div", { className: "room-card__actions" }, [watchBtn]),
    ])
  }

  function tickUptimes() {
    if (state.startedAt) channel.uptime.textContent = formatDuration(Date.now() - state.startedAt)
    for (const node of list.querySelectorAll("[data-since]")) {
      node.textContent = formatDuration(Date.now() - Number(node.dataset.since))
    }
  }

  refreshBtn.addEventListener("click", () => refreshAll())
  retryBtn.addEventListener("click", () => {
    firstLoad = true
    loadLive()
  })

  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) refreshAll()
  })

  window.addEventListener("pageshow", (event) => {
    if (event.persisted && refreshTimer) refreshAll() // voltou do cache do navegador
  })

  init()
})()
