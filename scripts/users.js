#!/usr/bin/env node
"use strict"

/*
 * Gestão das contas. No servidor:
 *   docker exec -it doomtransmit-app node scripts/users.js <comando>
 */

require("dotenv").config({ quiet: true })

const { loadConfig } = require("../src/config")
const { openUserStore } = require("../src/users")
const { readNewPassword } = require("../src/prompt")

const USAGE = `Comandos:
  list                        lista as contas
  add <usuario> [admin|user]  cria uma conta (pergunta a senha)
  passwd <usuario>            troca a senha
  reset-otp <usuario>         apaga o código: a pessoa cadastra de novo no próximo login
  role <usuario> admin|user   muda o papel
  remove <usuario>            apaga a conta
Depois de "add" ou "remove", reinicie o app: docker compose restart app`

async function main() {
  const [command, username, role] = process.argv.slice(2)
  const users = openUserStore(loadConfig().dataDir)
  if (command === "list") {
    for (const u of users.list()) {
      console.log(`${u.username.padEnd(24)} ${u.role.padEnd(6)} OTP ${u.otp_confirmed ? "ativo" : "pendente"}`)
    }
    return
  }
  if (!username) throw new Error(USAGE)
  if (command === "add") await users.add(username, await readNewPassword(), role || "user")
  else if (command === "passwd") await users.setPassword(username, await readNewPassword())
  else if (command === "reset-otp") users.resetOtp(username)
  else if (command === "role") users.setRole(username, role)
  else if (command === "remove") users.remove(username)
  else throw new Error(USAGE)
  console.log("Feito.")
  if (command === "add" || command === "remove") console.log("Reinicie o app: docker compose restart app")
}

main().catch((error) => {
  console.error(error.message)
  process.exit(1)
})
