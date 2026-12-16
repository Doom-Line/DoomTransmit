"use strict"

;(() => {
  const { $, api, toast } = DT
  let account = null

  const goToLogin = () => window.location.replace("/login.html?next=%2Fsettings.html")

  function fail(err) {
    if (err.status === 401) return goToLogin()
    toast(err.message || "Não foi possível concluir.", { type: "error" })
    return undefined
  }

  /** Envia um formulário uma vez por vez e limpa os campos quando dá certo. */
  function onSubmit(id, action) {
    const form = $(id)
    form.addEventListener("submit", async (event) => {
      event.preventDefault()
      const button = form.querySelector("button[type=submit]")
      button.disabled = true
      try {
        if ((await action()) !== false) {
          form.reset()
          await load()
        }
      } catch (err) {
        fail(err)
      } finally {
        button.disabled = false
      }
    })
  }

  function showPhoto(has) {
    $("#photo").hidden = !has
    $("#photoEmpty").hidden = has
    $("#photoRemove").hidden = !has
    if (has) $("#photo").src = `/api/account/avatar?t=${Date.now()}`
  }

  async function load() {
    account = await api("/api/account")
    $("#adminCard").hidden = account.role !== "admin"
    $("#newName").placeholder = account.username
    $("#nameLink").textContent = `${window.location.origin}/w/${account.channel}`
    showPhoto(account.avatar)
    $("#otpStatus").textContent = account.otp
      ? "Ativo: o login pede o código do autenticador."
      : "Desativado: o login pede só a senha."
    $("#otpStartForm").hidden = account.otp
    $("#otpConfirmForm").hidden = true
    $("#otpDisableForm").hidden = !account.otp
  }

  /** Corta o quadrado central, reduz para no máximo 600×600 e envia como JPEG. */
  async function uploadPhoto(file) {
    const bitmap = await createImageBitmap(file)
    const side = Math.min(bitmap.width, bitmap.height)
    const canvas = document.createElement("canvas")
    const size = Math.min(side, 600) // foto menor não é ampliada
    canvas.width = canvas.height = size
    canvas
      .getContext("2d")
      .drawImage(bitmap, (bitmap.width - side) / 2, (bitmap.height - side) / 2, side, side, 0, 0, size, size)
    const blob = await new Promise((resolve) => canvas.toBlob(resolve, "image/jpeg", 0.85))
    const res = await fetch("/api/account/avatar", { method: "PUT", headers: { "Content-Type": "image/jpeg" }, body: blob })
    if (res.status === 401) return goToLogin()
    if (!res.ok) throw new Error("Não foi possível salvar a foto.")
    showPhoto(true)
    toast("Foto atualizada.", { type: "success" })
    return undefined
  }

  $("#photoInput").addEventListener("change", async (event) => {
    const file = event.target.files[0]
    event.target.value = ""
    if (!file) return
    try {
      await uploadPhoto(file)
    } catch (err) {
      toast(err.name === "InvalidStateError" ? "Não consegui ler essa imagem." : err.message, { type: "error" })
    }
  })

  $("#photoRemove").addEventListener("click", async () => {
    try {
      await api("/api/account/avatar", { method: "DELETE" })
      showPhoto(false)
    } catch (err) {
      fail(err)
    }
  })

  onSubmit("#nameForm", async () => {
    await api("/api/account/username", {
      method: "POST",
      body: { username: $("#newName").value.trim(), currentPassword: $("#namePassword").value },
    })
    toast("Nome trocado. Use o novo nome no próximo login.", { type: "success" })
  })

  onSubmit("#passForm", async () => {
    if ($("#passNew").value !== $("#passRepeat").value) {
      toast("As senhas novas não conferem.", { type: "error" })
      return false
    }
    await api("/api/account/password", {
      method: "POST",
      body: { password: $("#passNew").value, currentPassword: $("#passCurrent").value },
    })
    toast("Senha trocada.", { type: "success" })
    return true
  })

  $("#otpStartForm").addEventListener("submit", async (event) => {
    event.preventDefault()
    try {
      const setup = await api("/api/account/otp/setup", {
        method: "POST",
        body: { currentPassword: $("#otpPassword").value },
      })
      event.target.reset()
      event.target.hidden = true
      $("#otpQr").src = setup.qr
      $("#otpSecret").textContent = setup.secret
      $("#otpConfirmForm").hidden = false
      $("#otpConfirmCode").focus()
    } catch (err) {
      fail(err)
    }
  })

  onSubmit("#otpConfirmForm", async () => {
    await api("/api/account/otp/confirm", { method: "POST", body: { otp: $("#otpConfirmCode").value } })
    toast("Autenticador ativado.", { type: "success" })
  })

  onSubmit("#otpDisableForm", async () => {
    await api("/api/account/otp/disable", {
      method: "POST",
      body: { currentPassword: $("#otpOffPassword").value, otp: $("#otpOffCode").value },
    })
    toast("Autenticador desativado.", { type: "success" })
  })

  load().catch(fail)
})()
