"use strict"

// Lista de reações permitidas. Mantenha IDÊNTICA à lista do front-end (public/js/common.js).
const REACTION_EMOJIS = Object.freeze([
  "\u{1F44D}", // 👍 joinha
  "\u2764\uFE0F", // ❤️ coração
  "\u{1F602}", // 😂 rindo
  "\u{1F62E}", // 😮 surpreso
  "\u{1F525}", // 🔥 fogo
  "\u{1F44F}", // 👏 palmas
  "\u{1F389}", // 🎉 festa
  "\u{1F480}", // 💀 caveira
])

// Caracteres de controle e de formatação invisíveis/bidirecionais.
// eslint-disable-next-line no-control-regex
const UNSAFE_CHARS_RE = /[\u0000-\u001F\u007F-\u009F\u200B\u200C\u200E\u200F\u2028-\u202E\u2060-\u2069\uFEFF]/g
// ZWJ (\u200D) une emojis compostos (família, bandeira arco-íris): só é removido quando está solto.
const STRAY_ZWJ_RE = /(?<![\p{Extended_Pictographic}\p{Emoji_Modifier}\uFE0F])\u200D|\u200D(?!\p{Extended_Pictographic})/gu

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

/** Normaliza texto do usuário: remove caracteres de controle, colapsa espaços. */
function cleanText(value) {
  if (typeof value !== "string") return ""
  return value.normalize("NFC").replace(STRAY_ZWJ_RE, "").replace(UNSAFE_CHARS_RE, " ").replace(/\s+/g, " ").trim()
}

/** Corta em `max` code points (sem quebrar emojis/surrogates). */
function truncate(value, max) {
  const chars = Array.from(value)
  return chars.length > max ? chars.slice(0, max).join("").trim() : value
}

function charLength(value) {
  return Array.from(value).length
}

/** Janela deslizante simples: permite `max` eventos a cada `windowMs`. */
function createRateLimiter(max, windowMs) {
  const hits = []
  return function allow() {
    const now = Date.now()
    while (hits.length && now - hits[0] >= windowMs) hits.shift()
    if (hits.length >= max) return false
    hits.push(now)
    return true
  }
}

module.exports = {
  REACTION_EMOJIS,
  isPlainObject,
  cleanText,
  truncate,
  charLength,
  createRateLimiter,
}
