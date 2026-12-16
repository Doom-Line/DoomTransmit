"use strict"

;(() => {
  const { $, el, api, toast, confirmDialog } = DT
  const rows = $("#userRows")
  const dialog = $("#passDialog")
  let me = ""
  let resetting = null

  function fail(err) {
    if (err.status === 401) return window.location.replace("/login.html?next=%2Fadmin.html")
    if (err.status === 403) return window.location.replace("/")
    toast(err.message || "Não foi possível concluir.", { type: "error" })
    return undefined
  }

  async function act(path, options, message) {
    try {
      await api(path, options)
      toast(message, { type: "success" })
      await load()
      return true
    } catch (err) {
      fail(err)
      return false
    }
  }

  const userPath = (user, action = "") => `/api/admin/users/${encodeURIComponent(user.username)}${action}`

  function button(text, onClick, className = "btn btn-secondary btn-sm") {
    const btn = el("button", { className, text, attrs: { type: "button" } })
    btn.addEventListener("click", onClick)
    return btn
  }

  function actions(user) {
    if (user.username === me) return [el("a", { text: "Minha conta", attrs: { href: "/settings.html" } })]
    const nextRole = user.role === "admin" ? "user" : "admin"
    return [
      button("Senha", () => {
        resetting = user
        $("#passTitle").textContent = `Redefinir senha de ${user.username}`
        dialog.showModal()
      }),
      user.otp
        ? button("Resetar OTP", () => act(userPath(user, "/reset-otp"), { method: "POST" }, "OTP removido."))
        : null,
      button(`Tornar ${nextRole}`, async () => {
        const ok = await confirmDialog({
          title: `Tornar ${user.username} ${nextRole}?`,
          message: nextRole === "admin" ? "A conta poderá gerenciar todas as outras." : "",
        })
        if (ok) act(userPath(user, "/role"), { method: "POST", body: { role: nextRole } }, "Papel alterado.")
      }),
      button(
        "Apagar",
        async () => {
          const ok = await confirmDialog({
            title: `Apagar ${user.username}?`,
            message: "A conta, a foto e o canal são removidos. Se estiver ao vivo, a transmissão é encerrada.",
            confirmLabel: "Apagar",
            danger: true,
          })
          if (ok) act(userPath(user), { method: "DELETE" }, "Conta apagada.")
        },
        "btn btn-danger btn-sm",
      ),
    ]
  }

  async function load() {
    const data = await api("/api/admin/users")
    rows.replaceChildren(
      ...data.users.map((user) =>
        el("tr", {}, [
          el("td", {}, [
            el("strong", { text: user.username }),
            user.live ? el("span", { className: "tag tag--accent", text: "ao vivo" }) : null,
            el("div", { className: "subtle", text: `/w/${user.channel}` }),
          ]),
          el("td", { text: user.role }),
          el("td", { text: user.otp ? "ativo" : "não" }),
          el("td", { text: new Date(`${user.createdAt.replace(" ", "T")}Z`).toLocaleDateString("pt-BR") }),
          el("td", {}, [el("div", { className: "row" }, actions(user))]),
        ]),
      ),
    )
  }

  $("#createForm").addEventListener("submit", async (event) => {
    event.preventDefault()
    const form = event.target
    const ok = await act(
      "/api/admin/users",
      {
        method: "POST",
        body: { username: $("#createName").value.trim(), password: $("#createPassword").value, role: $("#createRole").value },
      },
      "Conta criada.",
    )
    if (ok) form.reset()
  })

  $("#resetForm").addEventListener("submit", async (event) => {
    event.preventDefault()
    if (!resetting) return
    const ok = await act(
      userPath(resetting, "/password"),
      { method: "POST", body: { password: $("#resetPassword").value } },
      "Senha redefinida.",
    )
    if (ok) dialog.close()
  })
  $("#resetCancel").addEventListener("click", () => dialog.close())
  dialog.addEventListener("close", () => {
    resetting = null
    $("#resetForm").reset()
  })

  api("/api/session")
    .then((session) => {
      me = session.username
      return load()
    })
    .catch(fail)
})()
