/* SnipTray Quick Capture tray widget. */

const { invoke } = window.__TAURI__.core;
const { getCurrentWindow } = window.__TAURI__.window;

const MODE_LABELS = {
  region: "Region Mode",
  scroll: "Scroll Mode",
  fullscreen: "Fullscreen Mode",
};

document.getElementById("titlebar").addEventListener("mousedown", (e) => {
  if (e.button !== 0 || e.target.closest("button")) return;
  Promise.resolve(getCurrentWindow().startDragging()).catch((err) =>
    console.warn("Window drag unavailable:", err)
  );
});

let selectedMode = localStorage.getItem("sniptray_quick_mode") || "region";
if (!Object.prototype.hasOwnProperty.call(MODE_LABELS, selectedMode)) {
  selectedMode = "region";
}

const chkPreview = document.getElementById("chk-preview");
const chkCopy = document.getElementById("chk-copy");
const btnCapture = document.getElementById("btn-capture");
const captureSub = document.getElementById("capture-sub");

let selectedDelay = Number(localStorage.getItem("sniptray_capture_delay")) || 0;
if (![0, 3, 5].includes(selectedDelay)) selectedDelay = 0;

function syncDelayUI() {
  document.querySelectorAll(".delay-pill").forEach((btn) => {
    btn.classList.toggle("active", Number(btn.dataset.delay) === selectedDelay);
  });
}
syncDelayUI();

document.querySelectorAll(".delay-pill").forEach((btn) => {
  btn.addEventListener("click", () => {
    selectedDelay = Number(btn.dataset.delay) || 0;
    localStorage.setItem("sniptray_capture_delay", String(selectedDelay));
    syncDelayUI();
  });
});

chkPreview.checked = localStorage.getItem("sniptray_preview_editor") !== "0";
chkCopy.checked = localStorage.getItem("sniptray_auto_copy") !== "0";

function syncModeUI() {
  document.querySelectorAll(".mode-btn").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.mode === selectedMode);
  });
  captureSub.textContent = MODE_LABELS[selectedMode] || "Region Mode";
}
syncModeUI();

document.querySelectorAll(".mode-btn").forEach((btn) => {
  btn.addEventListener("click", () => {
    selectedMode = btn.dataset.mode;
    localStorage.setItem("sniptray_quick_mode", selectedMode);
    syncModeUI();
  });
});

chkPreview.addEventListener("change", () => {
  localStorage.setItem("sniptray_preview_editor", chkPreview.checked ? "1" : "0");
});
chkCopy.addEventListener("change", () => {
  localStorage.setItem("sniptray_auto_copy", chkCopy.checked ? "1" : "0");
});

document.getElementById("btn-hide").addEventListener("click", () => invoke("hide_tray_widget_cmd"));
document.getElementById("btn-close").addEventListener("click", () => invoke("hide_tray_widget_cmd"));
document.getElementById("btn-editor").addEventListener("click", () => invoke("open_editor_cmd"));
document.getElementById("btn-quit").addEventListener("click", () => invoke("quit_app_cmd"));

btnCapture.addEventListener("click", async () => {
  btnCapture.disabled = true;
  const label = MODE_LABELS[selectedMode] || "Region Mode";
  captureSub.textContent = selectedDelay > 0 ? `Waiting ${selectedDelay}s…` : "Capturing…";
  try {
    await invoke("quick_capture_cmd", {
      mode: selectedMode,
      autoCopy: chkCopy.checked,
      previewInEditor: chkPreview.checked,
      delaySecs: selectedDelay,
    });
    captureSub.textContent = label;
  } catch (err) {
    captureSub.textContent = `Error: ${err}`;
    setTimeout(() => {
      captureSub.textContent = label;
    }, 3000);
  } finally {
    btnCapture.disabled = false;
  }
});

window.addEventListener("keydown", (e) => {
  if (e.key === "Escape") invoke("hide_tray_widget_cmd");
  if (e.key === "Enter" && e.target === document.body) btnCapture.click();
});