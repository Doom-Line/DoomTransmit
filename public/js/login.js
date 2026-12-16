"use strict"

;(() => {
  const { $, api, setIcon, store, safeNextPath } = DT

  const form = $("#loginForm")
  const usernameInput = $("#username")
  const passwordInput = $("#password")
  const toggleBtn = $("#togglePassword")
  const errorEl = $("#formError")
  const submitBtn = $("#submitBtn")
  const submitLabel = submitBtn.querySelector(".btn__label")
  const otpInput = $("#otp")
  const otpField = $("#otpField")
  const otpSetup = $("#otpSetup")

  /** Segunda etapa: pede o código (e mostra o cadastro no primeiro acesso). */
  function askOtp(data) {
    otpField.hidden = false
    if (data.otpSetup) {
      $("#otpQr").src = data.otpSetup.qr
      $("#otpSecret").textContent = data.otpSetup.secret
      otpSetup.hidden = false
    }
  }

  function resetOtpStep() {
    otpField.hidden = true
    otpSetup.hidden = true
    otpInput.value = ""
  }

  const next = safeNextPath(new URLSearchParams(window.location.search).get("next"))
  let lockTimer = null
  let redirecting = false

  // Já logado? Vai direto.
  api("/api/session", { timeout: 6000 })
    .then((session) => {
      if (session && session.authenticated) {
        redirecting = true
        window.location.replace(next)
      }
    })
    .catch(() => {})

  const lastUser = store.get("dt-last-user", "")
  if (typeof lastUser === "string" && lastUser) {
    usernameInput.value = lastUser
    passwordInput.focus()
  } else {
    usernameInput.focus()
  }

  toggleBtn.addEventListener("click", () => {
    const show = passwordInput.type === "password"
    passwordInput.type = show ? "text" : "password"
    toggleBtn.setAttribute("aria-pressed", String(show))
    toggleBtn.setAttribute("aria-label", show ? "Ocultar senha" : "Mostrar senha")
    setIcon(toggleBtn.querySelector(".i"), show ? "eye-off" : "eye")
    passwordInput.focus()
  })

  function showError(message, field) {
    errorEl.textContent = message || ""
    usernameInput.removeAttribute("aria-invalid")
    passwordInput.removeAttribute("aria-invalid")
    if (field) {
      field.setAttribute("aria-invalid", "true")
      field.focus()
    }
  }

  function setLoading(loading) {
    submitBtn.classList.toggle("is-loading", loading)
    submitBtn.disabled = loading || Boolean(lockTimer)
    submitLabel.textContent = loading ? "Entrando…" : "Entrar"
  }

  function formatWait(seconds) {
    const mins = Math.floor(seconds / 60)
    const secs = seconds % 60
    return mins > 0 ? `${mins} min ${String(secs).padStart(2, "0")} s` : `${secs} s`
  }

  function lockFor(seconds) {
    clearInterval(lockTimer)
    let remaining = Math.max(1, Math.ceil(seconds))
    // A mensagem da região role=alert é escrita UMA vez; a contagem que muda a
    // cada segundo fica só no rótulo do botão (que não é região "live").
    const approx =
      remaining >= 60 ? `${Math.ceil(remaining / 60)} min` : `${remaining} s`
    errorEl.textContent = `Muitas tentativas. Tente novamente em ${approx}.`
    const tick = () => {
      if (remaining <= 0) {
        clearInterval(lockTimer)
        lockTimer = null
        submitBtn.disabled = false
        submitLabel.textContent = "Entrar"
        errorEl.textContent = ""
        return
      }
      submitLabel.textContent = `Aguarde ${formatWait(remaining)}`
      remaining -= 1
    }
    lockTimer = setInterval(tick, 1000)
    submitBtn.disabled = true
    tick()
  }

  form.addEventListener("submit", async (event) => {
    event.preventDefault()
    if (lockTimer || redirecting) return

    const username = usernameInput.value.trim()
    const password = passwordInput.value

    if (!username) return showError("Informe o usuário.", usernameInput)
    if (!password) return showError("Informe a senha.", passwordInput)

    const otp = otpInput.value.replace(/\s+/g, "")
    if (!otpField.hidden && !otp) return showError("Informe o código de 6 números.", otpInput)

    showError("")
    setLoading(true)
    try {
      await api("/api/login", { method: "POST", body: { username, password, otp } })
      store.set("dt-last-user", username)
      redirecting = true
      submitLabel.textContent = "Entrando…"
      window.location.replace(next)
    } catch (err) {
      setLoading(false)
      if (err.status === 429) {
        lockFor(err.retryAfter || 60)
      } else if (err.status === 401 && err.data && err.data.otpRequired) {
        askOtp(err.data)
        showError(err.message, otpInput)
        otpInput.select()
      } else if (err.status === 401) {
        resetOtpStep()
        showError(err.message || "Usuário ou senha inválidos.", passwordInput)
        passwordInput.select()
      } else {
        showError(err.message || "Não foi possível entrar. Tente novamente.")
      }
    }
  })

  // Mudou de conta: o código (e o cadastro mostrado) não vale mais.
  usernameInput.addEventListener("input", resetOtpStep)

  for (const input of [usernameInput, passwordInput, otpInput]) {
    input.addEventListener("input", () => input.removeAttribute("aria-invalid"))
  }
})()
