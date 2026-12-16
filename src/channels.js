"use strict"

/**
 * Canais fixos: cada conta tem exatamente um canal, cujo id é o "slug" do
 * nome de usuário. O link de compartilhamento é sempre /w/<slug>.
 */

const CHANNEL_ID_MAX = 32
const CHANNEL_ID_RE = /^[a-z0-9_-]{1,32}$/i
const FALLBACK_SLUG = "canal"

/**
 * tira acentos; minúsculas; qualquer caractere fora de [a-z0-9_-] vira "-"; colapsa "-"
 * repetidos; tira "-" das pontas; vazio -> "canal". Limitado a 32 caracteres.
 */
function slugify(value) {
  const slug = String(value || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, "-")
    .replace(/-{2,}/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, CHANNEL_ID_MAX)
    .replace(/-+$/g, "")
  return slug || FALLBACK_SLUG
}

/** Forma canônica (minúscula) de um id de canal digitado, ou null se inválido. */
function normalizeChannelId(value) {
  if (typeof value !== "string" || !CHANNEL_ID_RE.test(value)) return null
  return value.toLowerCase()
}

/**
 * Monta o diretório de canais a partir da lista de usuários (na ordem de
 * AUTH_USERS). Colisões recebem "-2", "-3"... de forma determinística.
 */
function buildChannelDirectory(usernames, { warn = console.warn } = {}) {
  /** slug -> username */
  const bySlug = new Map()
  /** username -> slug */
  const byUser = new Map()

  for (const username of usernames) {
    if (typeof username !== "string" || !username || byUser.has(username)) continue
    const base = slugify(username)
    let slug = base
    let n = 1
    while (bySlug.has(slug)) {
      n += 1
      const suffix = `-${n}`
      slug = `${base.slice(0, CHANNEL_ID_MAX - suffix.length)}${suffix}`
    }
    if (slug !== base) {
      warn(`AVISO: o canal "${base}" já pertence a "${bySlug.get(base)}"; a conta "${username}" usará o canal "${slug}".`)
    }
    bySlug.set(slug, username)
    byUser.set(username, slug)
  }

  return {
    /** Canal da conta (ou null). */
    channelOf(username) {
      return byUser.get(username) || null
    },
    /** Dono do canal (aceita maiúsculas) ou null. */
    ownerOf(channelId) {
      const slug = normalizeChannelId(channelId)
      return slug ? bySlug.get(slug) || null : null
    },
    /** Forma canônica de um canal EXISTENTE (ou null). */
    resolve(channelId) {
      const slug = normalizeChannelId(channelId)
      return slug && bySlug.has(slug) ? slug : null
    },
    entries() {
      return Array.from(bySlug, ([channel, owner]) => ({ channel, owner }))
    },
    get size() {
      return bySlug.size
    },
  }
}

/** Diretório que pode ser remontado quando contas são criadas, renomeadas ou apagadas. */
function createChannelDirectory() {
  let current = buildChannelDirectory([])
  return {
    reload(usernames) {
      current = buildChannelDirectory(usernames)
    },
    channelOf: (username) => current.channelOf(username),
    ownerOf: (channelId) => current.ownerOf(channelId),
    resolve: (channelId) => current.resolve(channelId),
    entries: () => current.entries(),
    get size() {
      return current.size
    },
  }
}

function channelPath(slug) {
  return `/w/${slug}`
}

module.exports = {
  CHANNEL_ID_RE,
  CHANNEL_ID_MAX,
  slugify,
  normalizeChannelId,
  buildChannelDirectory,
  createChannelDirectory,
  channelPath,
}
