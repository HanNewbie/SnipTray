/* SnipTray Tauri Frontend — HTML5 Canvas Annotation Engine & State Manager */

const { invoke } = window.__TAURI__.core;
const { listen } = window.__TAURI__.event;

// ---------------------------------------------------------------------------
// Safe invoke wrapper with timeout & single-flight guard.
// A single hung promise used to dead-lock every toolbar button.
// ---------------------------------------------------------------------------
let _invokeBusy = false;
function invokeSafe(cmd, payload, timeoutMs = 30000) {
  if (_invokeBusy) {
    return Promise.reject(new Error("Another operation is in progress — please wait."));
  }
  _invokeBusy = true;
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    _invokeBusy = false;
    setStatus("Operation timed out — try again.", "#f43f5e");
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

function invokeBinary(cmd, bytes, headers = {}, timeoutMs = 30000) {
  if (_invokeBusy) {
    return Promise.reject(new Error("Another operation is in progress — please wait."));
  }
  _invokeBusy = true;
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    _invokeBusy = false;
    setStatus("Operation timed out — try again.", "#f43f5e");
  }, timeoutMs);
  return invoke(cmd, bytes, { headers })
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
  v: "select", a: "arrow", r: "rect", e: "ellipse", l: "line", p: "pen",
  h: "highlight", t: "text", k: "callout", s: "step", b: "blur", c: "crop",
};

const TOOL_NAMES = new Set([
  "select", "arrow", "rect", "ellipse", "line", "pen",
  "highlight", "text", "callout", "step", "blur", "crop",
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
  beautifyFrame: localStorage.getItem("sniptray_beautify_frame") === "1",
  delaySecs: [0, 3, 5].includes(Number(localStorage.getItem("sniptray_capture_delay")))
    ? Number(localStorage.getItem("sniptray_capture_delay"))
    : 0,
  defaultFormat: "png",
  maxRecent: 20,
  ocrMode: localStorage.getItem("sniptray_ocr_mode") === "box" ? "box" : "image",
  ocrLiveActive: false,
  ocrHoverLine: -1,
  ocrHoverWord: null,
  ocrSelectedText: "",
  ocrFlashBoxes: [],
  ocrFlashUntil: 0,
  selectedIndex: -1,
  activeHandle: null,
  resizeBox: null,
  isDragging: false,
  dragStart: null,
  dragCurrent: null,
  dragPoints: [],
  moveLast: null,
  dragMoved: false,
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
const chkBeautify = document.getElementById("chk-beautify");
const btnDeleteAnn = document.getElementById("btn-delete-ann");
const btnResetCrop = document.getElementById("btn-reset-crop");
const btnClearAnnotations = document.getElementById("btn-clear-annotations");
const btnClearRecent = document.getElementById("btn-clear-recent");
const btnUndo = document.getElementById("btn-undo");
const btnRedo = document.getElementById("btn-redo");
const btnSave = document.getElementById("btn-save");
const chkAutoCopy = document.getElementById("chk-auto-copy");
const detailsText = document.getElementById("details-text");
const trayCount = document.getElementById("tray-count");
const trayStrip = document.getElementById("tray-strip");
const statusPill = document.getElementById("status-pill");

const textModal = document.getElementById("text-modal");
const textModalTitle = document.getElementById("text-modal-title");
const textModalInput = document.getElementById("text-modal-input");
let pendingTextAction = null; // { mode: "add-text"|"add-callout"|"edit", start, end, index }

const ocrModal = document.getElementById("ocr-modal");
const ocrTextarea = document.getElementById("ocr-textarea");
const ocrMeta = document.getElementById("ocr-meta");
const btnOcr = document.getElementById("btn-ocr");
const ocrModeImageBtn = document.getElementById("ocr-mode-image");
const ocrModeBoxBtn = document.getElementById("ocr-mode-box");
const ocrLiveBar = document.getElementById("ocr-live-bar");
const ocrLiveCopySel = document.getElementById("ocr-live-copy-sel");
const ocrSelCopyPop = document.getElementById("ocr-sel-copy-pop");
const ocrTextLayer = document.getElementById("ocr-text-layer");

const settingsModal = document.getElementById("settings-modal");
const setHkEnabled = document.getElementById("set-hk-enabled");
const setHkRegion = document.getElementById("set-hk-region");
const setHkScroll = document.getElementById("set-hk-scroll");
const setHkFullscreen = document.getElementById("set-hk-fullscreen");
const setFormat = document.getElementById("set-format");
const setMaxRecent = document.getElementById("set-max-recent");

function activeSession() {
  return state.activeIndex >= 0 && state.activeIndex < state.sessions.length
    ? state.sessions[state.activeIndex]
    : null;
}

function setStatus(msg, color = "#10b981") {
  statusPill.textContent = `● ${msg}`;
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

function getSessionViewRect(sess) {
  if (!sess || !sess.baseImg) {
    return { x: 0, y: 0, w: sess ? sess.width || 1 : 1, h: sess ? sess.height || 1 : 1 };
  }
  if (sess.cropRect) return sess.cropRect;
  return { x: 0, y: 0, w: sess.baseImg.width, h: sess.baseImg.height };
}

function makeSessionThumbnail(sess) {
  if (!sess || !sess.baseImg) return "";
  const vr = getSessionViewRect(sess);
  if (!vr.w || !vr.h) return "";
  const scale = Math.min(320 / vr.w, 200 / vr.h, 1);
  const thumb = document.createElement("canvas");
  thumb.width = Math.max(1, Math.round(vr.w * scale));
  thumb.height = Math.max(1, Math.round(vr.h * scale));
  thumb
    .getContext("2d")
    .drawImage(sess.baseImg, vr.x, vr.y, vr.w, vr.h, 0, 0, thumb.width, thumb.height);
  return thumb.toDataURL("image/png");
}

function snapshotSession(sess) {
  return {
    baseImg: sess.baseImg,
    baseDataUrl: sess.baseDataUrl,
    cropRect: sess.cropRect ? { ...sess.cropRect } : null,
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
    cropRect: null,
    ocrLayout: null,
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
      let img = null;
      if (sess.baseDataUrl) {
        img = await loadImage(sess.baseDataUrl);
      } else if (sess.filepath) {
        try {
          const raw = await invokeSafe("load_capture_bytes_cmd", { filepath: sess.filepath });
          const blobUrl = URL.createObjectURL(new Blob([raw], { type: "image/png" }));
          try {
            img = await loadImage(blobUrl);
          } finally {
            URL.revokeObjectURL(blobUrl);
          }
        } catch (_) {
          const dataUrl = await invokeSafe("load_capture_cmd", { filepath: sess.filepath });
          img = await loadImage(dataUrl);
        }
      }
      if (!img) throw new Error("Capture image data is unavailable");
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
function measureCalloutBox(ann) {
  const text = ann.text || "Note";
  const fontSize = Math.max(13, Math.round(10 + ann.width * 2.2));
  ctx.save();
  ctx.font = `600 ${fontSize}px "Segoe UI Variable Text", "Segoe UI", sans-serif`;
  const tw = Math.max(28, ctx.measureText(text).width);
  ctx.restore();
  const px = Math.round(10 + ann.width * 0.6);
  const py = Math.round(6 + ann.width * 0.4);
  const bw = tw + px * 2;
  const bh = fontSize + py * 2;
  return {
    fontSize,
    bw,
    bh,
    bx: ann.end.x - bw / 2,
    by: ann.end.y - bh / 2,
  };
}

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
      tctx.drawImage(sourceImg, x1, y1, w, h, 0, 0, sw, sh);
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
    c.font = `700 ${fontSize}px "Segoe UI Variable Text", "Segoe UI", sans-serif`;
    c.textBaseline = "top";
    c.shadowColor = "rgba(0,0,0,0.65)";
    c.shadowBlur = 4;
    c.shadowOffsetX = 1;
    c.shadowOffsetY = 2;
    c.fillText(ann.text, ann.start.x, ann.start.y);
  } else if (ann.kind === "callout") {
    const label = ann.text || "Callout";
    const { fontSize, bw, bh, bx, by } = measureCalloutBox({ ...ann, text: label });
    const dx = ann.start.x - ann.end.x;
    const dy = ann.start.y - ann.end.y;
    const dist = Math.hypot(dx, dy);
    const borderW = Math.max(2, Math.round(ann.width * 0.55));

    c.shadowColor = "rgba(0,0,0,0.45)";
    c.shadowBlur = 10;
    c.shadowOffsetY = 3;

    if (dist > 8) {
      const px = (-dy / dist) * Math.min(11, Math.max(6, bh * 0.24));
      const py = (dx / dist) * Math.min(11, Math.max(6, bh * 0.24));
      c.beginPath();
      c.moveTo(ann.end.x + px, ann.end.y + py);
      c.lineTo(ann.start.x, ann.start.y);
      c.lineTo(ann.end.x - px, ann.end.y - py);
      c.closePath();
      c.fillStyle = "#111318";
      c.fill();
      c.shadowColor = "transparent";
      c.lineWidth = borderW;
      c.strokeStyle = ann.color;
      c.stroke();
    }

    drawRoundedRectPath(c, bx, by, bw, bh, 7);
    c.fillStyle = "#111318";
    c.fill();
    c.shadowColor = "transparent";
    c.lineWidth = borderW;
    c.strokeStyle = ann.color;
    c.stroke();

    c.fillStyle = "#f8fafc";
    c.font = `600 ${fontSize}px "Segoe UI Variable Text", "Segoe UI", sans-serif`;
    c.textAlign = "center";
    c.textBaseline = "middle";
    c.fillText(label, ann.end.x, ann.end.y + 0.5);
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
    c.font = `700 ${Math.round(r * 1.05)}px "Segoe UI Variable Text", "Segoe UI", sans-serif`;
    c.textAlign = "center";
    c.textBaseline = "middle";
    c.fillText(String(ann.stepNumber), ann.start.x, ann.start.y + 1);
  }
  c.restore();
}

function getBeautifyPadding(iw, ih) {
  if (!state.beautifyFrame) return 0;
  return Math.round(Math.min(48, Math.max(20, Math.min(iw, ih) * 0.05)));
}

function getAnnotationBounds(ann) {
  if (ann.kind === "step") {
    const r = Math.max(16, 12 + ann.width * 2) + 3;
    return { x1: ann.start.x - r, y1: ann.start.y - r, x2: ann.start.x + r, y2: ann.start.y + r };
  }
  if (ann.kind === "callout") {
    const { bw, bh, bx, by } = measureCalloutBox(ann);
    return {
      x1: Math.min(ann.start.x, bx),
      y1: Math.min(ann.start.y, by),
      x2: Math.max(ann.start.x, bx + bw),
      y2: Math.max(ann.start.y, by + bh),
    };
  }
  if (ann.kind === "text" && ann.text) {
    const fontSize = Math.max(15, ann.width * 5);
    ctx.save();
    ctx.font = `700 ${fontSize}px "Segoe UI Variable Text", "Segoe UI", sans-serif`;
    const estW = Math.max(24, ctx.measureText(ann.text).width);
    ctx.restore();
    const estH = fontSize * 1.25;
    return { x1: ann.start.x, y1: ann.start.y, x2: ann.start.x + estW, y2: ann.start.y + estH };
  }
  if ((ann.kind === "pen" || ann.kind === "highlight") && ann.points && ann.points.length > 0) {
    let x1 = Infinity, y1 = Infinity, x2 = -Infinity, y2 = -Infinity;
    for (const p of ann.points) {
      if (p.x < x1) x1 = p.x;
      if (p.y < y1) y1 = p.y;
      if (p.x > x2) x2 = p.x;
      if (p.y > y2) y2 = p.y;
    }
    const pad = ann.kind === "highlight" ? Math.max(7, ann.width * 2.1) : Math.max(4, ann.width / 2);
    return { x1: x1 - pad, y1: y1 - pad, x2: x2 + pad, y2: y2 + pad };
  }
  const pad = Math.max(4, ann.width / 2);
  return {
    x1: Math.min(ann.start.x, ann.end.x) - pad,
    y1: Math.min(ann.start.y, ann.end.y) - pad,
    x2: Math.max(ann.start.x, ann.end.x) + pad,
    y2: Math.max(ann.start.y, ann.end.y) + pad,
  };
}

function getAnnotationHandles(ann) {
  if (ann.kind === "arrow" || ann.kind === "line" || ann.kind === "callout") {
    return [
      { id: "start", x: ann.start.x, y: ann.start.y, round: true },
      { id: "end", x: ann.end.x, y: ann.end.y, round: true },
    ];
  }
  if (ann.kind === "rect" || ann.kind === "ellipse" || ann.kind === "blur") {
    const x1 = Math.min(ann.start.x, ann.end.x);
    const y1 = Math.min(ann.start.y, ann.end.y);
    const x2 = Math.max(ann.start.x, ann.end.x);
    const y2 = Math.max(ann.start.y, ann.end.y);
    return [
      { id: "nw", x: x1, y: y1, round: false },
      { id: "ne", x: x2, y: y1, round: false },
      { id: "sw", x: x1, y: y2, round: false },
      { id: "se", x: x2, y: y2, round: false },
    ];
  }
  if (ann.kind === "step" || ann.kind === "text") {
    const b = getAnnotationBounds(ann);
    return [{ id: "scale", x: b.x2 + 2, y: b.y2 + 2, round: true }];
  }
  return [];
}

function findHandleAt(ann, pt) {
  const hitR = Math.max(8, 9 / state.zoom);
  const handles = getAnnotationHandles(ann);
  for (const h of handles) {
    if (Math.hypot(pt.x - h.x, pt.y - h.y) <= hitR) return h.id;
  }
  return null;
}

function applyHandleDrag(ann, handleId, pt) {
  if (handleId === "start") {
    ann.start = { x: pt.x, y: pt.y };
  } else if (handleId === "end") {
    ann.end = { x: pt.x, y: pt.y };
  } else if (state.resizeBox && ["nw", "ne", "sw", "se"].includes(handleId)) {
    const box = state.resizeBox;
    if (handleId.includes("w")) box.x1 = pt.x;
    if (handleId.includes("e")) box.x2 = pt.x;
    if (handleId.includes("n")) box.y1 = pt.y;
    if (handleId.includes("s")) box.y2 = pt.y;
    ann.start = { x: box.x1, y: box.y1 };
    ann.end = { x: box.x2, y: box.y2 };
  } else if (handleId === "scale") {
    const dist = Math.hypot(pt.x - ann.start.x, pt.y - ann.start.y);
    const nextW = ann.kind === "step"
      ? Math.round((dist - 12) / 2)
      : Math.round(dist / 16);
    ann.width = Math.max(1, Math.min(18, nextW));
  }
}

function distToSegment(px, py, x1, y1, x2, y2) {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const lenSq = dx * dx + dy * dy;
  if (lenSq === 0) return Math.hypot(px - x1, py - y1);
  const t = Math.max(0, Math.min(1, ((px - x1) * dx + (py - y1) * dy) / lenSq));
  return Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy));
}

function hitTestAnnotation(ann, pt) {
  const tol = Math.max(8, ann.width + 6);
  if (ann.kind === "line" || ann.kind === "arrow") {
    return distToSegment(pt.x, pt.y, ann.start.x, ann.start.y, ann.end.x, ann.end.y) <= tol;
  }
  if ((ann.kind === "pen" || ann.kind === "highlight") && ann.points && ann.points.length >= 2) {
    const pathTol = ann.kind === "highlight" ? Math.max(12, ann.width * 2.2) : tol;
    for (let i = 1; i < ann.points.length; i++) {
      if (
        distToSegment(
          pt.x, pt.y,
          ann.points[i - 1].x, ann.points[i - 1].y,
          ann.points[i].x, ann.points[i].y
        ) <= pathTol
      ) {
        return true;
      }
    }
    return false;
  }
  if (ann.kind === "callout") {
    const { bw, bh, bx, by } = measureCalloutBox(ann);
    const inBox = pt.x >= bx - 4 && pt.x <= bx + bw + 4 && pt.y >= by - 4 && pt.y <= by + bh + 4;
    const onTail = distToSegment(pt.x, pt.y, ann.start.x, ann.start.y, ann.end.x, ann.end.y) <= tol;
    return inBox || onTail;
  }
  const b = getAnnotationBounds(ann);
  return pt.x >= b.x1 - 5 && pt.x <= b.x2 + 5 && pt.y >= b.y1 - 5 && pt.y <= b.y2 + 5;
}

function findAnnotationAt(sess, pt) {
  for (let i = sess.annotations.length - 1; i >= 0; i--) {
    if (hitTestAnnotation(sess.annotations[i], pt)) return i;
  }
  return -1;
}

function moveAnnotation(ann, dx, dy) {
  ann.start = { x: ann.start.x + dx, y: ann.start.y + dy };
  ann.end = { x: ann.end.x + dx, y: ann.end.y + dy };
  if (Array.isArray(ann.points)) {
    ann.points = ann.points.map((p) => ({ x: p.x + dx, y: p.y + dy }));
  }
}

function syncDeleteButton() {
  const sess = activeSession();
  const hasImg = Boolean(sess && sess.baseImg);
  const valid =
    hasImg &&
    state.selectedIndex >= 0 &&
    state.selectedIndex < sess.annotations.length;
  if (!valid) state.selectedIndex = -1;
  btnDeleteAnn.disabled = !valid;
  if (btnResetCrop) {
    btnResetCrop.disabled = !(hasImg && sess.cropRect);
  }
  if (btnClearAnnotations) {
    btnClearAnnotations.disabled = !(hasImg && sess.annotations.length > 0);
  }
  if (btnUndo) btnUndo.disabled = !(hasImg && sess.undoStack.length > 0);
  if (btnRedo) btnRedo.disabled = !(hasImg && sess.redoStack.length > 0);
  if (btnCopyTop) btnCopyTop.disabled = !hasImg;
  if (btnSave) btnSave.disabled = !hasImg;
  if (btnOcr) btnOcr.disabled = !hasImg;
  if (btnClearRecent) btnClearRecent.disabled = state.sessions.length === 0;
}

function deleteSelectedAnnotation() {
  const sess = activeSession();
  if (!sess || !sess.baseImg) return false;
  if (state.selectedIndex < 0 || state.selectedIndex >= sess.annotations.length) return false;
  pushUndo(sess);
  sess.annotations.splice(state.selectedIndex, 1);
  state.selectedIndex = -1;
  invalidateRender(sess);
  renderCanvas();
  setStatus("Deleted selected annotation");
  return true;
}

function drawRoundedRectPath(c, x, y, w, h, r) {
  const rr = Math.min(r, w / 2, h / 2);
  c.beginPath();
  c.moveTo(x + rr, y);
  c.arcTo(x + w, y, x + w, y + h, rr);
  c.arcTo(x + w, y + h, x, y + h, rr);
  c.arcTo(x, y + h, x, y, rr);
  c.arcTo(x, y, x + w, y, rr);
  c.closePath();
}

function drawFramedComposite(targetCtx, sourceCanvas, iw, ih, pad) {
  const outW = iw + pad * 2;
  const outH = ih + pad * 2;
  const grad = targetCtx.createLinearGradient(0, 0, outW, outH);
  grad.addColorStop(0, "#1c2029");
  grad.addColorStop(1, "#101218");
  targetCtx.fillStyle = grad;
  targetCtx.fillRect(0, 0, outW, outH);

  const radius = Math.min(12, Math.max(6, Math.round(pad * 0.3)));
  targetCtx.save();
  targetCtx.shadowColor = "rgba(0, 0, 0, 0.55)";
  targetCtx.shadowBlur = Math.max(16, Math.round(pad * 0.85));
  targetCtx.shadowOffsetY = Math.max(4, Math.round(pad * 0.25));
  drawRoundedRectPath(targetCtx, pad, pad, iw, ih, radius);
  targetCtx.fillStyle = "#000000";
  targetCtx.fill();
  targetCtx.restore();

  targetCtx.save();
  drawRoundedRectPath(targetCtx, pad, pad, iw, ih, radius);
  targetCtx.clip();
  targetCtx.drawImage(sourceCanvas, pad, pad);
  targetCtx.restore();

  targetCtx.save();
  drawRoundedRectPath(targetCtx, pad, pad, iw, ih, radius);
  targetCtx.strokeStyle = "rgba(255, 255, 255, 0.14)";
  targetCtx.lineWidth = 1;
  targetCtx.stroke();
  targetCtx.restore();
}

function renderSessionToOffscreen(sess, { includeBeautify = true } = {}) {
  if (!sess || !sess.baseImg) throw new Error("Capture is still loading");
  const vr = getSessionViewRect(sess);
  const iw = vr.w;
  const ih = vr.h;
  const baseOff = document.createElement("canvas");
  baseOff.width = iw;
  baseOff.height = ih;
  const octx = baseOff.getContext("2d");
  octx.save();
  octx.translate(-vr.x, -vr.y);
  octx.drawImage(sess.baseImg, 0, 0);
  for (const ann of sess.annotations) {
    drawAnnotation(octx, ann, sess.baseImg);
  }
  octx.restore();

  const pad = includeBeautify ? getBeautifyPadding(iw, ih) : 0;
  if (pad === 0) return baseOff;

  const framed = document.createElement("canvas");
  framed.width = iw + pad * 2;
  framed.height = ih + pad * 2;
  drawFramedComposite(framed.getContext("2d"), baseOff, iw, ih, pad);
  return framed;
}

function renderCanvas() {
  const sess = activeSession();
  if (!sess) {
    clearOcrTextLayer();
    emptyState.classList.remove("hidden");
    loadingState.classList.add("hidden");
    canvasStage.classList.add("hidden");
    stepCounterLabel.textContent = "Next: #1";
    syncDeleteButton();
    setDetails(["No capture loaded.", "Use Region or Scroll to start."]);
    return;
  }

  if (!sess.baseImg) {
    clearOcrTextLayer();
    emptyState.classList.add("hidden");
    loadingState.classList.remove("hidden");
    canvasStage.classList.add("hidden");
    stepCounterLabel.textContent = `Next: #${sess.nextStep}`;
    syncDeleteButton();
    setDetails([
      sess.title,
      `${sess.width || 0} × ${sess.height || 0} px`,
      "Loading full-resolution image…",
    ]);
    return;
  }

  emptyState.classList.add("hidden");
  loadingState.classList.add("hidden");
  canvasStage.classList.remove("hidden");

  const vr = getSessionViewRect(sess);
  const iw = vr.w;
  const ih = vr.h;
  sess.width = iw;
  sess.height = ih;
  const pad = getBeautifyPadding(iw, ih);
  const dispW = iw + pad * 2;
  const dispH = ih + pad * 2;

  if (state.fitMode) {
    const vw = Math.max(100, viewport.clientWidth - 64);
    const vh = Math.max(100, viewport.clientHeight - 64);
    if (dispH > dispW * 1.8) {
      state.zoom = Math.min(1.0, vw / dispW);
    } else {
      state.zoom = Math.min(1.0, vw / dispW, vh / dispH);
    }
    state.zoom = Math.max(0.15, state.zoom);
  }

  if (canvas.width !== dispW || canvas.height !== dispH) {
    canvas.width = dispW;
    canvas.height = dispH;
  }
  canvas.style.width = `${Math.round(dispW * state.zoom)}px`;
  canvas.style.height = `${Math.round(dispH * state.zoom)}px`;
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
    rctx.save();
    rctx.translate(-vr.x, -vr.y);
    rctx.drawImage(sess.baseImg, 0, 0);
    for (const ann of sess.annotations) {
      drawAnnotation(rctx, ann, sess.baseImg);
    }
    rctx.restore();
    sess.cacheDirty = false;
  }

  ctx.clearRect(0, 0, dispW, dispH);
  if (pad > 0) {
    drawFramedComposite(ctx, sess.renderCache, iw, ih, pad);
  } else {
    ctx.drawImage(sess.renderCache, 0, 0);
  }

  ctx.save();
  ctx.beginPath();
  ctx.rect(pad, pad, iw, ih);
  ctx.clip();
  ctx.translate(pad - vr.x, pad - vr.y);

  // Subtle backdrop dim when Live On-Image OCR text selection layer is active
  if (state.ocrLiveActive && sess.ocrLayout) {
    ctx.save();
    ctx.fillStyle = "rgba(0, 0, 0, 0.10)";
    ctx.fillRect(vr.x, vr.y, iw, ih);
    ctx.restore();
  }

  // Selection bounding box & resize handles for active annotation
  syncDeleteButton();
  if (!state.ocrLiveActive && state.selectedIndex >= 0 && state.selectedIndex < sess.annotations.length) {
    const selAnn = sess.annotations[state.selectedIndex];
    const b = getAnnotationBounds(selAnn);
    const sx = b.x1 - 4;
    const sy = b.y1 - 4;
    const sw = b.x2 - b.x1 + 8;
    const sh = b.y2 - b.y1 + 8;
    ctx.save();
    ctx.strokeStyle = "#38bdf8";
    ctx.lineWidth = Math.max(1.5, 1.5 / state.zoom);
    ctx.setLineDash([5 / state.zoom, 3 / state.zoom]);
    ctx.strokeRect(sx, sy, sw, sh);
    ctx.setLineDash([]);

    const hs = Math.max(4, 4.5 / state.zoom);
    for (const h of getAnnotationHandles(selAnn)) {
      ctx.beginPath();
      if (h.round) {
        ctx.arc(h.x, h.y, hs, 0, Math.PI * 2);
      } else {
        ctx.rect(h.x - hs, h.y - hs, hs * 2, hs * 2);
      }
      ctx.fillStyle = "#ffffff";
      ctx.fill();
      ctx.lineWidth = Math.max(1.5, 1.5 / state.zoom);
      ctx.strokeStyle = "#0284c7";
      ctx.stroke();
    }
    ctx.restore();
  }

  // Live preview while dragging
  if (!state.ocrLiveActive && state.isDragging && state.dragStart && state.dragCurrent && state.activeTool !== "select") {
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
    } else if (state.activeTool === "callout") {
      drawAnnotation(
        ctx,
        {
          kind: "callout",
          color: state.activeColor,
          width: state.strokeWidth,
          start: state.dragStart,
          end: state.dragCurrent,
          text: "Callout…",
        },
        sess.baseImg
      );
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
  ctx.restore();
  syncOcrTextLayer(sess, vr, pad);

  stepCounterLabel.textContent = `Next: #${sess.nextStep}`;
  const cropNote = sess.cropRect ? " (non-destructive crop)" : "";
  setDetails([
    sess.title,
    `Resolution: ${iw} × ${ih} px${cropNote}`,
    `Annotations: ${sess.annotations.length}`,
  ]);
}

function getCanvasCoords(e) {
  const rect = canvas.getBoundingClientRect();
  const sess = activeSession();
  if (!sess || !sess.baseImg) {
    return {
      x: (e.clientX - rect.left) / state.zoom,
      y: (e.clientY - rect.top) / state.zoom,
    };
  }
  const vr = getSessionViewRect(sess);
  const pad = getBeautifyPadding(vr.w, vr.h);
  const rawX = (e.clientX - rect.left) / state.zoom - pad + vr.x;
  const rawY = (e.clientY - rect.top) / state.zoom - pad + vr.y;
  return {
    x: Math.min(Math.max(vr.x, rawX), vr.x + vr.w),
    y: Math.min(Math.max(vr.y, rawY), vr.y + vr.h),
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
  state.selectedIndex = -1;
  if (state.ocrLiveActive) exitLiveOcr({ silent: true });
  state.fitMode = true;
  releaseInactiveCaches();
  renderTray();
  renderCanvas();
  if (!sess.baseImg) setStatus(`Loading ${sess.title}…`, "#8e9299");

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
  if (btnClearRecent) btnClearRecent.disabled = state.sessions.length === 0;
  trayStrip.innerHTML = "";
  if (state.sessions.length === 0) {
    trayStrip.innerHTML = `<div class="tray-empty">Recent captures will appear here.</div>`;
    return;
  }

  state.sessions.forEach((sess, idx) => {
    const card = document.createElement("div");
    card.className = `tray-card${idx === state.activeIndex ? " active" : ""}`;
    card.title = `${sess.title} (${sess.width || 0}×${sess.height || 0})`;

    const img = document.createElement("img");
    const previewUrl = sess.displayUrl || sess.baseDataUrl;
    if (previewUrl) img.src = previewUrl;
    img.alt = sess.title;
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
    setStatus("Recent captures already empty.", "#8e9299");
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
  if (state.ocrLiveActive) exitLiveOcr({ silent: true });
  state.activeTool = tool;
  if (tool !== "select" && state.selectedIndex !== -1) {
    state.selectedIndex = -1;
    renderCanvas();
  }
  canvas.style.cursor = tool === "select" ? "default" : tool === "text" ? "text" : "crosshair";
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

function openTextModal(title, initialValue, action) {
  pendingTextAction = action;
  if (textModalTitle) textModalTitle.textContent = title;
  textModalInput.value = initialValue || "";
  textModal.classList.remove("hidden");
  setTimeout(() => {
    textModalInput.focus();
    textModalInput.select();
  }, 20);
}

canvas.addEventListener("dblclick", (e) => {
  const sess = activeSession();
  if (!sess || !sess.baseImg) return;
  const pt = getCanvasCoords(e);
  const hit = findAnnotationAt(sess, pt);
  if (hit >= 0) {
    const ann = sess.annotations[hit];
    if (ann.kind === "text" || ann.kind === "callout") {
      state.selectedIndex = hit;
      renderCanvas();
      openTextModal(
        ann.kind === "callout" ? "Edit Callout Text" : "Edit Text Annotation",
        ann.text || "",
        { mode: "edit", index: hit }
      );
    }
  }
});

canvas.addEventListener("mousedown", (e) => {
  const sess = activeSession();
  if (!sess || !sess.baseImg || e.button !== 0 || state.ocrLiveActive) return;
  e.preventDefault();
  const pt = getCanvasCoords(e);

  if (state.activeTool === "select") {
    if (state.selectedIndex >= 0 && state.selectedIndex < sess.annotations.length) {
      const selAnn = sess.annotations[state.selectedIndex];
      const handleId = findHandleAt(selAnn, pt);
      if (handleId) {
        state.isDragging = true;
        state.activeHandle = handleId;
        state.dragMoved = false;
        state.resizeBox = {
          x1: Math.min(selAnn.start.x, selAnn.end.x),
          y1: Math.min(selAnn.start.y, selAnn.end.y),
          x2: Math.max(selAnn.start.x, selAnn.end.x),
          y2: Math.max(selAnn.start.y, selAnn.end.y),
        };
        return;
      }
    }
    const hit = findAnnotationAt(sess, pt);
    state.selectedIndex = hit;
    state.activeHandle = null;
    if (hit >= 0) {
      state.isDragging = true;
      state.moveLast = pt;
      state.dragMoved = false;
    }
    renderCanvas();
    return;
  }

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
    openTextModal("Add Text Annotation", "", { mode: "add-text", start: pt, end: pt });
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
  state.moveLast = null;
  state.activeHandle = null;
  state.resizeBox = null;
  state.dragMoved = false;
}

window.addEventListener("mousemove", (e) => {
  if (!state.isDragging || state.ocrLiveActive) return;
  const sess = activeSession();
  if (state.activeTool === "select" && sess && state.selectedIndex >= 0) {
    const pt = getCanvasCoords(e);
    const selAnn = sess.annotations[state.selectedIndex];
    if (state.activeHandle && selAnn) {
      if (!state.dragMoved) {
        pushUndo(sess);
        state.dragMoved = true;
      }
      applyHandleDrag(selAnn, state.activeHandle, pt);
      invalidateRender(sess);
      scheduleRender();
      return;
    }
    if (state.moveLast && selAnn) {
      const dx = pt.x - state.moveLast.x;
      const dy = pt.y - state.moveLast.y;
      if (Math.abs(dx) > 0.2 || Math.abs(dy) > 0.2) {
        if (!state.dragMoved) {
          pushUndo(sess);
          state.dragMoved = true;
        }
        moveAnnotation(selAnn, dx, dy);
        state.moveLast = pt;
        invalidateRender(sess);
        scheduleRender();
      }
    }
    return;
  }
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

window.addEventListener("mouseup", (e) => {
  if (!state.isDragging) return;
  if (e.button !== 0) {
    resetDragState();
    renderCanvas();
    return;
  }
  if (state.activeTool === "select") {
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
    const vr = getSessionViewRect(sess);
    const x1 = Math.max(vr.x, Math.floor(Math.min(start.x, end.x)));
    const y1 = Math.max(vr.y, Math.floor(Math.min(start.y, end.y)));
    const x2 = Math.min(vr.x + vr.w, Math.ceil(Math.max(start.x, end.x)));
    const y2 = Math.min(vr.y + vr.h, Math.ceil(Math.max(start.y, end.y)));
    const cw = x2 - x1;
    const ch = y2 - y1;
    if (cw >= 8 && ch >= 8) {
      pushUndo(sess);
      sess.cropRect = { x: x1, y: y1, w: cw, h: ch };
      sess.width = cw;
      sess.height = ch;
      state.selectedIndex = -1;
      sess.displayUrl = makeSessionThumbnail(sess) || sess.displayUrl;
      invalidateRender(sess);
      state.fitMode = true;
      renderCanvas();
      renderTray();
      setStatus(`Cropped to ${cw}×${ch} (non-destructive)`);
    } else {
      renderCanvas();
    }
    return;
  }

  if (state.activeTool === "callout") {
    const dist = Math.hypot(end.x - start.x, end.y - start.y);
    const vr = getSessionViewRect(sess);
    const boxCenter =
      dist >= 12
        ? end
        : {
            x: Math.min(vr.x + vr.w - 30, start.x + 64),
            y: Math.max(vr.y + 24, start.y - 44),
          };
    renderCanvas();
    openTextModal("Add Callout Bubble", "", {
      mode: "add-callout",
      start,
      end: boxCenter,
    });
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

// Text & Callout Modal handlers
function confirmTextModal() {
  const txt = textModalInput.value.trim();
  textModal.classList.add("hidden");
  const sess = activeSession();
  const act = pendingTextAction;
  pendingTextAction = null;
  if (!txt || !sess || !sess.baseImg || !act) return;

  if (act.mode === "edit" && sess.annotations[act.index]) {
    if (sess.annotations[act.index].text !== txt) {
      pushUndo(sess);
      sess.annotations[act.index].text = txt;
      invalidateRender(sess);
      renderCanvas();
    }
    return;
  }

  pushUndo(sess);
  sess.annotations.push({
    kind: act.mode === "add-callout" ? "callout" : "text",
    color: state.activeColor,
    width: state.strokeWidth,
    start: act.start,
    end: act.end,
    text: txt,
  });
  invalidateRender(sess);
  renderCanvas();
}

document.getElementById("text-modal-ok").addEventListener("click", confirmTextModal);
document.getElementById("text-modal-cancel").addEventListener("click", () => {
  textModal.classList.add("hidden");
  pendingTextAction = null;
});
textModalInput.addEventListener("keydown", (e) => {
  if (e.key === "Enter") confirmTextModal();
  if (e.key === "Escape") {
    textModal.classList.add("hidden");
    pendingTextAction = null;
  }
});

// ---------------------------------------------------------------------------
// Actions (Capture, Undo/Redo, Copy, Save, Open, OCR, Settings, Zoom)
// ---------------------------------------------------------------------------
function undo() {
  const sess = activeSession();
  if (!sess || !sess.baseImg || sess.undoStack.length === 0) return;
  sess.redoStack.push(snapshotSession(sess));
  const prev = sess.undoStack.pop();
  const viewChanged =
    prev.baseImg !== sess.baseImg ||
    JSON.stringify(prev.cropRect) !== JSON.stringify(sess.cropRect);
  sess.baseImg = prev.baseImg;
  sess.baseDataUrl = prev.baseDataUrl;
  sess.cropRect = prev.cropRect ? { ...prev.cropRect } : null;
  sess.annotations = prev.annotations;
  sess.nextStep = prev.nextStep;
  const vr = getSessionViewRect(sess);
  sess.width = vr.w;
  sess.height = vr.h;
  if (viewChanged) {
    sess.displayUrl = makeSessionThumbnail(sess) || sess.displayUrl;
    state.fitMode = true;
  }
  state.selectedIndex = -1;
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
  const viewChanged =
    next.baseImg !== sess.baseImg ||
    JSON.stringify(next.cropRect) !== JSON.stringify(sess.cropRect);
  sess.baseImg = next.baseImg;
  sess.baseDataUrl = next.baseDataUrl;
  sess.cropRect = next.cropRect ? { ...next.cropRect } : null;
  sess.annotations = next.annotations;
  sess.nextStep = next.nextStep;
  const vr = getSessionViewRect(sess);
  sess.width = vr.w;
  sess.height = vr.h;
  if (viewChanged) {
    sess.displayUrl = makeSessionThumbnail(sess) || sess.displayUrl;
    state.fitMode = true;
  }
  state.selectedIndex = -1;
  invalidateRender(sess);
  renderCanvas();
  renderTray();
  setStatus("Redid action");
}

async function copyImage() {
  if (state.ocrLiveActive) {
    const selTxt = getSelectedOcrText() || state.ocrSelectedText;
    if (selTxt) {
      await copySelectedOcrText(selTxt);
      return;
    }
  }
  const sess = activeSession();
  if (!sess) return setStatus("Nothing to copy.", "#8e9299");
  try {
    await ensureSessionImage(sess);
    const off = renderSessionToOffscreen(sess);
    const rgba = off.getContext("2d").getImageData(0, 0, off.width, off.height).data;
    await invokeBinary("copy_image_rgba_cmd", new Uint8Array(rgba.buffer), {
      "x-width": String(off.width),
      "x-height": String(off.height),
    });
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
    const off = renderSessionToOffscreen(sess);
    const rgba = off.getContext("2d").getImageData(0, 0, off.width, off.height).data;
    const ext = state.defaultFormat === "jpg" ? "jpg" : "png";
    const saved = await invokeBinary("save_image_rgba_cmd", new Uint8Array(rgba.buffer), {
      "x-width": String(off.width),
      "x-height": String(off.height),
      "x-filename": `sniptray_${stamp}.${ext}`,
    });
    if (saved) {
      setStatus(`Saved → ${saved}`);
    } else {
      setStatus("Save cancelled.", "#8e9299");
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
    if (state.delaySecs > 0) setStatus(`Capturing fullscreen in ${state.delaySecs}s…`, "#38bdf8");
    const item = await invokeSafe("capture_fullscreen_cmd", {
      autoCopy: chkAutoCopy.checked,
      delaySecs: state.delaySecs,
    });
    await onCaptureReady(item);
  } catch (err) {
    setStatus(`Capture error: ${err}`, "#f43f5e");
  }
}

async function startOverlay(mode) {
  localStorage.setItem("sniptray_auto_copy", chkAutoCopy.checked ? "1" : "0");
  try {
    if (state.delaySecs > 0) setStatus(`Starting ${mode} capture in ${state.delaySecs}s…`, "#38bdf8");
    await invokeSafe("start_overlay_cmd", { mode, delaySecs: state.delaySecs });
  } catch (err) {
    setStatus(`Overlay error: ${err}`, "#f43f5e");
  }
}

function getSessionCropKey(sess) {
  const vr = getSessionViewRect(sess);
  return `${vr.x},${vr.y},${vr.w},${vr.h},${sess.annotations.length}`;
}

async function copyTextNative(text) {
  if (!text) return;
  try {
    await invoke("copy_text_cmd", { text });
  } catch (_) {
    await navigator.clipboard.writeText(text);
  }
}

const ocrMeasureCtx = document.createElement("canvas").getContext("2d");
let lastOcrLayerKey = "";

function clearOcrTextLayer() {
  ocrTextLayer?.classList.add("hidden");
  ocrSelCopyPop?.classList.add("hidden");
  if (ocrLiveCopySel) ocrLiveCopySel.disabled = true;
  if (lastOcrLayerKey !== "" && ocrTextLayer) {
    ocrTextLayer.innerHTML = "";
    lastOcrLayerKey = "";
  }
}

function renderOcrTextLayer(sess, vr, pad) {
  if (!ocrTextLayer) return;
  ocrTextLayer.innerHTML = "";
  const lines = sess?.ocrLayout?.lines || [];
  const zoom = state.zoom;
  const frag = document.createDocumentFragment();

  lines.forEach((line, lineIdx) => {
    const lineLeft = (pad + line.x - vr.x) * zoom;
    const lineTop = (pad + line.y - vr.y) * zoom;
    const lineW = Math.max(6, line.width * zoom);
    const lineH = Math.max(8, line.height * zoom);

    const lineEl = document.createElement("div");
    lineEl.className = "ocr-dom-line";
    lineEl.dataset.lineIdx = String(lineIdx);
    lineEl.style.left = `${lineLeft.toFixed(2)}px`;
    lineEl.style.top = `${lineTop.toFixed(2)}px`;
    lineEl.style.width = `${lineW.toFixed(2)}px`;
    lineEl.style.height = `${lineH.toFixed(2)}px`;

    const words =
      Array.isArray(line.words) && line.words.length > 0
        ? line.words
        : line.text
        ? [{ text: line.text, x: line.x, y: line.y, width: line.width, height: line.height }]
        : [];

    let flowX = 0;
    words.forEach((w, idx) => {
      const hasSpace = idx < words.length - 1;
      const nextW = hasSpace ? words[idx + 1] : null;
      const currX = Math.max(0, (w.x - line.x) * zoom);
      const wordW = Math.max(3, w.width * zoom);
      const wordH = Math.max(8, w.height * zoom);
      const fontSize = Math.max(7, wordH * 0.84);

      ocrMeasureCtx.font = `400 ${fontSize}px "Segoe UI", Arial, sans-serif`;
      const rawText = w.text || "";
      const fullText = hasSpace ? `${rawText} ` : rawText;
      const natWordW = Math.max(1, ocrMeasureCtx.measureText(rawText || " ").width);
      const natFullW = Math.max(1, ocrMeasureCtx.measureText(fullText || " ").width);

      let scaleX = wordW / natWordW;
      if (nextW) {
        const nextX = Math.max(currX + wordW * 0.5, (nextW.x - line.x) * zoom);
        const spanToNext = nextX - currX;
        if (spanToNext > 2 && spanToNext <= wordW + wordH * 1.6) {
          scaleX = spanToNext / natFullW;
        }
      }
      scaleX = Math.max(0.25, Math.min(4.0, scaleX));

      const span = document.createElement("span");
      span.className = "ocr-dom-word";
      span.textContent = fullText;
      span.style.font = `400 ${fontSize.toFixed(2)}px "Segoe UI", Arial, sans-serif`;
      span.style.height = `${wordH.toFixed(2)}px`;
      span.style.lineHeight = `${wordH.toFixed(2)}px`;
      span.style.top = `${((w.y - line.y) * zoom).toFixed(2)}px`;
      span.style.width = `${natFullW.toFixed(2)}px`;
      span.style.transform = `scaleX(${scaleX.toFixed(4)})`;

      const ml = currX - flowX;
      if (Math.abs(ml) > 0.05) {
        span.style.marginLeft = `${ml.toFixed(2)}px`;
      }
      flowX = currX + natFullW;
      lineEl.appendChild(span);
    });

    frag.appendChild(lineEl);
  });

  ocrTextLayer.appendChild(frag);
}

function syncOcrTextLayer(sess, vr, pad) {
  if (!state.ocrLiveActive || !sess || !sess.baseImg || !sess.ocrLayout || !ocrTextLayer) {
    clearOcrTextLayer();
    return;
  }
  ocrTextLayer.classList.remove("hidden");
  const key = `${sess.id}|${sess.ocrLayout.cropKey}|${state.zoom.toFixed(4)}|${pad}`;
  if (key !== lastOcrLayerKey) {
    renderOcrTextLayer(sess, vr, pad);
    lastOcrLayerKey = key;
    syncOcrSelectionUI();
  }
}

function getActiveOcrRange() {
  if (!state.ocrLiveActive || !ocrTextLayer) return null;
  const sel = window.getSelection();
  if (!sel || sel.isCollapsed || sel.rangeCount === 0) return null;
  const range = sel.getRangeAt(0);
  const inside =
    ocrTextLayer.contains(range.commonAncestorContainer) ||
    (typeof range.intersectsNode === "function" && range.intersectsNode(ocrTextLayer));
  return inside ? range : null;
}

function getLineIndexForNode(node, fallbackIdx) {
  if (!node || !ocrTextLayer) return fallbackIdx;
  if (node === ocrTextLayer) return fallbackIdx;
  const el = node.nodeType === 1 ? node : node.parentElement;
  const lineEl = el?.closest?.(".ocr-dom-line");
  if (!lineEl) return fallbackIdx;
  const parsed = Number(lineEl.dataset.lineIdx);
  return Number.isFinite(parsed) ? parsed : fallbackIdx;
}

function getSelectedOcrText() {
  const range = getActiveOcrRange();
  if (!range || !ocrTextLayer) return "";
  const lineEls = Array.from(ocrTextLayer.querySelectorAll(".ocr-dom-line"));
  if (lineEls.length === 0) return "";

  const firstIdx =
    range.startContainer === ocrTextLayer
      ? Math.max(0, range.startOffset)
      : getLineIndexForNode(range.startContainer, 0);
  const lastIdx =
    range.endContainer === ocrTextLayer
      ? Math.min(lineEls.length - 1, range.endOffset - 1)
      : getLineIndexForNode(range.endContainer, lineEls.length - 1);

  const pieces = [];
  for (let i = Math.max(0, firstIdx); i <= Math.min(lineEls.length - 1, lastIdx); i++) {
    const lineEl = lineEls[i];
    const sub = document.createRange();
    sub.selectNodeContents(lineEl);
    if (lineEl.contains(range.startContainer)) {
      sub.setStart(range.startContainer, range.startOffset);
    }
    if (lineEl.contains(range.endContainer)) {
      sub.setEnd(range.endContainer, range.endOffset);
    }
    if (sub.collapsed) continue;
    const text = sub.toString().replace(/\r?\n/g, " ").replace(/[ \t]+$/g, "");
    if (text.trim().length > 0) {
      pieces.push(text.replace(/^[ \t]+/, ""));
    }
  }
  return pieces.join("\n").trim();
}

function positionOcrCopyPopover(range) {
  if (!ocrSelCopyPop || !viewport || !range) {
    ocrSelCopyPop?.classList.add("hidden");
    return;
  }
  let rect = range.getBoundingClientRect();
  if ((!rect || (rect.width === 0 && rect.height === 0)) && range.getClientRects) {
    const rects = range.getClientRects();
    if (rects.length > 0) rect = rects[rects.length - 1];
  }
  if (!rect || (rect.width === 0 && rect.height === 0)) {
    ocrSelCopyPop.classList.add("hidden");
    return;
  }

  ocrSelCopyPop.classList.remove("hidden");
  const popW = ocrSelCopyPop.offsetWidth || 72;
  const popH = ocrSelCopyPop.offsetHeight || 30;
  const vpRect = viewport.getBoundingClientRect();

  // Hide if selection scrolled completely outside the canvas viewport
  if (rect.bottom < vpRect.top + 8 || rect.top > vpRect.bottom - 8) {
    ocrSelCopyPop.classList.add("hidden");
    return;
  }

  let top = rect.top - popH - 8;
  if (top < vpRect.top + 52) {
    top = rect.bottom + 8;
  }
  let left = Math.min(
    vpRect.right - popW - 12,
    Math.max(vpRect.left + 12, rect.right - popW)
  );
  top = Math.min(window.innerHeight - popH - 12, Math.max(12, top));
  ocrSelCopyPop.style.left = `${Math.round(left)}px`;
  ocrSelCopyPop.style.top = `${Math.round(top)}px`;
}

function syncOcrSelectionUI() {
  if (!state.ocrLiveActive) {
    ocrSelCopyPop?.classList.add("hidden");
    if (ocrLiveCopySel) ocrLiveCopySel.disabled = true;
    if (btnCopyTop) btnCopyTop.title = "Copy image to clipboard (Ctrl+C)";
    return;
  }
  const range = getActiveOcrRange();
  const txt = getSelectedOcrText();
  if (txt && range) {
    state.ocrSelectedText = txt;
    if (ocrLiveCopySel) ocrLiveCopySel.disabled = false;
    if (btnCopyTop) btnCopyTop.title = "Copy selected OCR text (Ctrl+C)";
    positionOcrCopyPopover(range);
  } else {
    state.ocrSelectedText = "";
    if (ocrLiveCopySel) ocrLiveCopySel.disabled = true;
    if (btnCopyTop) btnCopyTop.title = "Copy image to clipboard (Ctrl+C)";
    ocrSelCopyPop?.classList.add("hidden");
  }
}

function flashCopiedOcrDomLines(allLines = false) {
  if (!ocrTextLayer) return;
  const range = getActiveOcrRange();
  const lineEls = ocrTextLayer.querySelectorAll(".ocr-dom-line");
  lineEls.forEach((el) => {
    const hit =
      allLines ||
      (range && typeof range.intersectsNode === "function" && range.intersectsNode(el));
    if (hit) {
      el.classList.add("copied-flash");
      setTimeout(() => el.classList.remove("copied-flash"), 650);
    }
  });
}

async function copySelectedOcrText(explicitText = "") {
  const txt = (explicitText || getSelectedOcrText() || state.ocrSelectedText || "").trim();
  if (!txt) {
    setStatus("Block / select text on image first (or click Copy All)", "#8e9299");
    return false;
  }
  await copyTextNative(txt);
  flashCopiedOcrDomLines(false);
  const clean = txt.replace(/\s+/g, " ").trim();
  const preview = clean.length > 44 ? `${clean.slice(0, 43)}…` : clean;
  setStatus(`Copied selected text: "${preview}"`);
  return true;
}

function selectAllOcrText() {
  if (!state.ocrLiveActive || !ocrTextLayer || !ocrTextLayer.childNodes.length) return;
  const range = document.createRange();
  range.selectNodeContents(ocrTextLayer);
  const sel = window.getSelection();
  if (sel) {
    sel.removeAllRanges();
    sel.addRange(range);
  }
  syncOcrSelectionUI();
}

async function ensureSessionOcrLayout(sess) {
  await ensureSessionImage(sess);
  const key = getSessionCropKey(sess);
  if (sess.ocrLayout && sess.ocrLayout.cropKey === key) {
    return sess.ocrLayout;
  }
  const vr = getSessionViewRect(sess);
  const off = renderSessionToOffscreen(sess, { includeBeautify: false });
  const rgba = off.getContext("2d").getImageData(0, 0, off.width, off.height).data;
  const result = await invokeBinary("ocr_layout_rgba_cmd", new Uint8Array(rgba.buffer), {
    "x-width": String(off.width),
    "x-height": String(off.height),
  });
  const lines = (Array.isArray(result?.lines) ? result.lines : []).map((ln) => ({
    text: ln.text || "",
    x: (Number(ln.x) || 0) + vr.x,
    y: (Number(ln.y) || 0) + vr.y,
    width: Math.max(2, Number(ln.width) || 2),
    height: Math.max(2, Number(ln.height) || 2),
    words: (Array.isArray(ln.words) ? ln.words : []).map((w) => ({
      text: w.text || "",
      x: (Number(w.x) || 0) + vr.x,
      y: (Number(w.y) || 0) + vr.y,
      width: Math.max(2, Number(w.width) || 2),
      height: Math.max(2, Number(w.height) || 2),
    })),
  }));
  sess.ocrLayout = {
    cropKey: key,
    text: result?.text || "",
    lines,
  };
  return sess.ocrLayout;
}

function syncOcrModeUI() {
  ocrModeImageBtn?.classList.toggle("active", state.ocrMode === "image");
  ocrModeBoxBtn?.classList.toggle("active", state.ocrMode === "box");
  btnOcr?.classList.toggle("active", state.ocrLiveActive);
}

function setOcrMode(mode) {
  state.ocrMode = mode === "box" ? "box" : "image";
  localStorage.setItem("sniptray_ocr_mode", state.ocrMode);
  syncOcrModeUI();
}

function exitLiveOcr({ silent = false } = {}) {
  state.ocrLiveActive = false;
  state.ocrHoverLine = -1;
  state.ocrHoverWord = null;
  state.ocrSelectedText = "";
  state.ocrFlashBoxes = [];
  try {
    window.getSelection()?.removeAllRanges();
  } catch (_) {}
  clearOcrTextLayer();
  ocrLiveBar?.classList.add("hidden");
  canvas.style.cursor = state.activeTool === "select" ? "default" : state.activeTool === "text" ? "text" : "crosshair";
  syncOcrModeUI();
  renderCanvas();
  if (!silent) setStatus("Exited Live OCR mode", "#8e9299");
}

async function startLiveOcr() {
  const sess = activeSession();
  if (!sess) return setStatus("Load a capture first to extract text.", "#8e9299");
  try {
    setStatus("Scanning text on image…", "#38bdf8");
    const layout = await ensureSessionOcrLayout(sess);
    ocrModal.classList.add("hidden");
    state.ocrLiveActive = true;
    state.selectedIndex = -1;
    state.ocrSelectedText = "";
    syncOcrModeUI();
    ocrLiveBar?.classList.remove("hidden");
    if (ocrLiveCopySel) ocrLiveCopySel.disabled = true;
    ocrSelCopyPop?.classList.add("hidden");
    const count = layout.lines.length;
    renderCanvas();
    setStatus(
      count > 0
        ? `Live OCR ready (${count} lines) — drag to block text, then click Copy or Ctrl+C`
        : "No readable text detected on this image — try Open Box",
      count > 0 ? "#10b981" : "#8e9299"
    );
  } catch (err) {
    setStatus(`OCR error: ${err}`, "#f43f5e");
  }
}

async function openOcrBoxModal() {
  const sess = activeSession();
  if (!sess) return setStatus("Load a capture first to extract text.", "#8e9299");
  try {
    if (state.ocrLiveActive) exitLiveOcr({ silent: true });
    setStatus("Running Windows OCR…", "#38bdf8");
    ocrTextarea.value = "Recognizing text…";
    ocrMeta.textContent = "Working…";
    ocrModal.classList.remove("hidden");
    const layout = await ensureSessionOcrLayout(sess);
    const text = layout.text || "";
    ocrTextarea.value = text;
    const lineCount = text ? text.split(/\r?\n/).length : 0;
    ocrMeta.textContent = text ? `${text.length} chars · ${lineCount} lines` : "No text detected";
    setTimeout(() => {
      ocrTextarea.focus();
      ocrTextarea.select();
    }, 20);
    setStatus(text ? `Extracted ${text.length} characters` : "No readable text found", text ? "#10b981" : "#8e9299");
  } catch (err) {
    ocrTextarea.value = "";
    ocrMeta.textContent = "Error";
    setStatus(`OCR error: ${err}`, "#f43f5e");
  }
}

async function triggerOcrAction() {
  if (state.ocrMode === "box") {
    await openOcrBoxModal();
  } else if (state.ocrLiveActive) {
    exitLiveOcr();
  } else {
    await startLiveOcr();
  }
}

async function onCaptureReady(item) {
  await addSessionFromItem(
    item,
    chkAutoCopy.checked
      ? `Captured ${item.width}×${item.height} & copied to clipboard`
      : `Captured ${item.width}×${item.height} → saved to tray`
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
const btnCopyTop = document.getElementById("btn-copy");
btnCopyTop.addEventListener("mousedown", (e) => {
  if (state.ocrLiveActive && (getSelectedOcrText() || state.ocrSelectedText)) {
    e.preventDefault();
  }
});
btnCopyTop.addEventListener("click", copyImage);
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

btnDeleteAnn.addEventListener("click", () => {
  deleteSelectedAnnotation();
});

btnResetCrop.addEventListener("click", () => {
  const sess = activeSession();
  if (!sess || !sess.baseImg || !sess.cropRect) return;
  pushUndo(sess);
  sess.cropRect = null;
  sess.width = sess.baseImg.width;
  sess.height = sess.baseImg.height;
  sess.displayUrl = makeSessionThumbnail(sess) || sess.displayUrl;
  invalidateRender(sess);
  state.fitMode = true;
  renderCanvas();
  renderTray();
  setStatus("Restored original uncropped bounds");
});

function syncDelayGroup() {
  document.querySelectorAll("#delay-group .delay-opt").forEach((btn) => {
    btn.classList.toggle("active", Number(btn.dataset.delay) === state.delaySecs);
  });
}

document.querySelectorAll("#delay-group .delay-opt").forEach((btn) => {
  btn.addEventListener("click", () => {
    state.delaySecs = Number(btn.dataset.delay) || 0;
    localStorage.setItem("sniptray_capture_delay", String(state.delaySecs));
    syncDelayGroup();
  syncOcrModeUI();
    setStatus(state.delaySecs > 0 ? `Capture delay set to ${state.delaySecs}s` : "Capture delay disabled");
  });
});

btnOcr?.addEventListener("click", triggerOcrAction);
ocrModeImageBtn?.addEventListener("click", () => {
  setOcrMode("image");
  if (!ocrModal.classList.contains("hidden")) {
    startLiveOcr();
  } else {
    setStatus("OCR mode: Select / block text directly on Image, then Copy or Ctrl+C");
  }
});
ocrModeBoxBtn?.addEventListener("click", () => {
  setOcrMode("box");
  if (state.ocrLiveActive) {
    openOcrBoxModal();
  } else {
    setStatus("OCR mode: Editable Text Box");
  }
});
document.getElementById("ocr-switch-live")?.addEventListener("click", () => {
  setOcrMode("image");
  startLiveOcr();
});
ocrSelCopyPop?.addEventListener("mousedown", (e) => {
  e.preventDefault();
  e.stopPropagation();
});
ocrSelCopyPop?.addEventListener("click", async (e) => {
  e.stopPropagation();
  await copySelectedOcrText();
});
ocrLiveCopySel?.addEventListener("mousedown", (e) => {
  e.preventDefault();
});
ocrLiveCopySel?.addEventListener("click", async () => {
  await copySelectedOcrText();
});
document.getElementById("ocr-live-copy-all")?.addEventListener("click", async () => {
  const sess = activeSession();
  const txt = (sess?.ocrLayout?.text || "").trim();
  if (!txt) return setStatus("No detected text to copy.", "#8e9299");
  await copyTextNative(txt);
  flashCopiedOcrDomLines(true);
  setStatus(`Copied all OCR text (${txt.length} chars)`);
});
document.addEventListener("selectionchange", () => {
  if (state.ocrLiveActive) syncOcrSelectionUI();
});
ocrTextLayer?.addEventListener("mouseup", () => {
  if (state.ocrLiveActive) requestAnimationFrame(syncOcrSelectionUI);
});
ocrTextLayer?.addEventListener("keyup", () => {
  if (state.ocrLiveActive) requestAnimationFrame(syncOcrSelectionUI);
});
viewport?.addEventListener(
  "scroll",
  () => {
    if (state.ocrLiveActive) syncOcrSelectionUI();
  },
  { passive: true }
);
document.addEventListener("copy", (e) => {
  if (!state.ocrLiveActive) return;
  const txt = getSelectedOcrText() || state.ocrSelectedText;
  if (!txt) return;
  e.preventDefault();
  copySelectedOcrText(txt);
});
document.getElementById("ocr-live-open-box")?.addEventListener("click", () => {
  openOcrBoxModal();
});
document.getElementById("ocr-live-exit")?.addEventListener("click", () => {
  exitLiveOcr();
});
document.getElementById("ocr-close")?.addEventListener("click", () => ocrModal.classList.add("hidden"));
ocrModal?.addEventListener("click", (e) => {
  if (e.target === ocrModal) ocrModal.classList.add("hidden");
});
document.getElementById("ocr-copy")?.addEventListener("click", async () => {
  const txt = ocrTextarea.value;
  if (!txt) return;
  await copyTextNative(txt);
  setStatus("Copied extracted OCR text to clipboard!");
  ocrModal.classList.add("hidden");
});

// Settings & Global Hotkeys Modal
function formatRecordedShortcut(e) {
  if (["Control", "Shift", "Alt", "Meta"].includes(e.key)) return null;
  if (e.key === "Backspace" || e.key === "Delete") return "None";
  const parts = [];
  if (e.ctrlKey) parts.push("Ctrl");
  if (e.altKey) parts.push("Alt");
  if (e.shiftKey) parts.push("Shift");
  if (e.metaKey) parts.push("Win");

  let keyName = "";
  if (e.key === "PrintScreen") keyName = "PrintScreen";
  else if (/^F([1-9]|1[0-2])$/i.test(e.key)) keyName = e.key.toUpperCase();
  else if (e.code && /^Key[A-Z]$/.test(e.code)) keyName = e.code.slice(3);
  else if (e.code && /^Digit[0-9]$/.test(e.code)) keyName = e.code.slice(5);
  else return null;

  const hasSafeMod = e.ctrlKey || e.altKey || e.metaKey;
  const isSpecial = keyName === "PrintScreen" || /^F([1-9]|1[0-2])$/.test(keyName);
  if (!hasSafeMod && !isSpecial) return null;

  parts.push(keyName);
  return parts.join("+");
}

[setHkRegion, setHkScroll, setHkFullscreen].forEach((input) => {
  input.addEventListener("keydown", (e) => {
    e.preventDefault();
    e.stopPropagation();
    if (e.key === "Escape") {
      input.blur();
      return;
    }
    const combo = formatRecordedShortcut(e);
    if (combo) input.value = combo;
  });
});

async function openSettingsModal() {
  try {
    const s = await invokeSafe("get_app_settings_cmd");
    applySettingsToState(s);
    setHkEnabled.checked = Boolean(s.hotkeys?.enabled);
    setHkRegion.value = s.hotkeys?.region || "None";
    setHkScroll.value = s.hotkeys?.scroll || "None";
    setHkFullscreen.value = s.hotkeys?.fullscreen || "None";
    setFormat.value = s.default_format === "jpg" ? "jpg" : "png";
    const mr = String(s.max_recent || 20);
    setMaxRecent.value = ["10", "20", "35", "50"].includes(mr) ? mr : "20";
    settingsModal.classList.remove("hidden");
  } catch (err) {
    setStatus(`Settings error: ${err}`, "#f43f5e");
  }
}

function applySettingsToState(s) {
  if (!s) return;
  state.defaultFormat = s.default_format === "jpg" ? "jpg" : "png";
  state.maxRecent = Number(s.max_recent) || 20;
}

document.getElementById("btn-settings").addEventListener("click", openSettingsModal);
document.getElementById("settings-cancel").addEventListener("click", () => settingsModal.classList.add("hidden"));
settingsModal.addEventListener("click", (e) => {
  if (e.target === settingsModal) settingsModal.classList.add("hidden");
});
document.getElementById("set-hk-reset").addEventListener("click", () => {
  setHkEnabled.checked = true;
  setHkRegion.value = "Ctrl+Shift+A";
  setHkScroll.value = "Ctrl+Shift+S";
  setHkFullscreen.value = "Ctrl+Shift+F";
});
document.getElementById("settings-save").addEventListener("click", async () => {
  try {
    const updated = await invokeSafe("update_app_settings_cmd", {
      settings: {
        hotkeys: {
          enabled: setHkEnabled.checked,
          region: setHkRegion.value.trim() || "None",
          scroll: setHkScroll.value.trim() || "None",
          fullscreen: setHkFullscreen.value.trim() || "None",
        },
        default_format: setFormat.value,
        max_recent: Number(setMaxRecent.value) || 20,
        auto_copy: chkAutoCopy.checked,
      },
    });
    applySettingsToState(updated);
    settingsModal.classList.add("hidden");
    setStatus("Settings & global hotkeys saved!");
  } catch (err) {
    setStatus(`Settings error: ${err}`, "#f43f5e");
  }
});

document.getElementById("btn-clear-annotations").addEventListener("click", () => {
  const sess = activeSession();
  if (!sess || !sess.baseImg || sess.annotations.length === 0) return;
  pushUndo(sess);
  sess.annotations = [];
  sess.nextStep = 1;
  state.selectedIndex = -1;
  invalidateRender(sess);
  renderCanvas();
  setStatus("Cleared all annotations");
});

document.getElementById("btn-clear-recent").addEventListener("click", clearRecent);

chkBeautify.addEventListener("change", () => {
  state.beautifyFrame = chkBeautify.checked;
  localStorage.setItem("sniptray_beautify_frame", state.beautifyFrame ? "1" : "0");
  state.fitMode = true;
  renderCanvas();
  setStatus(state.beautifyFrame ? "Beautify frame enabled" : "Beautify frame disabled");
});

chkAutoCopy.addEventListener("change", async () => {
  localStorage.setItem("sniptray_auto_copy", chkAutoCopy.checked ? "1" : "0");
  try {
    const s = await invoke("get_app_settings_cmd");
    s.auto_copy = chkAutoCopy.checked;
    await invoke("update_app_settings_cmd", { settings: s });
  } catch (_) {}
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
  if (!ocrModal.classList.contains("hidden")) {
    if (e.key === "Escape") {
      e.preventDefault();
      ocrModal.classList.add("hidden");
    }
    return;
  }
  if (!settingsModal.classList.contains("hidden")) {
    if (e.key === "Escape") {
      e.preventDefault();
      settingsModal.classList.add("hidden");
    }
    return;
  }
  if (e.key === "F1" || (e.key === "?" && !e.ctrlKey && !e.altKey && !e.metaKey)) {
    e.preventDefault();
    toggleGuideModal();
    return;
  }
  if (guideModal && !guideModal.classList.contains("hidden")) {
    if (e.key === "Escape") {
      e.preventDefault();
      closeGuideModal();
    } else if (e.key === "ArrowRight") {
      e.preventDefault();
      stepGuide(1);
    } else if (e.key === "ArrowLeft") {
      e.preventDefault();
      stepGuide(-1);
    }
    return;
  }
  if (e.key === "Escape" && state.ocrLiveActive && !state.isDragging) {
    e.preventDefault();
    exitLiveOcr();
    return;
  }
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
  } else if (e.ctrlKey && e.key.toLowerCase() === "a" && state.ocrLiveActive) {
    e.preventDefault();
    selectAllOcrText();
  } else if (e.ctrlKey && e.key.toLowerCase() === "c") {
    e.preventDefault();
    if (state.ocrLiveActive) {
      copySelectedOcrText();
    } else {
      copyImage();
    }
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
  } else if (e.key === "Delete" || e.key === "Backspace") {
    if (deleteSelectedAnnotation()) e.preventDefault();
  } else if (!e.ctrlKey && !e.altKey && !e.metaKey) {
    if (e.key.toLowerCase() === "o") {
      e.preventDefault();
      triggerOcrAction();
      return;
    }
    const tool = TOOL_HOTKEYS[e.key.toLowerCase()];
    if (tool) selectTool(tool);
  }
});

// ---------------------------------------------------------------------------
// Interactive Usage Guide
// ---------------------------------------------------------------------------
const guideModal = document.getElementById("guide-modal");
const guideNav = document.getElementById("guide-nav");
const guideBody = document.getElementById("guide-body");
const guideStepIndicator = document.getElementById("guide-step-indicator");
const guidePrevBtn = document.getElementById("guide-prev");
const guideNextBtn = document.getElementById("guide-next");

const GUIDE_TABS = ["capture", "scroll", "tools", "shortcuts"];
let activeGuideTab = "capture";
let activeGuideSub = { capture: "region", scroll: "2", tools: "select" };

const GUIDE_CAPTURE_DATA = {
  region: {
    label: "Region & Window Snap",
    meta: "1-Click Snap + Multi-DPI",
    steps: [
      "Click Region (or press Ctrl+Shift+A globally from any app).",
      "Hover any app window and click once to snap it, OR drag a custom box.",
      "Use the 0s / 3s / 5s Delay timer to capture open menus & tooltips.",
    ],
    tip: "Each monitor uses a native-DPI overlay for 1:1 pixel sharpness.",
    cta: "Try Region / Window Snap",
    action: () => startOverlay("region"),
  },
  scroll: {
    label: "Scroll / Panoramic",
    meta: "Up to 28,000 px",
    steps: [
      "Click Scroll (or press Ctrl+Shift+S globally) and click a window or drag an area.",
      "Scroll manually OR click Auto (Space) in the floating HUD.",
      "Click Stop (Enter) when finished to stitch & save.",
    ],
    tip: "Sticky headers/footers are removed automatically.",
    cta: "Try Scroll Capture",
    action: () => startOverlay("scroll"),
  },
  fullscreen: {
    label: "Fullscreen",
    meta: "All monitors",
    steps: [
      "Click Fullscreen (or press Ctrl+Shift+F globally) to grab the entire desktop.",
      "Use 3s / 5s Delay when you need to open context menus before capture.",
      "Extract text anytime using the OCR button in the top bar.",
    ],
    tip: "You can also drop PNG/JPG/WebP files directly onto the canvas.",
    cta: "Try Fullscreen",
    action: () => captureFullscreen(),
  },
};

const GUIDE_SCROLL_DATA = {
  "1": {
    label: "1× Smooth",
    meta: "~83% overlap / frame",
    steps: [
      "Gentle scroll speed designed for lazy-loading feeds and heavy web apps.",
      "Cursor is placed inside your selected box and stays strictly inside it.",
      "Move your cursor outside the box anytime to auto-pause immediately.",
    ],
    tip: "Shortcut: press 1 while the Panoramic HUD is active.",
  },
  "2": {
    label: "2× Fast (Default)",
    meta: "~71% overlap / frame",
    steps: [
      "Balanced closed-loop speed that adapts wheel steps to actual pixel shifts.",
      "ABS inertia brake pauses briefly if smooth-scrolling accelerates too fast.",
      "Auto-recovers upward if a sudden frame spike occurs, keeping stitches clean.",
    ],
    tip: "Shortcut: press 2 while the Panoramic HUD is active.",
  },
  "3": {
    label: "3× Turbo",
    meta: "~60% overlap / frame",
    steps: [
      "Maximum safe speed for long documents, code files, and chat logs.",
      "Maintains ~60% frame overlap so final pixel quality matches slow scrolling.",
      "Automatically stops when it detects the bottom of the page.",
    ],
    tip: "Shortcut: press 3 while the Panoramic HUD is active.",
  },
};

const GUIDE_TOOLS_DATA = {
  select: { label: "Select & Resize (V)", desc: "Click any annotation to select, drag to move, drag handles to resize/re-aim, double-click Text/Callout to edit, or press Delete." },
  arrow: { label: "Arrow (A)", desc: "Drag to draw directional callout arrows; adjust start/end tips anytime with Select (V)." },
  rect: { label: "Rect (R)", desc: "Drag to frame UI elements; resize any of the 4 corners with Select (V)." },
  ellipse: { label: "Oval (E)", desc: "Drag to circle buttons, icons, or focal areas; resizable via corner handles." },
  line: { label: "Line (L)", desc: "Draw straight connector or divider lines with draggable endpoints." },
  pen: { label: "Pen (P)", desc: "Freehand drawing with smooth coalesced pointer sampling." },
  highlight: { label: "Highlight (H)", desc: "Semi-transparent marker stroke for emphasizing text." },
  text: { label: "Text (T)", desc: "Click anywhere to place text; double-click later to edit." },
  callout: { label: "Callout (K)", desc: "Drag from target point to bubble position to add a speech-bubble callout with an adjustable pointer tail." },
  step: { label: "Step (S)", desc: "Click to place auto-incrementing numbered badges (#1, #2, #3…)." },
  blur: { label: "Blur (B)", desc: "Drag over sensitive info (emails, keys, tokens) to pixelate it." },
  crop: { label: "Crop (C)", desc: "Non-destructive crop — annotations remain editable and you can click Reset Crop anytime." },
};

function makeEl(tag, className, text) {
  const el = document.createElement(tag);
  if (className) el.className = className;
  if (text !== undefined) el.textContent = text;
  return el;
}

function renderGuide() {
  if (!guideModal || !guideBody || !guideNav) return;
  const tabIndex = GUIDE_TABS.indexOf(activeGuideTab);
  if (guideStepIndicator) {
    guideStepIndicator.textContent = `Step ${tabIndex + 1} of ${GUIDE_TABS.length}`;
  }
  if (guidePrevBtn) guidePrevBtn.disabled = tabIndex === 0;
  if (guideNextBtn) {
    guideNextBtn.textContent = tabIndex === GUIDE_TABS.length - 1 ? "Done" : "Next";
  }

  guideNav.querySelectorAll(".guide-tab").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.tab === activeGuideTab);
  });

  guideBody.innerHTML = "";

  if (activeGuideTab === "capture") {
    guideBody.appendChild(makeEl("div", "guide-heading", "Choose how to capture"));
    guideBody.appendChild(
      makeEl(
        "div",
        "guide-lead",
        "Select a capture mode below to see the workflow or launch it directly."
      )
    );

    const pills = makeEl("div", "guide-pill-row");
    Object.entries(GUIDE_CAPTURE_DATA).forEach(([key, item]) => {
      const btn = makeEl("button", `guide-pill${activeGuideSub.capture === key ? " active" : ""}`, item.label);
      btn.addEventListener("click", () => {
        activeGuideSub.capture = key;
        renderGuide();
      });
      pills.appendChild(btn);
    });
    guideBody.appendChild(pills);

    const cur = GUIDE_CAPTURE_DATA[activeGuideSub.capture];
    const box = makeEl("div", "guide-demo-box");
    const head = makeEl("div", "guide-demo-head");
    head.appendChild(makeEl("span", "guide-demo-title", cur.label));
    head.appendChild(makeEl("span", "guide-demo-meta", cur.meta));
    box.appendChild(head);

    const ul = makeEl("ul", "guide-steps-list");
    cur.steps.forEach((step, idx) => {
      const li = document.createElement("li");
      li.appendChild(makeEl("span", "guide-step-dot", String(idx + 1)));
      li.appendChild(document.createTextNode(step));
      ul.appendChild(li);
    });
    box.appendChild(ul);

    const foot = makeEl("div", "guide-demo-actions");
    foot.appendChild(makeEl("span", "guide-tip", cur.tip));
    const cta = makeEl("button", "btn btn-accent btn-xs", cur.cta);
    cta.addEventListener("click", () => {
      closeGuideModal();
      cur.action();
    });
    foot.appendChild(cta);
    box.appendChild(foot);
    guideBody.appendChild(box);
  } else if (activeGuideTab === "scroll") {
    guideBody.appendChild(makeEl("div", "guide-heading", "Overlap-governed Auto-Scroll"));
    guideBody.appendChild(
      makeEl(
        "div",
        "guide-lead",
        "Auto-scroll stays strictly inside your selected region so it never scrolls unrelated windows. Compare speed tiers:"
      )
    );

    const pills = makeEl("div", "guide-pill-row");
    ["1", "2", "3"].forEach((tier) => {
      const item = GUIDE_SCROLL_DATA[tier];
      const btn = makeEl("button", `guide-pill${activeGuideSub.scroll === tier ? " active" : ""}`, item.label);
      btn.addEventListener("click", () => {
        activeGuideSub.scroll = tier;
        renderGuide();
      });
      pills.appendChild(btn);
    });
    guideBody.appendChild(pills);

    const cur = GUIDE_SCROLL_DATA[activeGuideSub.scroll];
    const box = makeEl("div", "guide-demo-box");
    const head = makeEl("div", "guide-demo-head");
    head.appendChild(makeEl("span", "guide-demo-title", cur.label));
    head.appendChild(makeEl("span", "guide-demo-meta", cur.meta));
    box.appendChild(head);

    const ul = makeEl("ul", "guide-steps-list");
    cur.steps.forEach((step, idx) => {
      const li = document.createElement("li");
      li.appendChild(makeEl("span", "guide-step-dot", String(idx + 1)));
      li.appendChild(document.createTextNode(step));
      ul.appendChild(li);
    });
    box.appendChild(ul);

    const foot = makeEl("div", "guide-demo-actions");
    foot.appendChild(makeEl("span", "guide-tip", cur.tip));
    const cta = makeEl("button", "btn btn-surface btn-xs", "Start Scroll Capture");
    cta.addEventListener("click", () => {
      closeGuideModal();
      startOverlay("scroll");
    });
    foot.appendChild(cta);
    box.appendChild(foot);
    guideBody.appendChild(box);
  } else if (activeGuideTab === "tools") {
    guideBody.appendChild(makeEl("div", "guide-heading", "Interactive Annotation Toolkit"));
    guideBody.appendChild(
      makeEl(
        "div",
        "guide-lead",
        "Click any tool below to inspect how it works, or activate it directly in the editor."
      )
    );

    const pills = makeEl("div", "guide-pill-row");
    Object.entries(GUIDE_TOOLS_DATA).forEach(([key, item]) => {
      const btn = makeEl("button", `guide-pill${activeGuideSub.tools === key ? " active" : ""}`, item.label);
      btn.addEventListener("click", () => {
        activeGuideSub.tools = key;
        renderGuide();
      });
      pills.appendChild(btn);
    });
    guideBody.appendChild(pills);

    const cur = GUIDE_TOOLS_DATA[activeGuideSub.tools];
    const box = makeEl("div", "guide-demo-box");
    const head = makeEl("div", "guide-demo-head");
    head.appendChild(makeEl("span", "guide-demo-title", cur.label));
    head.appendChild(makeEl("span", "guide-demo-meta", "Editor Tool"));
    box.appendChild(head);
    box.appendChild(makeEl("div", "guide-lead", cur.desc));

    const foot = makeEl("div", "guide-demo-actions");
    foot.appendChild(makeEl("span", "guide-tip", "Tip: Enable Beautify frame in the right panel for padding & shadow."));
    const cta = makeEl("button", "btn btn-primary btn-xs", "Activate Tool");
    cta.addEventListener("click", () => {
      selectTool(activeGuideSub.tools);
      closeGuideModal();
    });
    foot.appendChild(cta);
    box.appendChild(foot);
    guideBody.appendChild(box);
  } else {
    guideBody.appendChild(makeEl("div", "guide-heading", "Shortcuts & Quick Export"));
    guideBody.appendChild(
      makeEl(
        "div",
        "guide-lead",
        "Use keyboard shortcuts for instant editing, or minimize SnipTray to the Windows System Tray for quick access."
      )
    );

    const grid = makeEl("div", "guide-kbd-grid");
    const items = [
      ["Global Region / Snap", "Ctrl+Shift+A"],
      ["Global Scroll Capture", "Ctrl+Shift+S"],
      ["Global Fullscreen", "Ctrl+Shift+F"],
      ["Copy to Clipboard", "Ctrl+C"],
      ["Save PNG / JPEG", "Ctrl+S"],
      ["Undo / Redo", "Ctrl+Z / Y"],
      ["Delete Selected", "Del / Backspace"],
      ["Open This Guide", "F1 or ?"],
    ];
    items.forEach(([label, keys]) => {
      const row = makeEl("div", "guide-kbd-item");
      row.appendChild(makeEl("span", "", label));
      row.appendChild(makeEl("kbd", "", keys));
      grid.appendChild(row);
    });
    guideBody.appendChild(grid);

    const box = makeEl("div", "guide-demo-box");
    const foot = makeEl("div", "guide-demo-actions");
    foot.style.borderTop = "none";
    foot.style.paddingTop = "0";
    foot.appendChild(
      makeEl(
        "span",
        "guide-tip",
        "Tip: Click the SnipTray icon in the Windows System Tray anytime for the compact Quick Capture widget."
      )
    );
    const toggleBtn = makeEl(
      "button",
      "btn btn-surface btn-xs",
      state.beautifyFrame ? "Disable Beautify Frame" : "Enable Beautify Frame"
    );
    toggleBtn.addEventListener("click", () => {
      chkBeautify.checked = !chkBeautify.checked;
      chkBeautify.dispatchEvent(new Event("change"));
      renderGuide();
    });
    foot.appendChild(toggleBtn);
    box.appendChild(foot);
    guideBody.appendChild(box);
  }
}

function openGuideModal(tab = activeGuideTab) {
  if (!guideModal) return;
  activeGuideTab = GUIDE_TABS.includes(tab) ? tab : "capture";
  renderGuide();
  guideModal.classList.remove("hidden");
}

function closeGuideModal() {
  if (!guideModal) return;
  guideModal.classList.add("hidden");
}

function toggleGuideModal() {
  if (!guideModal) return;
  if (guideModal.classList.contains("hidden")) {
    openGuideModal();
  } else {
    closeGuideModal();
  }
}

function stepGuide(delta) {
  const idx = GUIDE_TABS.indexOf(activeGuideTab);
  const next = idx + delta;
  if (next >= GUIDE_TABS.length) {
    closeGuideModal();
    return;
  }
  if (next >= 0) {
    activeGuideTab = GUIDE_TABS[next];
    renderGuide();
  }
}

document.getElementById("btn-guide")?.addEventListener("click", () => openGuideModal());
document.getElementById("empty-guide")?.addEventListener("click", () => openGuideModal());
document.getElementById("guide-close")?.addEventListener("click", closeGuideModal);
guidePrevBtn?.addEventListener("click", () => stepGuide(-1));
guideNextBtn?.addEventListener("click", () => stepGuide(1));
guideModal?.addEventListener("click", (e) => {
  if (e.target === guideModal) closeGuideModal();
});
guideNav?.querySelectorAll(".guide-tab").forEach((btn) => {
  btn.addEventListener("click", () => {
    activeGuideTab = btn.dataset.tab;
    renderGuide();
  });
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
          setStatus("Opening dropped image…", "#8e9299");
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
  chkBeautify.checked = state.beautifyFrame;
  chkAutoCopy.checked = localStorage.getItem("sniptray_auto_copy") !== "0";
  syncDelayGroup();
  syncOcrModeUI();
  invoke("get_app_settings_cmd")
    .then((s) => applySettingsToState(s))
    .catch(() => {});
  buildSwatches();
  selectTool(state.activeTool, { persist: false });
  selectColor(state.activeColor, { persist: false });
  strokeSlider.value = String(state.strokeWidth);
  sizeValue.textContent = `${state.strokeWidth} px`;

  try {
    await listen("capture-ready", (event) => onCaptureReady(event.payload));
    await listen("capture-cancelled", () => setStatus("Capture cancelled.", "#8e9299"));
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
