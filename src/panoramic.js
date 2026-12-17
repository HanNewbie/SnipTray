/* SnipTray panoramic capture HUD (manual + adaptive fast auto-scroll inside selected area). */

const { invoke } = window.__TAURI__.core;
const { listen } = window.__TAURI__.event;
const hud = document.querySelector(".hud");
const info = document.getElementById("info");
const speedButton = document.getElementById("btn-speed");
const autoButton = document.getElementById("btn-auto");
const stopButton = document.getElementById("btn-stop");
const cancelButton = document.getElementById("btn-cancel");

const SPEED_KEY = "sniptray_auto_scroll_speed";
let currentSpeed = clampSpeed(Number(localStorage.getItem(SPEED_KEY)) || 2);
let lastMetrics = null;
let autoActive = false;
let warningUntil = 0;
let warningTimer = null;

function clampSpeed(v) {
  return v === 1 || v === 2 || v === 3 ? v : 2;
}

function renderSpeedButton() {
  speedButton.textContent = `${currentSpeed}×`;
  const labels = {
    1: "1× Smooth (best for lazy-loading pages)",
    2: "2× Fast (overlap-governed)",
    3: "3× Turbo (max safe overlap speed)",
  };
  speedButton.title = `Auto-scroll speed: ${labels[currentSpeed]} — click to cycle`;
}

function applySpeed(nextSpeed) {
  currentSpeed = clampSpeed(nextSpeed);
  localStorage.setItem(SPEED_KEY, String(currentSpeed));
  renderSpeedButton();
  invoke("set_panoramic_auto_speed_cmd", { speed: currentSpeed }).catch(() => {});
  renderProgress();
}

function formatProgress() {
  if (!lastMetrics) {
    return autoActive
      ? `Auto-scrolling (${currentSpeed}×)…`
      : "Scroll slowly or click Auto";
  }
  const { width, height, frames } = lastMetrics;
  const prefix = autoActive ? `Auto ${currentSpeed}×` : "Scroll slowly";
  return `${prefix} • ${width} × ${height} px (${frames}f)`;
}

function renderProgress() {
  if (Date.now() < warningUntil) return;
  info.textContent = formatProgress();
}

function setAutoUi(active) {
  autoActive = active;
  autoButton.innerHTML = active
    ? `<svg class="ico" viewBox="0 0 16 16" fill="currentColor"><rect x="3.5" y="3" width="3" height="10" rx="0.8"/><rect x="9.5" y="3" width="3" height="10" rx="0.8"/></svg><span>Pause</span>`
    : `<svg class="ico" viewBox="0 0 16 16" fill="currentColor"><path d="M4.5 3.2l8 4.8-8 4.8V3.2z"/></svg><span>Auto</span>`;
  autoButton.classList.toggle("active", active);
  hud.classList.toggle("auto", active);
  renderProgress();
}

function showStatusMessage(message, isWarn = true, durationMs = 2600) {
  warningUntil = Date.now() + durationMs;
  info.textContent = message;
  info.title = message;
  info.classList.toggle("warn-text", isWarn);
  hud.classList.toggle("warn", isWarn);

  if (message.includes("Maximum length")) {
    hud.classList.add("limit");
  } else {
    hud.classList.remove("limit");
  }

  clearTimeout(warningTimer);
  warningTimer = setTimeout(() => {
    warningUntil = 0;
    info.title = "";
    info.classList.remove("warn-text");
    hud.classList.remove("warn");
    hud.classList.remove("limit");
    renderProgress();
  }, durationMs);
}

listen("panoramic-progress", (event) => {
  const { width, height, frames } = event.payload;
  lastMetrics = { width, height, frames };
  if (frames === 1) {
    speedButton.disabled = false;
    autoButton.disabled = false;
    stopButton.disabled = false;
    cancelButton.disabled = false;
    invoke("set_panoramic_auto_speed_cmd", { speed: currentSpeed }).catch(() => {});
  }
  renderProgress();
});

listen("panoramic-auto-state", (event) => {
  const active = Boolean(event.payload?.active);
  const reason = event.payload?.reason || null;
  if (!active && !reason) {
    speedButton.disabled = false;
    autoButton.disabled = false;
    stopButton.disabled = false;
    cancelButton.disabled = false;
  }
  setAutoUi(active);
  if (!active && reason === "cursor_left") {
    showStatusMessage("Auto paused — pointer left area", false, 2000);
  }
});

listen("panoramic-warning", (event) => {
  const message = event.payload?.message || "Scroll more slowly";
  const isInfo = message.includes("Reached bottom");
  showStatusMessage(message, !isInfo, 2800);
});

function cycleSpeed() {
  if (speedButton.disabled || stopButton.disabled) return;
  const next = currentSpeed === 3 ? 1 : currentSpeed + 1;
  applySpeed(next);
}

function toggleAutoScroll() {
  if (autoButton.disabled || stopButton.disabled) return;
  const next = !autoActive;
  autoButton.disabled = true;
  invoke("set_panoramic_auto_speed_cmd", { speed: currentSpeed }).catch(() => {});
  invoke("set_panoramic_auto_scroll_cmd", { enabled: next })
    .then((enabled) => {
      autoButton.disabled = false;
      setAutoUi(Boolean(enabled));
    })
    .catch((err) => {
      autoButton.disabled = false;
      showStatusMessage(`Auto-scroll failed: ${err}`, true);
    });
}

function stopCapture() {
  if (stopButton.disabled) return;
  speedButton.disabled = true;
  autoButton.disabled = true;
  stopButton.disabled = true;
  cancelButton.disabled = true;
  setAutoUi(false);
  const autoCopy = localStorage.getItem("sniptray_auto_copy") !== "0";
  invoke("stop_panoramic_cmd", { autoCopy }).catch((err) => {
    info.textContent = `Stop failed: ${err}`;
    speedButton.disabled = false;
    autoButton.disabled = false;
    stopButton.disabled = false;
    cancelButton.disabled = false;
  });
}

function cancelCapture() {
  speedButton.disabled = true;
  autoButton.disabled = true;
  cancelButton.disabled = true;
  stopButton.disabled = true;
  setAutoUi(false);
  invoke("cancel_panoramic_cmd").catch((err) => {
    info.textContent = `Cancel failed: ${err}`;
    speedButton.disabled = false;
    autoButton.disabled = false;
    stopButton.disabled = false;
    cancelButton.disabled = false;
  });
}

speedButton.addEventListener("click", cycleSpeed);
autoButton.addEventListener("click", toggleAutoScroll);
stopButton.addEventListener("click", stopCapture);
cancelButton.addEventListener("click", cancelCapture);

window.addEventListener("keydown", (e) => {
  if (e.key === "Escape") cancelCapture();
  if (e.key === "Enter") stopCapture();
  if (e.key === "1" || e.key === "2" || e.key === "3") {
    applySpeed(Number(e.key));
  }
  if (e.key === " ") {
    e.preventDefault();
    toggleAutoScroll();
  }
});

applySpeed(currentSpeed);
