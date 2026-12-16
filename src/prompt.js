"use strict"

/** Lê uma senha do terminal sem mostrar na tela. */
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
        if (ch === "\r" || ch === "\n" || ch === "\x04") {
          stdin.setRawMode(false)
          stdin.pause()
          stdin.removeListener("data", onData)
          stderr.write("\n")
          resolve(value)
          return
        }
        if (ch === "\x03") {
          stdin.setRawMode(false)
          stderr.write("\n")
          reject(new Error("cancelado"))
          return
        }
        if (ch === "\x7f" || ch === "\b") value = Array.from(value).slice(0, -1).join("")
        else value += ch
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

/** No terminal pergunta duas vezes; com pipe, lê a entrada. */
async function readNewPassword() {
  if (!process.stdin.isTTY) return readStdin()
  const password = await readHidden("Senha: ")
  if (password !== (await readHidden("Confirme a senha: "))) throw new Error("as senhas não conferem")
  return password
}

module.exports = { readNewPassword }
