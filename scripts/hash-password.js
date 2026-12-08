#!/usr/bin/env node
"use strict"

/**
 * Gera um hash scrypt para usar no lugar da senha em texto puro no AUTH_USERS.
 *
 * Uso:
 *   npm run hash-password                 # pergunta a senha (sem mostrar na tela)
 *   npm run hash-password -- 'minhaSenha' # senha como argumento (fica no histórico do shell!)
 *   echo -n 'minhaSenha' | node scripts/hash-password.js
 *
 * Saída: scrypt$<salt>$<hash>  ->  AUTH_USERS='usuario:scrypt$<salt>$<hash>'
 */

const { hashPassword } = require("../src/auth")

function readHidden(prompt) {
  return new Promise((resolve, reject) => {
    const { stdin, stderr } = process
    stderr.write(prompt)
    stdin.setRawMode(true)
    stdin.resume()
    stdin.setEncoding("utf8")
    let value = ""
    const onData = (chunk) => {
      for (const ch of chunk) {
        if (ch === "\r" || ch === "\n" || ch === "\u0004") {
          stdin.setRawMode(false)
          stdin.pause()
          stdin.removeListener("data", onData)
          stderr.write("\n")
          resolve(value)
          return
        }
        if (ch === "\u0003") {
          stdin.setRawMode(false)
          stderr.write("\n")
          reject(new Error("cancelado"))
          return
        }
        if (ch === "\u007f" || ch === "\b") {
          value = Array.from(value).slice(0, -1).join("")
        } else {
          value += ch
        }
      }
    }
    stdin.on("data", onData)
  })
}

function readStdin() {
  return new Promise((resolve, reject) => {
    let data = ""
    process.stdin.setEncoding("utf8")
    process.stdin.on("data", (chunk) => {
      data += chunk
    })
    process.stdin.on("end", () => resolve(data.replace(/\r?\n$/, "")))
    process.stdin.on("error", reject)
  })
}

async function main() {
  let password = process.argv[2]
  if (password === undefined) {
    if (process.stdin.isTTY) {
      password = await readHidden("Senha: ")
      const confirm = await readHidden("Confirme a senha: ")
      if (password !== confirm) throw new Error("as senhas não conferem")
    } else {
      password = await readStdin()
    }
  }
  if (!password) throw new Error("senha vazia")
  process.stdout.write(`${await hashPassword(password)}\n`)
}

main().catch((error) => {
  console.error(`Erro: ${error.message}`)
  process.exit(1)
})
