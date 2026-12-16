"use strict"

// Código de uso único (TOTP, RFC 6238): o mesmo dos apps autenticadores.
const crypto = require("crypto")

const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567"
const STEP_SECONDS = 30
const DIGITS = 6
const WINDOW = 1 // aceita o código anterior e o próximo (relógios um pouco fora)

function base32Encode(buffer) {
  let bits = 0
  let value = 0
  let out = ""
  for (const byte of buffer) {
    value = (value << 8) | byte
    bits += 8
    while (bits >= 5) {
      bits -= 5
      out += ALPHABET[(value >>> bits) & 31]
    }
  }
  if (bits > 0) out += ALPHABET[(value << (5 - bits)) & 31]
  return out
}

function base32Decode(text) {
  let bits = 0
  let value = 0
  const out = []
  for (const char of String(text).toUpperCase()) {
    const index = ALPHABET.indexOf(char)
    if (index === -1) continue
    value = (value << 5) | index
    bits += 5
    if (bits >= 8) {
      bits -= 8
      out.push((value >>> bits) & 255)
    }
  }
  return Buffer.from(out)
}

function generateSecret() {
  return base32Encode(crypto.randomBytes(20))
}

function codeAt(secret, step) {
  const counter = Buffer.alloc(8)
  counter.writeBigUInt64BE(BigInt(step))
  const hmac = crypto.createHmac("sha1", base32Decode(secret)).update(counter).digest()
  const offset = hmac[hmac.length - 1] & 15
  const number = (hmac.readUInt32BE(offset) & 0x7fffffff) % 10 ** DIGITS
  return String(number).padStart(DIGITS, "0")
}

/** Passo de tempo em que o código vale, ou null. */
function matchStep(secret, code, now = Date.now()) {
  const given = String(code || "").replace(/\s+/g, "")
  if (!/^\d{6}$/.test(given)) return null
  const current = Math.floor(now / 1000 / STEP_SECONDS)
  for (let step = current - WINDOW; step <= current + WINDOW; step += 1) {
    if (crypto.timingSafeEqual(Buffer.from(codeAt(secret, step)), Buffer.from(given))) return step
  }
  return null
}

function otpauthUri(username, secret, issuer = "DoomTransmit") {
  const label = `${encodeURIComponent(issuer)}:${encodeURIComponent(username)}`
  return `otpauth://totp/${label}?secret=${secret}&issuer=${encodeURIComponent(issuer)}`
}

module.exports = { generateSecret, codeAt, matchStep, otpauthUri, STEP_SECONDS }
