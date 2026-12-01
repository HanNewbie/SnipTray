/* SnipTray Tauri Frontend — HTML5 Canvas Annotation Engine & State Manager */

const { invoke } = window.__TAURI__.core;
const { listen } = window.__TAURI__.event;

const SWATCH_COLORS = [
  "#f43f5e", "#f97316", "#facc15", "#22c55e", "#14b8a6",
  "#38bdf8", "#6366f1", "#ec4899", "#f8fafc", "#0f172a",
];

const TOOL_HOTKEYS = {
  a: "arrow", r: "rect", e: "ellipse", l: "line", p: "pen",
  h: "highlight", t: "text", s: "step", b: "blur", c: "crop",
};

const state = {
  sessions: [],
  activeIndex: -1,
  activeTool: "arrow",
  activeColor: "#f43f5e",
  strokeWidth: 4,
  zoom: 1.0,
  fitMode: true,
  isDragging: false,
  dragStart: null,
  dragCurrent: null,
  dragPoints: [],
};

// DOM Elements
const viewport = document.getElementById("canvas-viewport");
const emptyState = document.getElementById("empty-state");
const canvasStage = document.getElementById("canvas-stage");
const canvas = document.getElementById("editor-canvas");
const ctx = canvas.getContext("2d");

const zoomLabel = document.getElementById("zoom-label");
const swatchGrid = document.getElementById("swatch-grid");
const activeColorChip = document.getElementById("active-color-chip");
const customColorInput = document.getElementById("custom-color-input");
const strokeSlider = document.getElementById("stroke-slider");
const sizeValue = document.getElementById("size-value");
const stepCounterLabel = document.getElementById("step-counter-label");
const chkAutoCopy = document.getElementById("chk-auto-copy");
const detailsText = document.getElementById("details-text");
const trayCount = document.getElementById("tray-count");
const trayStrip = document.getElementById("tray-strip");
const statusPill = document.getElementById("status-pill");

const textModal = document.getElementById("text-modal");
const textModalInput = document.getElementById("text-modal-input");
let pendingTextPoint = null;

function activeSession() {
  return state.activeIndex >= 0 && state.activeIndex < state.sessions.length
    ? state.sessions[state.activeIndex]
    : null;
}

function setStatus(msg, color = "#10b981") {
  statusPill.textContent = `● ${msg}`;
  statusPill.style.color = color;
}

function loadImage(dataUrl) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = reject;
    img.src = dataUrl;
  });
}

async function createSessionFromItem(item) {
  const img = await loadImage(item.data_url);
  return {
    id: item.id,
    title: item.title,
    filepath: item.filepath,
    baseImg: img,
    baseDataUrl: item.data_url,
    annotations: [],
    undoStack: [],
    redoStack: [],
    nextStep: 1,
  };
}

function pushUndo(sess) {
  sess.undoStack.push({
    baseImg: sess.baseImg,
    baseDataUrl: sess.baseDataUrl,
    annotations: JSON.parse(JSON.stringify(sess.annotations)),
    nextStep: sess.nextStep,
  });
  if (sess.undoStack.length > 40) sess.undoStack.shift();
  sess.redoStack = [];
}

// ---------------------------------------------------------------------------
// Rendering Engine (Base Image + Annotations + Live Preview)
// ---------------------------------------------------------------------------
function drawAnnotation(c, ann, sourceImg) {
  c.save();
  if (ann.kind === "blur") {
    const x1 = Math.max(0, Math.floor(Math.min(ann.start.x, ann.end.x)));
    const y1 = Math.max(0, Math.floor(Math.min(ann.start.y, ann.end.y)));
    const x2 = Math.min(sourceImg.width, Math.ceil(Math.max(ann.start.x, ann.end.x)));
    const y2 = Math.min(sourceImg.height, Math.ceil(Math.max(ann.start.y, ann.end.y)));
    const w = x2 - x1;
    const h = y2 - y1;
    if (w >= 4 && h >= 4) {
      const block = Math.max(6, ann.width * 3);
      const sw = Math.max(1, Math.floor(w / block));
      const sh = Math.max(1, Math.floor(h / block));
      const tmp = document.createElement("canvas");
      tmp.width = sw;
      tmp.height = sh;
      const tctx = tmp.getContext("2d");
      tctx.drawImage(c.canvas, x1, y1, w, h, 0, 0, sw, sh);
      c.imageSmoothingEnabled = false;
      c.drawImage(tmp, 0, 0, sw, sh, x1, y1, w, h);
      c.imageSmoothingEnabled = true;
    }
    c.restore();
    return;
  }

  c.strokeStyle = ann.color;
  c.fillStyle = ann.color;
  c.lineWidth = Math.max(1, ann.width);
  c.lineCap = "round";
  c.lineJoin = "round";

  if (ann.kind === "rect") {
    const x = Math.min(ann.start.x, ann.end.x);
    const y = Math.min(ann.start.y, ann.end.y);
    const w = Math.abs(ann.end.x - ann.start.x);
    const h = Math.abs(ann.end.y - ann.start.y);
    c.strokeRect(x, y, w, h);
  } else if (ann.kind === "ellipse") {
    const cx = (ann.start.x + ann.end.x) / 2;
    const cy = (ann.start.y + ann.end.y) / 2;
    const rx = Math.abs(ann.end.x - ann.start.x) / 2;
    const ry = Math.abs(ann.end.y - ann.start.y) / 2;
    c.beginPath();
    c.ellipse(cx, cy, Math.max(1, rx), Math.max(1, ry), 0, 0, Math.PI * 2);
    c.stroke();
  } else if (ann.kind === "line") {
    c.beginPath();
    c.moveTo(ann.start.x, ann.start.y);
    c.lineTo(ann.end.x, ann.end.y);
    c.stroke();
  } else if (ann.kind === "arrow") {
    const dx = ann.end.x - ann.start.x;
    const dy = ann.end.y - ann.start.y;
    const len = Math.hypot(dx, dy);
    if (len >= 2) {
      const headLen = Math.max(15, ann.width * 4.2);
      const headHalf = Math.max(8, ann.width * 2.4);
      const ux = dx / len;
      const uy = dy / len;
      const shaftEndX = ann.end.x - ux * (headLen * 0.65);
      const shaftEndY = ann.end.y - uy * (headLen * 0.65);
      c.beginPath();
      c.moveTo(ann.start.x, ann.start.y);
      c.lineTo(shaftEndX, shaftEndY);
      c.stroke();

      const bx = ann.end.x - ux * headLen;
      const by = ann.end.y - uy * headLen;
      const px = -uy * headHalf;
      const py = ux * headHalf;
      c.beginPath();
      c.moveTo(ann.end.x, ann.end.y);
      c.lineTo(bx + px, by + py);
      c.lineTo(bx - px, by - py);
      c.closePath();
      c.fill();
    }
  } else if (ann.kind === "pen" || ann.kind === "highlight") {
    const pts = ann.points && ann.points.length >= 2 ? ann.points : [ann.start, ann.end];
    if (ann.kind === "highlight") {
      c.globalAlpha = 0.4;
      c.lineWidth = Math.max(14, ann.width * 4.2);
    }
    c.beginPath();
    c.moveTo(pts[0].x, pts[0].y);
    for (let i = 1; i < pts.length; i++) c.lineTo(pts[i].x, pts[i].y);
    c.stroke();
  } else if (ann.kind === "text" && ann.text) {
    const fontSize = Math.max(15, ann.width * 5);
    c.font = `700 ${fontSize}px "Segoe UI", sans-serif`;
    c.textBaseline = "top";
    c.shadowColor = "rgba(0,0,0,0.65)";
    c.shadowBlur = 4;
    c.shadowOffsetX = 1;
    c.shadowOffsetY = 2;
    c.fillText(ann.text, ann.start.x, ann.start.y);
  } else if (ann.kind === "step") {
    const r = Math.max(16, 12 + ann.width * 2);
    c.shadowColor = "rgba(0,0,0,0.4)";
    c.shadowBlur = 6;
    c.shadowOffsetY = 2;
    c.beginPath();
    c.arc(ann.start.x, ann.start.y, r + 2, 0, Math.PI * 2);
    c.fillStyle = "#ffffff";
    c.fill();

    c.shadowColor = "transparent";
    c.beginPath();
    c.arc(ann.start.x, ann.start.y, r, 0, Math.PI * 2);
    c.fillStyle = ann.color;
    c.fill();

    c.fillStyle = "#ffffff";
    c.font = `700 ${Math.round(r * 1.05)}px "Segoe UI", sans-serif`;
    c.textAlign = "center";
    c.textBaseline = "middle";
    c.fillText(String(ann.stepNumber), ann.start.x, ann.start.y + 1);
  }
  c.restore();
}

function renderSessionToOffscreen(sess) {
  const off = document.createElement("canvas");
  off.width = sess.baseImg.width;
  off.height = sess.baseImg.height;
  const octx = off.getContext("2d");
  octx.drawImage(sess.baseImg, 0, 0);
  for (const ann of sess.annotations) {
    drawAnnotation(octx, ann, sess.baseImg);
  }
  return off;
}

function renderCanvas() {
  const sess = activeSession();
  if (!sess) {
    emptyState.classList.remove("hidden");
    canvasStage.classList.add("hidden");
    stepCounterLabel.textContent = "Next: #1";
    detailsText.innerHTML = "No capture loaded.<br />Use Region or Scroll to start.";
    return;
  }

  emptyState.classList.add("hidden");
  canvasStage.classList.remove("hidden");

  const iw = sess.baseImg.width;
  const ih = sess.baseImg.height;
  if (state.fitMode) {
    const vw = Math.max(100, viewport.clientWidth - 64);
    const vh = Math.max(100, viewport.clientHeight - 64);
    if (ih > iw * 1.8) {
      state.zoom = Math.min(1.0, vw / iw);
    } else {
      state.zoom = Math.min(1.0, vw / iw, vh / ih);
    }
    state.zoom = Math.max(0.15, state.zoom);
  }

  canvas.width = iw;
  canvas.height = ih;
  canvas.style.width = `${Math.round(iw * state.zoom)}px`;
  canvas.style.height = `${Math.round(ih * state.zoom)}px`;
  zoomLabel.textContent = `${Math.round(state.zoom * 100)}%`;

  ctx.clearRect(0, 0, iw, ih);
  ctx.drawImage(sess.baseImg, 0, 0);
  for (const ann of sess.annotations) {
    drawAnnotation(ctx, ann, sess.baseImg);
  }

  // Live preview while dragging
  if (state.isDragging && state.dragStart && state.dragCurrent) {
    if (state.activeTool === "crop" || state.activeTool === "blur") {
      ctx.save();
      ctx.strokeStyle = state.activeTool === "crop" ? "#facc15" : "#38bdf8";
      ctx.lineWidth = Math.max(2, 2 / state.zoom);
      ctx.setLineDash([6 / state.zoom, 4 / state.zoom]);
      const x = Math.min(state.dragStart.x, state.dragCurrent.x);
      const y = Math.min(state.dragStart.y, state.dragCurrent.y);
      const w = Math.abs(state.dragCurrent.x - state.dragStart.x);
      const h = Math.abs(state.dragCurrent.y - state.dragStart.y);
      ctx.strokeRect(x, y, w, h);
      ctx.restore();
    } else {
      drawAnnotation(
        ctx,
        {
          kind: state.activeTool,
          color: state.activeColor,
          width: state.strokeWidth,
          start: state.dragStart,
          end: state.dragCurrent,
          points: state.dragPoints,
        },
        sess.baseImg
      );
    }
  }

  stepCounterLabel.textContent = `Next: #${sess.nextStep}`;
  detailsText.innerHTML = `${sess.title}<br />Resolution: ${iw} × ${ih} px<br />Annotations: ${sess.annotations.length}`;
}

function getCanvasCoords(e) {
  const rect = canvas.getBoundingClientRect();
  return {
    x: (e.clientX - rect.left) / state.zoom,
    y: (e.clientY - rect.top) / state.zoom,
  };
}

// ---------------------------------------------------------------------------
// Tray Rendering
// ---------------------------------------------------------------------------
function renderTray() {
  trayCount.textContent = `RECENT CAPTURES (${state.sessions.length})`;
  trayStrip.innerHTML = "";
  if (state.sessions.length === 0) {
    trayStrip.innerHTML = `<div class="tray-empty">Recent captures will appear here.</div>`;
    return;
  }

  state.sessions.forEach((sess, idx) => {
    const card = document.createElement("div");
    card.className = `tray-card${idx === state.activeIndex ? " active" : ""}`;
    card.title = `${sess.title} (${sess.baseImg.width}×${sess.baseImg.height})`;

    const img = document.createElement("img");
    img.src = sess.baseDataUrl;
    card.appendChild(img);

    const rm = document.createElement("button");
    rm.className = "tray-remove";
    rm.textContent = "×";
    rm.title = `Remove ${sess.title}`;
    rm.addEventListener("click", (ev) => {
      ev.stopPropagation();
      removeRecent(idx);
    });
    card.appendChild(rm);

    card.addEventListener("click", () => {
      state.activeIndex = idx;
      state.fitMode = true;
      renderCanvas();
      renderTray();
      setStatus(`Switched to ${sess.title}`);
    });
    trayStrip.appendChild(card);
  });
}

async function removeRecent(index) {
  const [removed] = state.sessions.splice(index, 1);
  if (removed && removed.filepath) {
    await invoke("remove_recent_cmd", { filepath: removed.filepath });
  }
  if (state.sessions.length === 0) {
    state.activeIndex = -1;
  } else if (state.activeIndex >= state.sessions.length) {
    state.activeIndex = state.sessions.length - 1;
  }
  state.fitMode = true;
  renderCanvas();
  renderTray();
  setStatus(`Removed ${removed.title}`, "#cbd5e1");
}

async function clearRecent() {
  if (state.sessions.length === 0) {
    setStatus("Recent captures already empty.", "#7c8ba1");
    return;
  }
  if (!confirm("Hapus semua recent screenshot dari tray?")) return;
  await invoke("clear_recent_cmd");
  state.sessions = [];
  state.activeIndex = -1;
  state.fitMode = true;
  renderCanvas();
  renderTray();
  setStatus("All recent captures cleared.");
}

// ---------------------------------------------------------------------------
// Tools, Color Swatches & Canvas Interactions
// ---------------------------------------------------------------------------
function selectTool(tool) {
  state.activeTool = tool;
  document.querySelectorAll(".tool-btn").forEach((b) => {
    b.classList.toggle("active", b.dataset.tool === tool);
  });
  setStatus(`Tool: ${tool.charAt(0).toUpperCase() + tool.slice(1)}`, "#3b82f6");
}

function selectColor(color) {
  state.activeColor = color;
  activeColorChip.style.background = color;
  customColorInput.value = color;
  document.querySelectorAll(".swatch").forEach((s) => {
    s.classList.toggle("selected", s.dataset.color.toLowerCase() === color.toLowerCase());
  });
}

function buildSwatches() {
  SWATCH_COLORS.forEach((col) => {
    const btn = document.createElement("button");
    btn.className = "swatch";
    btn.style.background = col;
    btn.dataset.color = col;
    btn.addEventListener("click", () => selectColor(col));
    swatchGrid.appendChild(btn);
  });
  selectColor(state.activeColor);
}

canvas.addEventListener("mousedown", (e) => {
  const sess = activeSession();
  if (!sess || e.button !== 0) return;
  const pt = getCanvasCoords(e);

  if (state.activeTool === "step") {
    pushUndo(sess);
    sess.annotations.push({
      kind: "step",
      color: state.activeColor,
      width: state.strokeWidth,
      start: pt,
      end: pt,
      stepNumber: sess.nextStep,
    });
    sess.nextStep += 1;
    renderCanvas();
    return;
  }

  if (state.activeTool === "text") {
    pendingTextPoint = pt;
    textModalInput.value = "";
    textModal.classList.remove("hidden");
    setTimeout(() => textModalInput.focus(), 20);
    return;
  }

  state.isDragging = true;
  state.dragStart = pt;
  state.dragCurrent = pt;
  state.dragPoints = [pt];
});

window.addEventListener("mousemove", (e) => {
  if (!state.isDragging) return;
  const pt = getCanvasCoords(e);
  state.dragCurrent = pt;
  if (state.activeTool === "pen" || state.activeTool === "highlight") {
    state.dragPoints.push(pt);
  }
  renderCanvas();
});

window.addEventListener("mouseup", async () => {
  if (!state.isDragging) return;
  state.isDragging = false;
  const sess = activeSession();
  if (!sess || !state.dragStart || !state.dragCurrent) return;

  const start = state.dragStart;
  const end = state.dragCurrent;
  const pts = state.dragPoints;
  state.dragStart = null;
  state.dragCurrent = null;
  state.dragPoints = [];

  if (state.activeTool === "crop") {
    const x1 = Math.max(0, Math.floor(Math.min(start.x, end.x)));
    const y1 = Math.max(0, Math.floor(Math.min(start.y, end.y)));
    const x2 = Math.min(sess.baseImg.width, Math.ceil(Math.max(start.x, end.x)));
    const y2 = Math.min(sess.baseImg.height, Math.ceil(Math.max(start.y, end.y)));
    const cw = x2 - x1;
    const ch = y2 - y1;
    if (cw >= 8 && ch >= 8) {
      pushUndo(sess);
      const flat = renderSessionToOffscreen(sess);
      const cropped = document.createElement("canvas");
      cropped.width = cw;
      cropped.height = ch;
      cropped.getContext("2d").drawImage(flat, x1, y1, cw, ch, 0, 0, cw, ch);
      const url = cropped.toDataURL("image/png");
      sess.baseDataUrl = url;
      sess.baseImg = await loadImage(url);
      sess.annotations = [];
      state.fitMode = true;
      renderCanvas();
      renderTray();
      setStatus(`Cropped to ${cw}×${ch}`);
    } else {
      renderCanvas();
    }
    return;
  }

  if (Math.hypot(end.x - start.x, end.y - start.y) < 3 && pts.length < 3) {
    renderCanvas();
    return;
  }

  pushUndo(sess);
  sess.annotations.push({
    kind: state.activeTool,
    color: state.activeColor,
    width: state.strokeWidth,
    start,
    end,
    points: pts,
  });
  renderCanvas();
});

// Text Modal handlers
function confirmTextModal() {
  const txt = textModalInput.value.trim();
  textModal.classList.add("hidden");
  const sess = activeSession();
  if (txt && sess && pendingTextPoint) {
    pushUndo(sess);
    sess.annotations.push({
      kind: "text",
      color: state.activeColor,
      width: state.strokeWidth,
      start: pendingTextPoint,
      end: pendingTextPoint,
      text: txt,
    });
    renderCanvas();
  }
  pendingTextPoint = null;
}

document.getElementById("text-modal-ok").addEventListener("click", confirmTextModal);
document.getElementById("text-modal-cancel").addEventListener("click", () => {
  textModal.classList.add("hidden");
  pendingTextPoint = null;
});
textModalInput.addEventListener("keydown", (e) => {
  if (e.key === "Enter") confirmTextModal();
  if (e.key === "Escape") {
    textModal.classList.add("hidden");
    pendingTextPoint = null;
  }
});

// ---------------------------------------------------------------------------
// Actions (Capture, Undo/Redo, Copy, Save, Open, Zoom)
// ---------------------------------------------------------------------------
function undo() {
  const sess = activeSession();
  if (!sess || sess.undoStack.length === 0) return;
  sess.redoStack.push({
    baseImg: sess.baseImg,
    baseDataUrl: sess.baseDataUrl,
    annotations: JSON.parse(JSON.stringify(sess.annotations)),
    nextStep: sess.nextStep,
  });
  const prev = sess.undoStack.pop();
  sess.baseImg = prev.baseImg;
  sess.baseDataUrl = prev.baseDataUrl;
  sess.annotations = prev.annotations;
  sess.nextStep = prev.nextStep;
  renderCanvas();
  renderTray();
  setStatus("Undid last action");
}

function redo() {
  const sess = activeSession();
  if (!sess || sess.redoStack.length === 0) return;
  sess.undoStack.push({
    baseImg: sess.baseImg,
    baseDataUrl: sess.baseDataUrl,
    annotations: JSON.parse(JSON.stringify(sess.annotations)),
    nextStep: sess.nextStep,
  });
  const next = sess.redoStack.pop();
  sess.baseImg = next.baseImg;
  sess.baseDataUrl = next.baseDataUrl;
  sess.annotations = next.annotations;
  sess.nextStep = next.nextStep;
  renderCanvas();
  renderTray();
  setStatus("Redid action");
}

async function copyImage() {
  const sess = activeSession();
  if (!sess) return setStatus("Nothing to copy.", "#7c8ba1");
  const dataUrl = renderSessionToOffscreen(sess).toDataURL("image/png");
  try {
    await invoke("copy_image_cmd", { dataUrl });
    setStatus("Copied annotated image to clipboard!");
  } catch (err) {
    setStatus(`Copy error: ${err}`, "#f43f5e");
  }
}

async function saveImage() {
  const sess = activeSession();
  if (!sess) return;
  const now = new Date();
  const pad = (n) => String(n).padStart(2, "0");
  const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}_${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  const dataUrl = renderSessionToOffscreen(sess).toDataURL("image/png");
  try {
    const saved = await invoke("save_image_cmd", {
      dataUrl,
      defaultName: `sniptray_${stamp}.png`,
    });
    if (saved) setStatus(`Saved → ${saved}`);
  } catch (err) {
    setStatus(`Save error: ${err}`, "#f43f5e");
  }
}

async function openImage() {
  try {
    const item = await invoke("open_image_cmd");
    if (!item) return;
    const sess = await createSessionFromItem(item);
    state.sessions.unshift(sess);
    state.activeIndex = 0;
    state.fitMode = true;
    renderCanvas();
    renderTray();
    setStatus(`Opened ${sess.title}`);
  } catch (err) {
    setStatus(`Open error: ${err}`, "#f43f5e");
  }
}

async function captureFullscreen() {
  try {
    const item = await invoke("capture_fullscreen_cmd", { autoCopy: chkAutoCopy.checked });
    await onCaptureReady(item);
  } catch (err) {
    setStatus(`Capture error: ${err}`, "#f43f5e");
  }
}

async function startOverlay(mode) {
  localStorage.setItem("sniptray_auto_copy", chkAutoCopy.checked ? "1" : "0");
  try {
    await invoke("start_overlay_cmd", { mode });
  } catch (err) {
    setStatus(`Overlay error: ${err}`, "#f43f5e");
  }
}

async function onCaptureReady(item) {
  const sess = await createSessionFromItem(item);
  state.sessions.unshift(sess);
  state.activeIndex = 0;
  state.fitMode = true;
  renderCanvas();
  renderTray();
  if (chkAutoCopy.checked) {
    setStatus(`Captured ${item.width}×${item.height} & copied to clipboard`);
  } else {
    setStatus(`Captured ${item.width}×${item.height} → saved to tray`);
  }
}

function adjustZoom(factor) {
  state.fitMode = false;
  state.zoom = Math.max(0.2, Math.min(4.0, state.zoom * factor));
  renderCanvas();
}

// ---------------------------------------------------------------------------
// Wire UI Events & Shortcuts
// ---------------------------------------------------------------------------
document.getElementById("btn-region").addEventListener("click", () => startOverlay("region"));
document.getElementById("empty-region").addEventListener("click", () => startOverlay("region"));
document.getElementById("btn-scroll").addEventListener("click", () => startOverlay("scroll"));
document.getElementById("empty-scroll").addEventListener("click", () => startOverlay("scroll"));
document.getElementById("btn-fullscreen").addEventListener("click", captureFullscreen);
document.getElementById("btn-open").addEventListener("click", openImage);
document.getElementById("btn-copy").addEventListener("click", copyImage);
document.getElementById("btn-save").addEventListener("click", saveImage);
document.getElementById("btn-undo").addEventListener("click", undo);
document.getElementById("btn-redo").addEventListener("click", redo);

document.getElementById("btn-zoom-in").addEventListener("click", () => adjustZoom(1.18));
document.getElementById("btn-zoom-out").addEventListener("click", () => adjustZoom(0.85));
document.getElementById("btn-zoom-fit").addEventListener("click", () => {
  state.fitMode = true;
  renderCanvas();
});

document.querySelectorAll(".tool-btn").forEach((b) => {
  b.addEventListener("click", () => selectTool(b.dataset.tool));
});

customColorInput.addEventListener("input", (e) => selectColor(e.target.value));
strokeSlider.addEventListener("input", (e) => {
  state.strokeWidth = Number(e.target.value);
  sizeValue.textContent = `${state.strokeWidth} px`;
});

document.getElementById("btn-reset-step").addEventListener("click", () => {
  const sess = activeSession();
  if (sess) {
    sess.nextStep = 1;
    renderCanvas();
    setStatus("Step counter reset to #1");
  }
});

document.getElementById("btn-clear-annotations").addEventListener("click", () => {
  const sess = activeSession();
  if (!sess || sess.annotations.length === 0) return;
  pushUndo(sess);
  sess.annotations = [];
  sess.nextStep = 1;
  renderCanvas();
  setStatus("Cleared all annotations");
});

document.getElementById("btn-clear-recent").addEventListener("click", clearRecent);

viewport.addEventListener("wheel", (e) => {
  if (e.ctrlKey) {
    e.preventDefault();
    adjustZoom(e.deltaY < 0 ? 1.12 : 0.88);
  }
}, { passive: false });

window.addEventListener("resize", () => {
  if (state.fitMode) renderCanvas();
});

window.addEventListener("keydown", (e) => {
  if (!textModal.classList.contains("hidden")) return;
  if (e.ctrlKey && e.key.toLowerCase() === "z") {
    e.preventDefault();
    e.shiftKey ? redo() : undo();
  } else if (e.ctrlKey && e.key.toLowerCase() === "y") {
    e.preventDefault();
    redo();
  } else if (e.ctrlKey && e.key.toLowerCase() === "c") {
    e.preventDefault();
    copyImage();
  } else if (e.ctrlKey && e.key.toLowerCase() === "s") {
    e.preventDefault();
    saveImage();
  } else if (e.ctrlKey && e.key.toLowerCase() === "o") {
    e.preventDefault();
    openImage();
  } else if (e.ctrlKey && e.key === "0") {
    e.preventDefault();
    state.fitMode = true;
    renderCanvas();
  } else if (e.ctrlKey && (e.key === "+" || e.key === "=")) {
    e.preventDefault();
    adjustZoom(1.18);
  } else if (e.ctrlKey && e.key === "-") {
    e.preventDefault();
    adjustZoom(0.85);
  } else if (!e.ctrlKey && !e.altKey && !e.metaKey) {
    const tool = TOOL_HOTKEYS[e.key.toLowerCase()];
    if (tool) selectTool(tool);
  }
});

// ---------------------------------------------------------------------------
// Initialize & Listen to Rust Events
// ---------------------------------------------------------------------------
async function init() {
  buildSwatches();
  await listen("capture-ready", (event) => onCaptureReady(event.payload));
  await listen("capture-cancelled", () => setStatus("Capture cancelled.", "#7c8ba1"));

  try {
    const items = await invoke("list_recent_cmd");
    for (const item of items) {
      state.sessions.push(await createSessionFromItem(item));
    }
    if (state.sessions.length > 0) state.activeIndex = 0;
  } catch (err) {
    console.error("Failed loading recent captures:", err);
  }
  renderCanvas();
  renderTray();
}

init();
