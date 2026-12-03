/* SnipTray manual panoramic capture HUD. */

const { invoke } = window.__TAURI__.core;
const { listen } = window.__TAURI__.event;
const hud = document.querySelector(".hud");
const info = document.getElementById("info");
const stopButton = document.getElementById("btn-stop");
const cancelButton = document.getElementById("btn-cancel");

let latestProgress = "Scroll slowly â€” keep overlap between frames";
let warningUntil = 0;
let warningTimer = null;

function renderProgress() {
  if (Date.now() < warningUntil) return;
  info.textContent = latestProgress;
}

listen("panoramic-progress", (event) => {
  const { width, height, frames } = event.payload;
  latestProgress = `Scroll slowly â€¢ ${width} Ã— ${height} px (${frames}f)`;
  renderProgress();
});

listen("panoramic-warning", (event) => {
  const message = event.payload?.message || "Scroll more slowly";
  warningUntil = Date.now() + 2600;
  info.textContent = `âš  ${message}`;
  info.title = message;
  info.classList.add("warn-text");
  hud.classList.add("warn");

  // Distinct styling for the hard limit so the user knows Stop is the only option.
  if (message.includes("Maximum length")) {
    hud.classList.add("limit");
  }

  clearTimeout(warningTimer);
  warningTimer = setTimeout(() => {
    warningUntil = 0;
    info.title = "";
    info.classList.remove("warn-text");
    hud.classList.remove("warn");
    hud.classList.remove("limit");
    info.textContent = latestProgress;
  }, 2600);
});

function stopCapture() {
  if (stopButton.disabled) return;
  stopButton.disabled = true;
  cancelButton.disabled = true;
  const autoCopy = localStorage.getItem("sniptray_auto_copy") !== "0";
  invoke("stop_panoramic_cmd", { autoCopy }).catch((err) => {
    info.textContent = `Stop failed: ${err}`;
    stopButton.disabled = false;
    cancelButton.disabled = false;
  });
}

function cancelCapture() {
  cancelButton.disabled = true;
  stopButton.disabled = true;
  invoke("cancel_panoramic_cmd").catch((err) => {
    info.textContent = `Cancel failed: ${err}`;
    stopButton.disabled = false;
    cancelButton.disabled = false;
  });
}

stopButton.addEventListener("click", stopCapture);
cancelButton.addEventListener("click", cancelCapture);

window.addEventListener("keydown", (e) => {
  if (e.key === "Escape") cancelCapture();
  if (e.key === "Enter") stopCapture();
});

