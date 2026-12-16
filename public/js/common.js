/*
 * DoomTransmit - utilitários compartilhados entre as páginas.
 * Carregado (defer) antes do script de cada página. Expõe o namespace global DT.
 * Regra de ouro: dados vindos do usuário/servidor entram no DOM só via textContent.
 */
"use strict";

;(function (global) {
  // Id do canal = slug do usuário (canônico em minúsculas; maiúsculas são aceitas na entrada).
  const CHANNEL_ID_RE = /^[a-z0-9_-]{1,32}$/i

  // Lista oficial de reações (deve ser idêntica à do servidor).
  const REACTIONS = Object.freeze([
    "\u{1F44D}", // polegar para cima
    "\u2764\uFE0F", // coração vermelho
    "\u{1F602}", // chorando de rir
    "\u{1F62E}", // boca aberta
    "\u{1F525}", // fogo
    "\u{1F44F}", // aplausos
    "\u{1F389}", // festa
    "\u{1F480}", // caveira
  ])

  const REACTION_LABELS = Object.freeze({
    "\u{1F44D}": "Curtir",
    "\u2764\uFE0F": "Amei",
    "\u{1F602}": "Muito engraçado",
    "\u{1F62E}": "Uau",
    "\u{1F525}": "Fogo",
    "\u{1F44F}": "Aplausos",
    "\u{1F389}": "Festa",
    "\u{1F480}": "Morri",
  })

  /* ------------------------------------------------------------------ */
  /* DOM                                                                 */
  /* ------------------------------------------------------------------ */

  function $(selector, root = document) {
    return root.querySelector(selector)
  }

  function $all(selector, root = document) {
    return Array.from(root.querySelectorAll(selector))
  }

  /**
   * Cria um elemento sem nunca usar innerHTML.
   * opts: { className, text, attrs, dataset, on }
   */
  function el(tag, opts = {}, children = []) {
    const node = document.createElement(tag)
    if (opts.className) node.className = opts.className
    if (opts.text !== undefined && opts.text !== null) {
      node.textContent = String(opts.text)
    }
    if (opts.attrs) {
      for (const [key, value] of Object.entries(opts.attrs)) {
        if (value === false || value === null || value === undefined) continue
        node.setAttribute(key, value === true ? "" : String(value))
      }
    }
    if (opts.dataset) Object.assign(node.dataset, opts.dataset)
    if (opts.on) {
      for (const [event, handler] of Object.entries(opts.on)) {
        node.addEventListener(event, handler)
      }
    }
    for (const child of [].concat(children)) {
      if (child === null || child === undefined || child === false) continue
      node.append(child instanceof Node ? child : String(child))
    }
    return node
  }

  /* ------------------------------------------------------------------ */
  /* Ícones "horizonte de eventos": grade 24, traço 1.75 (via CSS),     */
  /* pontas e junções arredondadas, cantos macios e arcos orbitais.     */
  /* Formato: "p:<path d>", "c:cx,cy,r", "r:x,y,w,h,rx", "l:x1,y1,x2,y2",*/
  /* "pl:<points>", "pg:<points>" (pg = polígono)                        */
  /* ------------------------------------------------------------------ */

  const ICONS = {
    // buraco negro em nanquim: órbita de pincel (afinando nas pontas) atrás,
    // mancha de tinta irregular no centro, a mesma pincelada mais grossa na frente,
    // e dois respingos. Ordem importa para o CSS (.brand-mark / .room-card__icon).
    logo: [
      "p:M2.13 15.59A10.5 3.4 -20 0 1 21.87 8.41A10.5 2.85 -20 0 0 2.13 15.59z",
      "p:M16.49 10.61C16.73 11.44 16.4 12.51 16.12 13.4C15.84 14.29 15.49 15.45 14.79 15.96C14.1 16.48 12.9 16.5 11.94 16.5C10.98 16.5 9.72 16.5 9.03 15.96C8.34 15.43 8.05 14.22 7.8 13.3C7.54 12.38 7.24 11.3 7.5 10.47C7.77 9.63 8.62 8.84 9.38 8.28C10.14 7.72 11.19 7.07 12.07 7.1C12.95 7.13 13.93 7.85 14.67 8.44C15.4 9.02 16.25 9.78 16.49 10.61z",
      "p:M21.87 8.41A10.5 4 -20 0 1 2.13 15.59A10.5 2.2 -20 0 0 21.87 8.41z",
      "c:19.4,4.4,0.9",
      "c:4.4,19.9,0.55",
    ],
    monitor: ["r:2.5,3.5,19,13,3", "p:M8.5 20.5h7", "p:M12 16.5v4"],
    window: ["r:3,4,18,16,3", "p:M3 9h18", "p:M6.5 6.5h.01M9.5 6.5h.01"],
    globe: [
      "c:12,12,9.25",
      "p:M2.75 12h18.5",
      "p:M12 2.75c2.6 2.5 3.9 5.6 3.9 9.25s-1.3 6.75-3.9 9.25c-2.6-2.5-3.9-5.6-3.9-9.25S9.4 5.25 12 2.75z",
    ],
    swap: [
      "p:M4.25 11a7.75 7.75 0 0 1 13.6-4.6l1.65 1.6",
      "p:M19.5 3.75V8h-4.25",
      "p:M19.75 13a7.75 7.75 0 0 1-13.6 4.6L4.5 16",
      "p:M4.5 20.25V16h4.25",
    ],
    sliders: [
      "p:M3.5 7h8.75M17.75 7h2.75",
      "c:15,7,2.5",
      "p:M3.5 17h2.75M11.75 17h8.75",
      "c:9,17,2.5",
    ],
    mic: [
      "r:9,2.75,6,11.5,3",
      "p:M18.5 11a6.5 6.5 0 0 1-13 0",
      "p:M12 17.5v3.75M9 21.25h6",
    ],
    "mic-off": [
      "p:M3 3l18 18",
      "p:M15 9.5V5.75a3 3 0 0 0-5.65-1.4",
      "p:M9 9v2.25a3 3 0 0 0 4.9 2.3",
      "p:M18.5 11a6.5 6.5 0 0 1-.9 3.3",
      "p:M5.5 11a6.5 6.5 0 0 0 10.4 5.2",
      "p:M12 17.5v3.75M9 21.25h6",
    ],
    play: [
      "p:M8 5.1v13.8a1 1 0 0 0 1.53.85l10.6-6.9a1 1 0 0 0 0-1.7L9.53 4.25A1 1 0 0 0 8 5.1z",
    ],
    pause: ["r:6,4.5,4,15,1.5", "r:14,4.5,4,15,1.5"],
    stop: ["r:5.5,5.5,13,13,3"],
    copy: [
      "r:8.75,8.75,12.5,12.5,3",
      "p:M15.25 5.5v-.25a2.5 2.5 0 0 0-2.5-2.5h-7.5a2.5 2.5 0 0 0-2.5 2.5v7.5a2.5 2.5 0 0 0 2.5 2.5h.25",
    ],
    check: ["p:M5 12.5l4.5 4.5L19 7"],
    share: [
      "c:18,5.5,2.75",
      "c:6,12,2.75",
      "c:18,18.5,2.75",
      "p:M8.45 13.3l7.1 3.9",
      "p:M15.55 6.8l-7.1 3.9",
    ],
    users: [
      "c:9,8,3.75",
      "p:M2.75 20a6.25 6.25 0 0 1 12.5 0",
      "p:M15.5 4.4a3.75 3.75 0 0 1 0 7.2",
      "p:M17.5 14.3a6.25 6.25 0 0 1 3.75 5.7",
    ],
    eye: [
      "p:M2.5 12C4.6 7.6 8 5.5 12 5.5s7.4 2.1 9.5 6.5c-2.1 4.4-5.5 6.5-9.5 6.5S4.6 16.4 2.5 12z",
      "c:12,12,3",
    ],
    "eye-off": [
      "p:M3 3l18 18",
      "p:M10.6 5.6a10 10 0 0 1 1.4-.1c4 0 7.4 2.1 9.5 6.5a14 14 0 0 1-2.4 3.5",
      "p:M6.6 6.9C4.9 8 3.5 9.7 2.5 12c2.1 4.4 5.5 6.5 9.5 6.5a9.4 9.4 0 0 0 4.9-1.3",
      "p:M9.9 9.9a3 3 0 0 0 4.2 4.2",
    ],
    volume: [
      "p:M4 9.25h3l4.5-3.75v13L7 14.75H4a1 1 0 0 1-1-1v-3.5a1 1 0 0 1 1-1z",
      "p:M15.5 9a4.25 4.25 0 0 1 0 6",
      "p:M18.5 6a8.5 8.5 0 0 1 0 12",
    ],
    "volume-low": [
      "p:M4 9.25h3l4.5-3.75v13L7 14.75H4a1 1 0 0 1-1-1v-3.5a1 1 0 0 1 1-1z",
      "p:M15.5 9a4.25 4.25 0 0 1 0 6",
    ],
    "volume-x": [
      "p:M4 9.25h3l4.5-3.75v13L7 14.75H4a1 1 0 0 1-1-1v-3.5a1 1 0 0 1 1-1z",
      "p:M16 9.5l5 5M21 9.5l-5 5",
    ],
    maximize: [
      "p:M8.5 3.5H6A2.5 2.5 0 0 0 3.5 6v2.5M20.5 8.5V6A2.5 2.5 0 0 0 18 3.5h-2.5M3.5 15.5V18A2.5 2.5 0 0 0 6 20.5h2.5M15.5 20.5H18a2.5 2.5 0 0 0 2.5-2.5v-2.5",
    ],
    minimize: [
      "p:M8.5 3.5V6A2.5 2.5 0 0 1 6 8.5H3.5M20.5 8.5H18A2.5 2.5 0 0 1 15.5 6V3.5M3.5 15.5H6A2.5 2.5 0 0 1 8.5 18v2.5M15.5 20.5V18a2.5 2.5 0 0 1 2.5-2.5h2.5",
    ],
    pip: ["r:2.5,4.5,19,15,3", "r:12,12,6.5,4.5,1.25"],
    theater: ["r:2.5,6,19,12,3"],
    activity: ["p:M2.5 12h3.5l2.5-6.5 4.5 13 2.5-6.5h6.5"],
    chat: [
      "p:M20.5 11.5c0 4.15-3.8 7.5-8.5 7.5a9.6 9.6 0 0 1-3.35-.6L3.5 20l1.4-4.1a7 7 0 0 1-1.4-4.4C3.5 7.35 7.3 4 12 4s8.5 3.35 8.5 7.5z",
    ],
    send: ["p:M21 3L10.5 13.5", "p:M21 3l-6.5 18-4-7.5-7.5-4L21 3z"],
    x: ["p:M18 6L6 18M6 6l12 12"],
    "user-x": [
      "c:9,8,3.75",
      "p:M2.75 20a6.25 6.25 0 0 1 12.5 0",
      "p:M17 8.5l4.5 4.5M21.5 8.5L17 13",
    ],
    logout: [
      "p:M9.5 20.5H6A2.5 2.5 0 0 1 3.5 18V6A2.5 2.5 0 0 1 6 3.5h3.5",
      "p:M15.5 16.5L20 12l-4.5-4.5",
      "p:M20 12H9.5",
    ],
    plus: ["p:M12 5v14M5 12h14"],
    external: [
      "p:M14.5 3.5h6v6",
      "p:M10.5 13.5l10-10",
      "p:M18.5 13.5V18a2.5 2.5 0 0 1-2.5 2.5H6A2.5 2.5 0 0 1 3.5 18V8A2.5 2.5 0 0 1 6 5.5h4.5",
    ],
    info: ["c:12,12,9.25", "p:M12 16.5v-5", "p:M12 7.75h.01"],
    alert: [
      "p:M10.3 4.2L2.9 17.1A2 2 0 0 0 4.6 20h14.8a2 2 0 0 0 1.7-2.9L13.7 4.2a2 2 0 0 0-3.4 0z",
      "p:M12 9.5v4",
      "p:M12 16.75h.01",
    ],
    "check-circle": ["c:12,12,9.25", "p:M8.25 12.25l2.6 2.6 5-5.5"],
    clock: ["c:12,12,9.25", "p:M12 7v5l3.25 2"],
    refresh: ["p:M20.25 12a8.25 8.25 0 1 1-2.4-5.8l2.4 2.3", "p:M20.25 3.75V8.5H15.5"],
    "arrow-left": ["p:M19.5 12h-15", "p:M11 18.5L4.5 12 11 5.5"],
    "chevron-down": ["p:M6 9.5l6 6 6-6"],
    tv: ["r:2.5,7,19,13.5,3", "p:M16.5 2.75L12 7 7.5 2.75"],
    ban: ["c:12,12,9.25", "p:M5.5 5.5l13 13"],
    link: [
      "p:M10 13.5a4.75 4.75 0 0 0 7.1.5l2.9-2.9a4.75 4.75 0 0 0-6.7-6.7l-1.6 1.6",
      "p:M14 10.5a4.75 4.75 0 0 0-7.1-.5L4 12.9a4.75 4.75 0 0 0 6.7 6.7l1.6-1.6",
    ],
    smile: [
      "c:12,12,9.25",
      "p:M8.25 14.25a4.75 4.75 0 0 0 7.5 0",
      "p:M9 9.5h.01M15 9.5h.01",
    ],
    gamepad: [
      "p:M7.5 6.5h9a5 5 0 0 1 4.9 4.1l.75 4.6a2.9 2.9 0 0 1-5.15 2.3L15 15.5H9l-2 2a2.9 2.9 0 0 1-5.15-2.3l.75-4.6A5 5 0 0 1 7.5 6.5z",
      "p:M7.5 9.5v3.5M5.75 11.25h3.5",
      "p:M15.5 12h.01M18 10h.01",
    ],
    zap: ["p:M13 2.5L4.5 13.5h7l-1 8 8.5-11h-7l1-8z"],
    lock: ["r:4,10.5,16,10.5,3", "p:M7.75 10.5V7.75a4.25 4.25 0 0 1 8.5 0v2.75"],
    user: ["c:12,8,4", "p:M4.5 20.5a7.5 7.5 0 0 1 15 0"],
  }

  const SVG_NS = "http://www.w3.org/2000/svg"
  const FILLED_ICONS = new Set(["play"])

  function icon(name, className = "") {
    const svg = document.createElementNS(SVG_NS, "svg")
    svg.setAttribute("viewBox", "0 0 24 24")
    svg.setAttribute("width", "24")
    svg.setAttribute("height", "24")
    svg.setAttribute("fill", FILLED_ICONS.has(name) ? "currentColor" : "none")
    svg.setAttribute("stroke", "currentColor")
    svg.setAttribute("stroke-width", "2")
    svg.setAttribute("stroke-linecap", "round")
    svg.setAttribute("stroke-linejoin", "round")
    svg.setAttribute("aria-hidden", "true")
    svg.setAttribute("focusable", "false")
    svg.setAttribute("class", `icon${className ? ` ${className}` : ""}`)

    for (const spec of ICONS[name] || ICONS.info) {
      const sep = spec.indexOf(":")
      const kind = spec.slice(0, sep)
      const value = spec.slice(sep + 1)
      let node
      if (kind === "p") {
        node = document.createElementNS(SVG_NS, "path")
        node.setAttribute("d", value)
      } else if (kind === "c") {
        const [cx, cy, r] = value.split(",")
        node = document.createElementNS(SVG_NS, "circle")
        node.setAttribute("cx", cx)
        node.setAttribute("cy", cy)
        node.setAttribute("r", r)
      } else if (kind === "r") {
        const [x, y, w, h, rx] = value.split(",")
        node = document.createElementNS(SVG_NS, "rect")
        node.setAttribute("x", x)
        node.setAttribute("y", y)
        node.setAttribute("width", w)
        node.setAttribute("height", h)
        if (rx) node.setAttribute("rx", rx)
      } else if (kind === "l") {
        const [x1, y1, x2, y2] = value.split(",")
        node = document.createElementNS(SVG_NS, "line")
        node.setAttribute("x1", x1)
        node.setAttribute("y1", y1)
        node.setAttribute("x2", x2)
        node.setAttribute("y2", y2)
      } else if (kind === "pl" || kind === "pg") {
        node = document.createElementNS(SVG_NS, kind === "pl" ? "polyline" : "polygon")
        node.setAttribute("points", value)
      }
      if (node) svg.appendChild(node)
    }
    return svg
  }

  /** Troca (ou coloca) o ícone dentro de um <span class="i" data-icon>. */
  function setIcon(holder, name) {
    if (!holder) return
    holder.dataset.icon = name
    holder.replaceChildren(icon(name))
  }

  function hydrateIcons(root = document) {
    for (const holder of $all("[data-icon]", root)) {
      if (!holder.firstElementChild) setIcon(holder, holder.dataset.icon)
    }
  }

  /* ------------------------------------------------------------------ */
  /* Toasts                                                              */
  /* ------------------------------------------------------------------ */

  let toastRegion = null
  const TOAST_ICONS = {
    info: "info",
    success: "check-circle",
    warning: "alert",
    error: "alert",
  }

  function ensureToastRegion() {
    if (toastRegion && document.body.contains(toastRegion)) return toastRegion
    toastRegion = el("div", {
      className: "toasts",
      attrs: { role: "status", "aria-live": "polite", "aria-relevant": "additions" },
    })
    document.body.appendChild(toastRegion)
    return toastRegion
  }

  /**
   * toast("Mensagem", { type: "info" | "success" | "warning" | "error", duration })
   */
  function toast(message, options = {}) {
    const type = TOAST_ICONS[options.type] ? options.type : "info"
    const duration = Number.isFinite(options.duration)
      ? options.duration
      : type === "error"
        ? 6000
        : 3800
    const region = ensureToastRegion()

    const item = el("div", { className: `toast toast--${type}` }, [
      el("span", { className: "toast__icon" }, [icon(TOAST_ICONS[type])]),
      el("p", { className: "toast__text", text: message }),
    ])
    const close = el("button", {
      className: "toast__close",
      attrs: { type: "button", "aria-label": "Fechar aviso" },
    }, [icon("x")])
    item.appendChild(close)

    let timer = null
    const dismiss = () => {
      clearTimeout(timer)
      if (!item.isConnected) return
      item.classList.add("is-leaving")
      setTimeout(() => item.remove(), 220)
    }
    close.addEventListener("click", dismiss)
    item.addEventListener("mouseenter", () => clearTimeout(timer))
    item.addEventListener("mouseleave", () => {
      timer = setTimeout(dismiss, 1500)
    })

    region.appendChild(item)
    while (region.children.length > 4) region.firstElementChild.remove()
    if (duration > 0) timer = setTimeout(dismiss, duration)
    return dismiss
  }

  /* ------------------------------------------------------------------ */
  /* API                                                                 */
  /* ------------------------------------------------------------------ */

  class ApiError extends Error {
    constructor(message, status, data) {
      super(message)
      this.name = "ApiError"
      this.status = status
      this.data = data
      this.retryAfter = null
    }
  }

  function defaultErrorMessage(status) {
    if (status === 401) return "Sua sessão expirou. Entre novamente."
    if (status === 403) return "Você não tem permissão para isso."
    if (status === 404) return "Recurso não encontrado."
    if (status === 429) return "Muitas tentativas. Aguarde um pouco."
    if (status >= 500) return "O servidor encontrou um erro. Tente novamente."
    return "Não foi possível concluir a ação."
  }

  /** fetch com JSON, timeout e erros tratados (lança ApiError). */
  async function api(path, options = {}) {
    const { method = "GET", body, timeout = 15000 } = options
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeout)
    const headers = { Accept: "application/json" }
    if (body !== undefined) headers["Content-Type"] = "application/json"

    let res
    try {
      res = await fetch(path, {
        method,
        headers,
        body: body !== undefined ? JSON.stringify(body) : undefined,
        credentials: "same-origin",
        cache: "no-store",
        signal: controller.signal,
      })
    } catch (err) {
      clearTimeout(timer)
      throw new ApiError(
        err && err.name === "AbortError"
          ? "O servidor demorou demais para responder. Tente novamente."
          : "Falha de conexão. Verifique sua internet.",
        0,
        null,
      )
    }
    clearTimeout(timer)

    let data = null
    const contentType = res.headers.get("content-type") || ""
    if (contentType.includes("application/json")) {
      try {
        data = await res.json()
      } catch {
        data = null
      }
    }

    if (!res.ok) {
      const message =
        (data && typeof data.error === "string" && data.error) ||
        defaultErrorMessage(res.status)
      const error = new ApiError(message, res.status, data)
      const retry = Number(
        (data && data.retryAfter) || res.headers.get("Retry-After"),
      )
      error.retryAfter = Number.isFinite(retry) && retry > 0 ? Math.ceil(retry) : null
      throw error
    }
    return data || {}
  }

  /** Emite um evento Socket.IO com ack + timeout. Nunca rejeita. */
  function emitAck(socket, event, payload, timeout = 8000) {
    return new Promise((resolve) => {
      if (!socket) {
        resolve({ ok: false, error: "Sem conexão com o servidor." })
        return
      }
      socket.timeout(timeout).emit(event, payload, (err, response) => {
        if (err) {
          resolve({
            ok: false,
            timeout: true,
            error: "O servidor não respondeu. Tente novamente.",
          })
        } else if (response && typeof response === "object") {
          resolve(response)
        } else {
          resolve({ ok: false, error: "Resposta inválida do servidor." })
        }
      })
    })
  }

  /* ------------------------------------------------------------------ */
  /* Formatação                                                          */
  /* ------------------------------------------------------------------ */

  function toMs(value) {
    if (value === null || value === undefined || value === "") return null
    const ms = typeof value === "number" ? value : new Date(value).getTime()
    return Number.isFinite(ms) ? ms : null
  }

  function formatDuration(ms) {
    const total = Math.max(0, Math.floor((Number(ms) || 0) / 1000))
    const hours = Math.floor(total / 3600)
    const minutes = Math.floor((total % 3600) / 60)
    const seconds = total % 60
    const pad = (n) => String(n).padStart(2, "0")
    return hours > 0
      ? `${hours}:${pad(minutes)}:${pad(seconds)}`
      : `${pad(minutes)}:${pad(seconds)}`
  }

  function formatBitrate(bps) {
    if (!Number.isFinite(bps) || bps <= 0) return "0 kbps"
    if (bps >= 1e6) {
      return `${(bps / 1e6).toLocaleString("pt-BR", { maximumFractionDigits: 1 })} Mbps`
    }
    return `${Math.round(bps / 1e3).toLocaleString("pt-BR")} kbps`
  }

  function formatClock(ts) {
    const ms = toMs(ts)
    if (ms === null) return ""
    return new Date(ms).toLocaleTimeString("pt-BR", {
      hour: "2-digit",
      minute: "2-digit",
    })
  }

  function plural(n, singular, pluralForm) {
    return `${n} ${n === 1 ? singular : pluralForm}`
  }

  /* ------------------------------------------------------------------ */
  /* Diversos                                                            */
  /* ------------------------------------------------------------------ */

  function isValidChannelId(id) {
    return typeof id === "string" && CHANNEL_ID_RE.test(id)
  }

  /** Canal do link /w/<canal> (forma canônica, minúscula). Retorna null se inválido. */
  function getChannelFromLocation(loc = window.location) {
    const match = loc.pathname.match(/^\/w\/([^/]+)\/?$/)
    if (!match) return null
    let id = null
    try {
      id = decodeURIComponent(match[1])
    } catch {
      id = null
    }
    return isValidChannelId(id) ? id.toLowerCase() : null
  }

  /** Link completo de um canal: <origem>/w/<canal>. */
  function channelUrl(channel) {
    return `${window.location.origin}/w/${encodeURIComponent(String(channel || "").toLowerCase())}`
  }

  /**
   * URL do servidor de mídia (LiveKit). Vazio = mesma origem do site: o Caddy
   * encaminha /rtc para o LiveKit, então basta trocar http(s) por ws(s).
   */
  function mediaServerUrl(url) {
    if (typeof url === "string" && /^wss?:\/\//i.test(url)) return url
    const scheme = window.location.protocol === "https:" ? "wss:" : "ws:"
    return `${scheme}//${window.location.host}`
  }

  async function copyText(text) {
    try {
      if (navigator.clipboard && window.isSecureContext) {
        await navigator.clipboard.writeText(text)
        return true
      }
    } catch {
      /* cai no fallback */
    }
    try {
      const area = el("textarea", {
        className: "sr-only",
        attrs: { readonly: true, "aria-hidden": "true" },
      })
      area.value = text
      document.body.appendChild(area)
      area.select()
      const ok = document.execCommand("copy")
      area.remove()
      return ok
    } catch {
      return false
    }
  }

  const store = {
    get(key, fallback = null) {
      try {
        const raw = localStorage.getItem(key)
        return raw === null ? fallback : JSON.parse(raw)
      } catch {
        return fallback
      }
    },
    set(key, value) {
      try {
        localStorage.setItem(key, JSON.stringify(value))
      } catch {
        /* armazenamento indisponível: ignora */
      }
    },
  }

  /** Só permite caminhos do mesmo site (evita open redirect). */
  function safeNextPath(raw, fallback = "/") {
    if (typeof raw !== "string" || !raw.startsWith("/") || raw.startsWith("//") || raw.includes("\\")) {
      return fallback
    }
    try {
      const url = new URL(raw, window.location.origin)
      if (url.origin !== window.location.origin) return fallback
      if (url.pathname === "/login.html") return fallback
      return url.pathname + url.search + url.hash
    } catch {
      return fallback
    }
  }

  function sanitizeName(raw) {
    return String(raw || "")
      // ZWJ (\u200D) solto sai; entre emojis fica (mesma regra do servidor).
      .replace(/(?<![\p{Extended_Pictographic}\p{Emoji_Modifier}\uFE0F])\u200D|\u200D(?!\p{Extended_Pictographic})/gu, "")
      .replace(/[\u0000-\u001F\u007F-\u009F\u200B\u200C\u200E\u200F\u2028-\u202E\u2066-\u2069]/g, "")
      .trim()
      .slice(0, 32)
      .trim()
  }

  function initials(name) {
    const clean = sanitizeName(name)
    return clean ? Array.from(clean)[0].toUpperCase() : "?"
  }

  /** Matiz estável (0-359) para colorir nomes/avatars. */
  function hueFor(text) {
    let hash = 0
    for (const ch of String(text)) hash = (hash * 31 + ch.codePointAt(0)) >>> 0
    return hash % 360
  }

  function isTypingTarget(target) {
    if (!target || !(target instanceof Element)) return false
    if (target.isContentEditable) return true
    return ["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName)
  }

  /* ------------------------------------------------------------------ */
  /* Diálogo de confirmação (<dialog>)                                   */
  /* ------------------------------------------------------------------ */

  function confirmDialog(options = {}) {
    const {
      title = "Tem certeza?",
      message = "",
      confirmLabel = "Confirmar",
      cancelLabel = "Cancelar",
      danger = false,
    } = options

    if (typeof HTMLDialogElement !== "function") {
      return Promise.resolve(window.confirm(`${title}\n\n${message}`))
    }

    return new Promise((resolve) => {
      const titleId = `dlg-${Math.random().toString(36).slice(2)}`
      const cancelBtn = el("button", {
        className: "btn btn-secondary",
        text: cancelLabel,
        attrs: { type: "button", value: "cancel" },
      })
      const confirmBtn = el("button", {
        className: `btn ${danger ? "btn-danger" : "btn-primary"}`,
        text: confirmLabel,
        attrs: { type: "button", value: "confirm" },
      })
      const dialog = el("dialog", {
        className: "modal",
        attrs: { "aria-labelledby": titleId },
      }, [
        el("div", { className: "modal__body" }, [
          el("h2", { className: "modal__title", text: title, attrs: { id: titleId } }),
          message ? el("p", { className: "modal__text", text: message }) : null,
        ]),
        el("div", { className: "modal__actions" }, [cancelBtn, confirmBtn]),
      ])

      let result = false
      cancelBtn.addEventListener("click", () => dialog.close())
      confirmBtn.addEventListener("click", () => {
        result = true
        dialog.close()
      })
      dialog.addEventListener("click", (event) => {
        if (event.target === dialog) dialog.close() // clique no fundo
      })
      dialog.addEventListener("close", () => {
        dialog.remove()
        resolve(result)
      })
      document.body.appendChild(dialog)
      dialog.showModal()
      ;(danger ? cancelBtn : confirmBtn).focus()
    })
  }

  /* ------------------------------------------------------------------ */
  /* Reações flutuantes                                                  */
  /* ------------------------------------------------------------------ */

  function floatReaction(layer, emoji, name) {
    if (!layer || !REACTIONS.includes(emoji)) return
    while (layer.childElementCount >= 40) layer.firstElementChild.remove()
    const bubble = el("span", { className: "reaction-float" }, [
      el("span", { className: "reaction-float__emoji", text: emoji }),
      name ? el("span", { className: "reaction-float__name", text: sanitizeName(name) }) : null,
    ])
    bubble.style.setProperty("--x", `${8 + Math.random() * 84}%`)
    bubble.style.setProperty("--drift", `${Math.round((Math.random() - 0.5) * 80)}px`)
    bubble.style.setProperty("--dur", `${(2.6 + Math.random() * 1.2).toFixed(2)}s`)
    bubble.addEventListener("animationend", () => bubble.remove())
    setTimeout(() => bubble.remove(), 6000)
    layer.appendChild(bubble)
  }

  function buildReactionBar(container, onPick) {
    container.replaceChildren()
    for (const emoji of REACTIONS) {
      const btn = el("button", {
        className: "reaction-btn",
        text: emoji,
        attrs: {
          type: "button",
          "aria-label": `Reagir: ${REACTION_LABELS[emoji] || emoji}`,
          title: REACTION_LABELS[emoji] || "",
        },
      })
      btn.addEventListener("click", () => {
        btn.classList.remove("is-pop")
        void btn.offsetWidth // reinicia a animação
        btn.classList.add("is-pop")
        onPick(emoji)
      })
      container.appendChild(btn)
    }
  }

  /* ------------------------------------------------------------------ */
  /* Chat compartilhado (transmissor e espectador)                       */
  /* ------------------------------------------------------------------ */

  /**
   * createChat({ log, form, input, counter, empty, send(text) -> Promise<{ok,error}>, onMessage })
   */
  function createChat(opts) {
    const { log, form, input, counter, empty, send, onMessage } = opts
    const seen = new Set()
    let enabled = false
    const submitBtn = form ? form.querySelector("button[type=submit]") : null

    function isNearBottom() {
      return log.scrollHeight - log.scrollTop - log.clientHeight < 80
    }

    function render(msg) {
      const role = msg.role === "host" ? "host" : "viewer"
      const name = sanitizeName(msg.name) || "Espectador"
      const header = el("div", { className: "chat-msg__meta" }, [
        el("span", { className: "chat-msg__name", text: name }),
        role === "host" ? el("span", { className: "tag tag--accent", text: "Transmissor" }) : null,
        el("time", {
          className: "chat-msg__time",
          text: formatClock(msg.ts),
          attrs: { datetime: toMs(msg.ts) ? new Date(toMs(msg.ts)).toISOString() : null },
        }),
      ])
      const item = el("li", { className: `chat-msg chat-msg--${role}` }, [
        header,
        el("p", { className: "chat-msg__text", text: String(msg.text || "") }),
      ])
      if (role === "viewer") {
        header.firstElementChild.style.setProperty("--name-hue", String(hueFor(name)))
      }
      return item
    }

    function updateEmpty() {
      if (empty) empty.hidden = log.childElementCount > 0
    }

    function add(msg, { silent = false } = {}) {
      if (!msg || typeof msg.text !== "string") return
      const key = msg.id !== undefined && msg.id !== null ? String(msg.id) : null
      if (key) {
        if (seen.has(key)) return
        seen.add(key)
      }
      const stick = isNearBottom()
      log.appendChild(render(msg))
      while (log.childElementCount > 200) log.firstElementChild.remove()
      updateEmpty()
      if (stick || silent) log.scrollTop = log.scrollHeight
      if (!silent && onMessage) onMessage(msg)
    }

    function setHistory(list) {
      log.replaceChildren()
      seen.clear()
      if (Array.isArray(list)) for (const msg of list) add(msg, { silent: true })
      updateEmpty()
      log.scrollTop = log.scrollHeight
    }

    function updateCounter() {
      if (!counter) return
      const len = input.value.length
      counter.textContent = len > 400 ? `${len}/500` : ""
    }

    function setEnabled(value) {
      enabled = Boolean(value)
      input.disabled = !enabled
      if (submitBtn) submitBtn.disabled = !enabled
      input.placeholder = enabled ? "Envie uma mensagem…" : "Chat indisponível"
    }

    if (form) {
      input.addEventListener("input", updateCounter)
      form.addEventListener("submit", async (event) => {
        event.preventDefault()
        if (!enabled) return
        const text = input.value.trim()
        if (!text) return
        if (text.length > 500) {
          toast("A mensagem pode ter no máximo 500 caracteres.", { type: "warning" })
          return
        }
        if (submitBtn) submitBtn.disabled = true
        const res = await send(text)
        if (submitBtn) submitBtn.disabled = !enabled
        if (res && res.ok) {
          input.value = ""
          updateCounter()
        } else {
          toast((res && res.error) || "Não foi possível enviar a mensagem.", { type: "error" })
        }
        if (enabled) input.focus()
      })
    }

    setEnabled(false)
    updateEmpty()
    return { add, setHistory, setEnabled }
  }

  /* ------------------------------------------------------------------ */

  global.DT = Object.freeze({
    CHANNEL_ID_RE,
    REACTIONS,
    REACTION_LABELS,
    $,
    $all,
    el,
    icon,
    setIcon,
    hydrateIcons,
    toast,
    api,
    ApiError,
    emitAck,
    toMs,
    formatDuration,
    formatBitrate,
    formatClock,
    plural,
    isValidChannelId,
    getChannelFromLocation,
    channelUrl,
    mediaServerUrl,
    copyText,
    store,
    safeNextPath,
    sanitizeName,
    initials,
    hueFor,
    isTypingTarget,
    confirmDialog,
    floatReaction,
    buildReactionBar,
    createChat,
  })

  // Scripts são "defer": o DOM já está pronto aqui.
  hydrateIcons()

  // Botão de configurações: mostra a foto da conta, se houver.
  const accountIcon = document.querySelector("#accountBtn .i")
  if (accountIcon) {
    const photo = new Image()
    photo.className = "avatar-img"
    photo.alt = ""
    photo.onload = () => accountIcon.replaceWith(photo)
    photo.src = "/api/account/avatar"
  }
})(window)
