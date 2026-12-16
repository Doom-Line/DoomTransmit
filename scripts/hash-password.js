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
const { readNewPassword } = require("../src/prompt")

async function main() {
  let password = process.argv[2]
  if (password === undefined) password = await readNewPassword()
  if (!password) throw new Error("senha vazia")
  process.stdout.write(`${await hashPassword(password)}\n`)
}

main().catch((error) => {
  console.error(`Erro: ${error.message}`)
  process.exit(1)
})
