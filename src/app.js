/* SnipTray Tauri Frontend â€” HTML5 Canvas Annotation Engine & State Manager */

const { invoke } = window.__TAURI__.core;
const { listen } = window.__TAURI__.event;

// ---------------------------------------------------------------------------
// Safe invoke wrapper with timeout & single-flight guard.
// A single hung promise used to dead-lock every toolbar button.
// ---------------------------------------------------------------------------
let _invokeBusy = false;
function invokeSafe(cmd, payload, timeoutMs = 30000) {
  if (_invokeBusy) {
    return Promise.reject(new Error("Another operation is in progress â€” please wait."));
  }
  _invokeBusy = true;
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    _invokeBusy = false;
    setStatus("Operation timed out â€” try again.", "#f43f5e");
  }, timeoutMs);
  return invoke(cmd, payload)
    .then((result) => {
      clearTimeout(timer);
      if (timedOut) return Promise.reject(new Error("Timed out"));
      _invokeBusy = false;
      return result;
    })
    .catch((err) => {
      clearTimeout(timer);
      if (!timedOut) _invokeBusy = false;
      throw err;
    });
}

const SWATCH_COLORS = [
  "#f43f5e", "#f97316", "#facc15", "#22c55e", "#14b8a6",
  "#38bdf8", "#6366f1", "#ec4899", "#f8fafc", "#0f172a",
];

const TOOL_HOTKEYS = {
  a: "arrow", r: "rect", e: "ellipse", l: "line", p: "pen",
  h: "highlight", t: "text", s: "step", b: "blur", c: "crop",
};

const TOOL_NAMES = new Set([
  "arrow", "rect", "ellipse", "line", "pen",
  "highlight", "text", "step", "blur", "crop",
]);
const PREFS_KEY = "sniptray_editor_prefs";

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
const loadingState = document.getElementById("canvas-loading");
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
  statusPill.textContent = `â— ${msg}`;
  statusPill.style.color = color;
  statusPill.title = msg;
}

function loadImage(dataUrl) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = reject;
    img.src = dataUrl;
  });
}

function makeThumbnailDataUrl(source) {
  const width = source.naturalWidth || source.width || 0;
  const height = source.naturalHeight || source.height || 0;
  if (!width || !height) return "";
  const scale = Math.min(320 / width, 200 / height, 1);
  const thumb = document.createElement("canvas");
  thumb.width = Math.max(1, Math.round(width * scale));
  thumb.height = Math.max(1, Math.round(height * scale));
  thumb.getContext("2d").drawImage(source, 0, 0, thumb.width, thumb.height);
  return thumb.toDataURL("image/png");
}

function cloneAnnotations(annotations) {
  if (typeof structuredClone === "function") return structuredClone(annotations);
  return JSON.parse(JSON.stringify(annotations));
}

function snapshotSession(sess) {
  return {
    baseImg: sess.baseImg,
    baseDataUrl: sess.baseDataUrl,
    annotations: cloneAnnotations(sess.annotations),
    nextStep: sess.nextStep,
  };
}

function createSessionFromItem(item) {
  const fullUrl = item.data_url || "";
  const thumbUrl = item.thumbnail_data_url || "";
  return {
    id: item.id,
    title: item.title,
    filepath: item.filepath,
    baseImg: null,
    baseDataUrl: fullUrl,
    displayUrl: thumbUrl || fullUrl,
    width: item.width || 0,
    height: item.height || 0,
    annotations: [],
    undoStack: [],
    redoStack: [],
    nextStep: 1,
    loading: null,
    renderCache: null,
    cacheDirty: true,
  };
}

/// Load the full-resolution image for a session on demand. Recent captures only
/// ship a thumbnail over IPC, so opening a 20-item tray stays fast.
async function ensureSessionImage(sess) {
  if (!sess) throw new Error("No active capture");
  if (sess.baseImg) return sess.baseImg;
  if (!sess.loading) {
    sess.loading = (async () => {
      let dataUrl = sess.baseDataUrl;
      if (!dataUrl && sess.filepath) {
        dataUrl = await invokeSafe("load_capture_cmd", { filepath: sess.filepath });
      }
      if (!dataUrl) throw new Error("Capture image data is unavailable");
      const img = await loadImage(dataUrl);
      sess.baseImg = img;
      // The decoded image is the source of truth from here on. Dropping the
      // base64 payload avoids keeping a second multi-megabyte copy in memory.
      sess.baseDataUrl = "";
      sess.width = img.width;
      sess.height = img.height;
      sess.cacheDirty = true;
      return img;
    })();
  }
  try {
    return await sess.loading;
  } finally {
    sess.loading = null;
  }
}

function pushUndo(sess) {
  sess.undoStack.push(snapshotSession(sess));
  if (sess.undoStack.length > 40) sess.undoStack.shift();
  sess.redoStack = [];
}

function invalidateRender(sess) {
  if (sess) sess.cacheDirty = true;
}

function releaseInactiveCaches() {
  state.sessions.forEach((sess, index) => {
    if (index !== state.activeIndex && sess.renderCache) {
      sess.renderCache = null;
      sess.cacheDirty = true;
    }
  });
}

let renderFrame = 0;
function scheduleRender() {
  if (renderFrame) return;
  renderFrame = requestAnimationFrame(() => {
    renderFrame = 0;
    renderCanvas();
  });
}

let lastDetailsKey = null;
function setDetails(lines) {
  const key = lines.join("\n");
  if (key === lastDetailsKey) return;
  lastDetailsKey = key;
  detailsText.textContent = "";
  lines.forEach((line, index) => {
    if (index > 0) detailsText.appendChild(document.createElement("br"));
    detailsText.appendChild(document.createTextNode(line));
  });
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
  if (!sess || !sess.baseImg) throw new Error("Capture is still loading");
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
    loadingState.classList.add("hidden");
    canvasStage.classList.add("hidden");
    stepCounterLabel.textContent = "Next: #1";
    setDetails(["No capture loaded.", "Use Region or Scroll to start."]);
    return;
  }

  if (!sess.baseImg) {
    emptyState.classList.add("hidden");
    loadingState.classList.remove("hidden");
    canvasStage.classList.add("hidden");
    stepCounterLabel.textContent = `Next: #${sess.nextStep}`;
    setDetails([
      sess.title,
      `${sess.width || 0} Ã— ${sess.height || 0} px`,
      "Loading full-resolution imageâ€¦",
    ]);
    return;
  }

  emptyState.classList.add("hidden");
  loadingState.classList.add("hidden");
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

  if (canvas.width !== iw || canvas.height !== ih) {
    canvas.width = iw;
    canvas.height = ih;
  }
  canvas.style.width = `${Math.round(iw * state.zoom)}px`;
  canvas.style.height = `${Math.round(ih * state.zoom)}px`;
  zoomLabel.textContent = `${Math.round(state.zoom * 100)}%`;

  if (
    !sess.renderCache ||
    sess.renderCache.width !== iw ||
    sess.renderCache.height !== ih
  ) {
    sess.renderCache = document.createElement("canvas");
    sess.renderCache.width = iw;
    sess.renderCache.height = ih;
    sess.cacheDirty = true;
  }
  if (sess.cacheDirty) {
    const rctx = sess.renderCache.getContext("2d");
    rctx.clearRect(0, 0, iw, ih);
    rctx.drawImage(sess.baseImg, 0, 0);
    for (const ann of sess.annotations) {
      drawAnnotation(rctx, ann, sess.baseImg);
    }
    sess.cacheDirty = false;
  }

  ctx.clearRect(0, 0, iw, ih);
  ctx.drawImage(sess.renderCache, 0, 0);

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
  setDetails([
    sess.title,
    `Resolution: ${iw} Ã— ${ih} px`,
    `Annotations: ${sess.annotations.length}`,
  ]);
}

function getCanvasCoords(e) {
  const rect = canvas.getBoundingClientRect();
  const pt = {
    x: (e.clientX - rect.left) / state.zoom,
    y: (e.clientY - rect.top) / state.zoom,
  };
  const sess = activeSession();
  if (!sess || !sess.baseImg) return pt;
  return {
    x: Math.min(Math.max(0, pt.x), sess.baseImg.width),
    y: Math.min(Math.max(0, pt.y), sess.baseImg.height),
  };
}

// ---------------------------------------------------------------------------
// Tray Rendering
// ---------------------------------------------------------------------------
let activationToken = 0;

async function activateSession(index) {
  if (index < 0 || index >= state.sessions.length) return;
  const token = ++activationToken;
  const sess = state.sessions[index];
  state.activeIndex = index;
  state.fitMode = true;
  releaseInactiveCaches();
  renderTray();
  renderCanvas();
  if (!sess.baseImg) setStatus(`Loading ${sess.title}â€¦`, "#7c8ba1");

  try {
    await ensureSessionImage(sess);
    if (token !== activationToken || state.activeIndex !== index) return;
    renderCanvas();
    renderTray();
    setStatus(`Switched to ${sess.title}`);
  } catch (err) {
    if (token !== activationToken) return;
    renderCanvas();
    setStatus(`Load error: ${err}`, "#f43f5e");
  }
}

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
    card.title = `${sess.title} (${sess.width || 0}Ã—${sess.height || 0})`;

    const img = document.createElement("img");
    const previewUrl = sess.displayUrl || sess.baseDataUrl;
    if (previewUrl) img.src = previewUrl;
    img.alt = sess.title;
    card.appendChild(img);

    const rm = document.createElement("button");
    rm.className = "tray-remove";
    rm.textContent = "Ã—";
    rm.title = `Remove ${sess.title}`;
    rm.addEventListener("click", (ev) => {
      ev.stopPropagation();
      removeRecent(idx);
    });
    card.appendChild(rm);

    card.addEventListener("click", () => activateSession(idx));
    trayStrip.appendChild(card);
  });
}

async function removeRecent(index) {
  const oldActive = state.activeIndex;
  const [removed] = state.sessions.splice(index, 1);
  if (!removed) return;

  let deleteError = null;
  if (removed && removed.filepath) {
    try {
      await invokeSafe("remove_recent_cmd", { filepath: removed.filepath });
    } catch (err) {
      deleteError = err;
    }
  }

  if (state.sessions.length === 0) {
    activationToken += 1;
    state.activeIndex = -1;
    state.fitMode = true;
    renderCanvas();
    renderTray();
  } else if (index === oldActive) {
    await activateSession(Math.min(index, state.sessions.length - 1));
  } else {
    state.activeIndex = index < oldActive ? oldActive - 1 : oldActive;
    renderTray();
    const current = activeSession();
    if (index < oldActive && current && !current.baseImg) {
      await activateSession(state.activeIndex);
    }
  }

  setStatus(
    deleteError
      ? `Removed ${removed.title} (file cleanup failed)`
      : `Removed ${removed.title}`,
    "#cbd5e1"
  );
}

async function clearRecent() {
  if (state.sessions.length === 0) {
    setStatus("Recent captures already empty.", "#7c8ba1");
    return;
  }
  if (
    !confirm(
      "Remove all recent captures from the tray? Files in the capture library will be deleted; images opened from other folders are left alone."
    )
  ) {
    return;
  }
  try {
    await invokeSafe("clear_recent_cmd");
  } catch (err) {
    setStatus(`Clear error: ${err}`, "#f43f5e");
    return;
  }
  state.sessions = [];
  activationToken += 1;
  state.activeIndex = -1;
  state.fitMode = true;
  renderCanvas();
  renderTray();
  setStatus("All recent captures cleared.");
}

// ---------------------------------------------------------------------------
// Tools, Color Swatches & Canvas Interactions
// ---------------------------------------------------------------------------
function savePrefs() {
  try {
    localStorage.setItem(
      PREFS_KEY,
      JSON.stringify({
        tool: state.activeTool,
        color: state.activeColor,
        strokeWidth: state.strokeWidth,
      })
    );
  } catch (err) {
    console.warn("Could not persist editor preferences:", err);
  }
}

function loadPrefs() {
  try {
    const raw = localStorage.getItem(PREFS_KEY);
    if (!raw) return;
    const prefs = JSON.parse(raw);
    if (typeof prefs.tool === "string" && TOOL_NAMES.has(prefs.tool)) {
      state.activeTool = prefs.tool;
    }
    if (typeof prefs.color === "string" && /^#[0-9a-f]{6}$/i.test(prefs.color)) {
      state.activeColor = prefs.color;
    }
    const width = Number(prefs.strokeWidth);
    if (Number.isFinite(width)) {
      state.strokeWidth = Math.max(1, Math.min(18, Math.round(width)));
    }
  } catch (err) {
    console.warn("Could not load editor preferences:", err);
  }
}

function selectTool(tool, { persist = true } = {}) {
  state.activeTool = tool;
  document.querySelectorAll(".tool-btn").forEach((b) => {
    b.classList.toggle("active", b.dataset.tool === tool);
  });
  if (persist) savePrefs();
  setStatus(`Tool: ${tool.charAt(0).toUpperCase() + tool.slice(1)}`, "#3b82f6");
}

function selectColor(color, { persist = true } = {}) {
  state.activeColor = color;
  activeColorChip.style.background = color;
  customColorInput.value = color;
  document.querySelectorAll(".swatch").forEach((s) => {
    s.classList.toggle("selected", s.dataset.color.toLowerCase() === color.toLowerCase());
  });
  if (persist) savePrefs();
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
  selectColor(state.activeColor, { persist: false });
}

canvas.addEventListener("mousedown", (e) => {
  const sess = activeSession();
  if (!sess || !sess.baseImg || e.button !== 0) return;
  e.preventDefault();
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
    invalidateRender(sess);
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

function resetDragState() {
  state.isDragging = false;
  state.dragStart = null;
  state.dragCurrent = null;
  state.dragPoints = [];
}

window.addEventListener("mousemove", (e) => {
  if (!state.isDragging) return;
  const coalesced =
    typeof e.getCoalescedEvents === "function" ? e.getCoalescedEvents() : [];
  const samples = coalesced.length > 0 ? coalesced : [e];
  for (const sample of samples) {
    const pt = getCanvasCoords(sample);
    state.dragCurrent = pt;
    if (state.activeTool === "pen" || state.activeTool === "highlight") {
      state.dragPoints.push(pt);
    }
  }
  scheduleRender();
});

window.addEventListener("mouseup", async (e) => {
  if (!state.isDragging) return;
  if (e.button !== 0) {
    resetDragState();
    renderCanvas();
    return;
  }
  state.isDragging = false;
  const sess = activeSession();
  if (!sess || !sess.baseImg || !state.dragStart || !state.dragCurrent) {
    resetDragState();
    return;
  }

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
      sess.width = cw;
      sess.height = ch;
      sess.baseImg = await loadImage(url);
      sess.baseDataUrl = "";
      sess.annotations = [];
      sess.displayUrl = makeThumbnailDataUrl(sess.baseImg) || url;
      invalidateRender(sess);
      state.fitMode = true;
      renderCanvas();
      renderTray();
      setStatus(`Cropped to ${cw}Ã—${ch}`);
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
  invalidateRender(sess);
  renderCanvas();
});

window.addEventListener("blur", () => {
  if (!state.isDragging) return;
  resetDragState();
  renderCanvas();
});

canvas.addEventListener("contextmenu", (e) => e.preventDefault());

// Text Modal handlers
function confirmTextModal() {
  const txt = textModalInput.value.trim();
  textModal.classList.add("hidden");
  const sess = activeSession();
  if (txt && sess && sess.baseImg && pendingTextPoint) {
    pushUndo(sess);
    sess.annotations.push({
      kind: "text",
      color: state.activeColor,
      width: state.strokeWidth,
      start: pendingTextPoint,
      end: pendingTextPoint,
      text: txt,
    });
    invalidateRender(sess);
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
  if (!sess || !sess.baseImg || sess.undoStack.length === 0) return;
  sess.redoStack.push(snapshotSession(sess));
  const prev = sess.undoStack.pop();
  const baseChanged = prev.baseImg !== sess.baseImg;
  sess.baseImg = prev.baseImg;
  sess.baseDataUrl = prev.baseDataUrl;
  if (baseChanged) {
    sess.displayUrl = makeThumbnailDataUrl(sess.baseImg) || sess.displayUrl;
  }
  sess.annotations = prev.annotations;
  sess.nextStep = prev.nextStep;
  sess.width = prev.baseImg.width;
  sess.height = prev.baseImg.height;
  invalidateRender(sess);
  renderCanvas();
  renderTray();
  setStatus("Undid last action");
}

function redo() {
  const sess = activeSession();
  if (!sess || !sess.baseImg || sess.redoStack.length === 0) return;
  sess.undoStack.push(snapshotSession(sess));
  const next = sess.redoStack.pop();
  const baseChanged = next.baseImg !== sess.baseImg;
  sess.baseImg = next.baseImg;
  sess.baseDataUrl = next.baseDataUrl;
  if (baseChanged) {
    sess.displayUrl = makeThumbnailDataUrl(sess.baseImg) || sess.displayUrl;
  }
  sess.annotations = next.annotations;
  sess.nextStep = next.nextStep;
  sess.width = next.baseImg.width;
  sess.height = next.baseImg.height;
  invalidateRender(sess);
  renderCanvas();
  renderTray();
  setStatus("Redid action");
}

async function copyImage() {
  const sess = activeSession();
  if (!sess) return setStatus("Nothing to copy.", "#7c8ba1");
  try {
    await ensureSessionImage(sess);
    const dataUrl = renderSessionToOffscreen(sess).toDataURL("image/png");
    await invokeSafe("copy_image_cmd", { dataUrl });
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
  try {
    await ensureSessionImage(sess);
    const dataUrl = renderSessionToOffscreen(sess).toDataURL("image/png");
    const saved = await invokeSafe("save_image_cmd", {
      dataUrl,
      defaultName: `sniptray_${stamp}.png`,
    });
    if (saved) {
      setStatus(`Saved â†’ ${saved}`);
    } else {
      setStatus("Save cancelled.", "#7c8ba1");
    }
  } catch (err) {
    setStatus(`Save error: ${err}`, "#f43f5e");
  }
}

async function openImage() {
  try {
    const item = await invokeSafe("open_image_cmd");
    if (!item) return;
    await addSessionFromItem(item, `Opened ${item.title}`);
  } catch (err) {
    setStatus(`Open error: ${err}`, "#f43f5e");
  }
}

async function captureFullscreen() {
  try {
    const item = await invokeSafe("capture_fullscreen_cmd", { autoCopy: chkAutoCopy.checked });
    await onCaptureReady(item);
  } catch (err) {
    setStatus(`Capture error: ${err}`, "#f43f5e");
  }
}

async function startOverlay(mode) {
  localStorage.setItem("sniptray_auto_copy", chkAutoCopy.checked ? "1" : "0");
  try {
    await invokeSafe("start_overlay_cmd", { mode });
  } catch (err) {
    setStatus(`Overlay error: ${err}`, "#f43f5e");
  }
}

async function onCaptureReady(item) {
  await addSessionFromItem(
    item,
    chkAutoCopy.checked
      ? `Captured ${item.width}Ã—${item.height} & copied to clipboard`
      : `Captured ${item.width}Ã—${item.height} â†’ saved to tray`
  );
}

async function addSessionFromItem(item, successMessage) {
  const token = ++activationToken;
  const sess = createSessionFromItem(item);
  state.sessions.unshift(sess);
  state.activeIndex = 0;
  state.fitMode = true;
  releaseInactiveCaches();
  renderTray();
  renderCanvas();

  try {
    await ensureSessionImage(sess);
    if (token !== activationToken) return sess;
    renderCanvas();
    renderTray();
    if (successMessage) setStatus(successMessage);
  } catch (err) {
    setStatus(`Load error: ${err}`, "#f43f5e");
  }
  return sess;
}

function adjustZoom(factor) {
  const sess = activeSession();
  if (!sess || !sess.baseImg) return;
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
strokeSlider.addEventListener("change", savePrefs);

document.getElementById("btn-reset-step").addEventListener("click", () => {
  const sess = activeSession();
  if (sess && sess.baseImg) {
    sess.nextStep = 1;
    renderCanvas();
    setStatus("Step counter reset to #1");
  }
});

document.getElementById("btn-clear-annotations").addEventListener("click", () => {
  const sess = activeSession();
  if (!sess || !sess.baseImg || sess.annotations.length === 0) return;
  pushUndo(sess);
  sess.annotations = [];
  sess.nextStep = 1;
  invalidateRender(sess);
  renderCanvas();
  setStatus("Cleared all annotations");
});

document.getElementById("btn-clear-recent").addEventListener("click", clearRecent);

chkAutoCopy.addEventListener("change", () => {
  localStorage.setItem("sniptray_auto_copy", chkAutoCopy.checked ? "1" : "0");
});

viewport.addEventListener("wheel", (e) => {
  if (e.ctrlKey) {
    e.preventDefault();
    adjustZoom(e.deltaY < 0 ? 1.12 : 0.88);
  }
}, { passive: false });

window.addEventListener("resize", () => {
  if (state.fitMode) scheduleRender();
});

window.addEventListener("keydown", (e) => {
  if (!textModal.classList.contains("hidden")) return;
  if (e.key === "Escape" && state.isDragging) {
    e.preventDefault();
    resetDragState();
    renderCanvas();
  } else if (e.ctrlKey && e.key.toLowerCase() === "z") {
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
function setupDragAndDrop() {
  const webviewApi = window.__TAURI__.webview;
  if (!webviewApi || typeof webviewApi.getCurrentWebview !== "function") return;
  const current = webviewApi.getCurrentWebview();
  if (typeof current.onDragDropEvent !== "function") return;

  try {
    Promise.resolve(
      current.onDragDropEvent(async (event) => {
        const payload = event.payload || {};
        if (payload.type === "over" || payload.type === "enter") {
          viewport.classList.add("drag-over");
          return;
        }
        viewport.classList.remove("drag-over");
        if (payload.type !== "drop") return;

        const paths = Array.isArray(payload.paths) ? payload.paths : [];
        if (paths.length === 0) return;
        try {
          setStatus("Opening dropped imageâ€¦", "#7c8ba1");
          const item = await invokeSafe("open_image_path_cmd", { path: paths[0] });
          await addSessionFromItem(item, `Opened ${item.title}`);
        } catch (err) {
          setStatus(`Open error: ${err}`, "#f43f5e");
        }
      })
    ).catch((err) => console.warn("Drag & drop is unavailable:", err));
  } catch (err) {
    console.warn("Drag & drop is unavailable:", err);
  }
}

async function init() {
  loadPrefs();
  chkAutoCopy.checked = localStorage.getItem("sniptray_auto_copy") !== "0";
  buildSwatches();
  selectTool(state.activeTool, { persist: false });
  selectColor(state.activeColor, { persist: false });
  strokeSlider.value = String(state.strokeWidth);
  sizeValue.textContent = `${state.strokeWidth} px`;

  try {
    await listen("capture-ready", (event) => onCaptureReady(event.payload));
    await listen("capture-cancelled", () => setStatus("Capture cancelled.", "#7c8ba1"));
  } catch (err) {
    console.error("Event bridge unavailable:", err);
  }
  setupDragAndDrop();

  try {
    const items = await invokeSafe("list_recent_cmd");
    const existingPaths = new Set(
      state.sessions.map((sess) => sess.filepath).filter(Boolean)
    );
    state.sessions = state.sessions.concat(
      items
        .filter((item) => !existingPaths.has(item.filepath))
        .map((item) => createSessionFromItem(item))
    );
  } catch (err) {
    console.error("Failed loading recent captures:", err);
  }

  if (state.sessions.length > 0) {
    await activateSession(0);
  } else {
    renderCanvas();
    renderTray();
  }
}

init();
