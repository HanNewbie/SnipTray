/* SnipTray per-monitor region & 1-click window snap overlay. */

const { invoke } = window.__TAURI__.core;
const canvas = document.getElementById("ov");
const ctx = canvas.getContext("2d");
const banner = document.getElementById("banner");

function resolveMonitorIndex() {
  try {
    const label = window.__TAURI__.window.getCurrentWindow().label || "";
    const m = /^overlay_(\d+)$/.exec(label);
    if (m) return Number(m[1]);
  } catch (_) {}
  const params = new URLSearchParams(window.location.search);
  return Math.max(0, Number(params.get("m")) || 0);
}
const monitorIndex = resolveMonitorIndex();

let bgImg = null;
let imgW = 1;
let imgH = 1;
let monitorX = 0;
let monitorY = 0;
let snapWindows = [];
let hoveredWin = null;
let hasPointer = false;
let mouseDown = false;
let dragging = false;
let sx = 0;
let sy = 0;
let cx = 0;
let cy = 0;
let drawFrame = 0;

function scaleX() {
  return imgW / Math.max(1, canvas.width);
}

function scaleY() {
  return imgH / Math.max(1, canvas.height);
}

function findWindowAt(physX, physY) {
  for (let i = 0; i < snapWindows.length; i++) {
    const w = snapWindows[i];
    if (
      physX >= w.x &&
      physX < w.x + w.width &&
      physY >= w.y &&
      physY < w.y + w.height
    ) {
      return w;
    }
  }
  return null;
}

function updateHover() {
  if (!hasPointer) {
    hoveredWin = null;
    return;
  }
  hoveredWin = findWindowAt(Math.round(cx * scaleX()), Math.round(cy * scaleY()));
}

function scheduleDraw() {
  if (drawFrame) return;
  drawFrame = requestAnimationFrame(() => {
    drawFrame = 0;
    draw();
  });
}

function resizeCanvas() {
  const w = Math.max(1, window.innerWidth);
  const h = Math.max(1, window.innerHeight);
  if (canvas.width !== w || canvas.height !== h) {
    canvas.width = w;
    canvas.height = h;
  }
  draw();
}

function drawPill(x, y, text, bgColor) {
  ctx.save();
  ctx.font = '600 12px "Segoe UI Variable Text", "Segoe UI", sans-serif';
  const tw = ctx.measureText(text).width + 16;
  const px = Math.max(10, Math.min(x, canvas.width - tw - 10));
  const py = Math.max(54, Math.min(y, canvas.height - 34));
  ctx.fillStyle = bgColor;
  if (typeof ctx.roundRect === "function") {
    ctx.beginPath();
    ctx.roundRect(px, py, tw, 24, 6);
    ctx.fill();
  } else {
    ctx.fillRect(px, py, tw, 24);
  }
  ctx.fillStyle = "#ffffff";
  ctx.textBaseline = "middle";
  ctx.fillText(text, px + 8, py + 12);
  ctx.restore();
}

function draw() {
  if (!bgImg) return;
  ctx.drawImage(bgImg, 0, 0, canvas.width, canvas.height);

  // Dim entire screen
  ctx.fillStyle = "rgba(0, 0, 0, 0.54)";
  ctx.fillRect(0, 0, canvas.width, canvas.height);

  // 1-Click Window Snap preview when hovering without dragging
  if (!dragging && hoveredWin) {
    const vx1 = Math.max(0, hoveredWin.x);
    const vy1 = Math.max(0, hoveredWin.y);
    const vx2 = Math.min(imgW, hoveredWin.x + hoveredWin.width);
    const vy2 = Math.min(imgH, hoveredWin.y + hoveredWin.height);
    const vw = vx2 - vx1;
    const vh = vy2 - vy1;
    if (vw > 4 && vh > 4) {
      const dx = vx1 / scaleX();
      const dy = vy1 / scaleY();
      const dw = vw / scaleX();
      const dh = vh / scaleY();
      ctx.drawImage(bgImg, vx1, vy1, vw, vh, dx, dy, dw, dh);
      ctx.save();
      ctx.strokeStyle = "#3b82f6";
      ctx.lineWidth = 2;
      ctx.strokeRect(dx + 1, dy + 1, Math.max(1, dw - 2), Math.max(1, dh - 2));
      ctx.restore();

      const rawTitle = hoveredWin.title ? hoveredWin.title : "Window";
      const shortTitle = rawTitle.length > 34 ? `${rawTitle.slice(0, 33)}…` : rawTitle;
      drawPill(
        dx + 6,
        dy - 30,
        `${shortTitle} · ${hoveredWin.width} × ${hoveredWin.height} px (Click to snap)`,
        "#2563eb"
      );
    }
  }

  // Crosshair guides
  if (hasPointer) {
    ctx.save();
    ctx.strokeStyle = "rgba(56, 189, 248, 0.75)";
    ctx.setLineDash([4, 4]);
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(cx, 0);
    ctx.lineTo(cx, canvas.height);
    ctx.moveTo(0, cy);
    ctx.lineTo(canvas.width, cy);
    ctx.stroke();
    ctx.restore();
  }

  if (!dragging) return;

  const x1 = Math.min(sx, cx);
  const y1 = Math.min(sy, cy);
  const w = Math.abs(cx - sx);
  const h = Math.abs(cy - sy);
  if (w < 2 || h < 2) return;

  // Bright un-dimmed cutout for custom drag region
  ctx.drawImage(
    bgImg,
    x1 * scaleX(),
    y1 * scaleY(),
    w * scaleX(),
    h * scaleY(),
    x1,
    y1,
    w,
    h
  );
  ctx.strokeStyle = "#e5484d";
  ctx.lineWidth = 2;
  ctx.strokeRect(x1, y1, w, h);

  const pw = Math.round(w * scaleX());
  const ph = Math.round(h * scaleY());
  drawPill(x1 + w + 10, y1 - 28, `${pw} × ${ph} px`, "#e5484d");
}

canvas.addEventListener("mousemove", (e) => {
  hasPointer = true;
  cx = e.clientX;
  cy = e.clientY;
  if (mouseDown && !dragging && Math.hypot(cx - sx, cy - sy) >= 5) {
    dragging = true;
  }
  if (!dragging) updateHover();
  scheduleDraw();
});

canvas.addEventListener("mouseleave", () => {
  if (!mouseDown) {
    hasPointer = false;
    hoveredWin = null;
    scheduleDraw();
  }
});

canvas.addEventListener("mousedown", (e) => {
  if (e.button !== 0) return;
  hasPointer = true;
  mouseDown = true;
  dragging = false;
  sx = e.clientX;
  sy = e.clientY;
  cx = e.clientX;
  cy = e.clientY;
  updateHover();
  scheduleDraw();
});

canvas.addEventListener("mouseup", (e) => {
  if (!mouseDown || e.button !== 0) return;
  const wasDragging = dragging && Math.hypot(e.clientX - sx, e.clientY - sy) >= 5;
  mouseDown = false;
  dragging = false;
  const autoCopy = localStorage.getItem("sniptray_auto_copy") !== "0";

  if (!wasDragging && hoveredWin) {
    invoke("finish_overlay_selection_cmd", {
      x: monitorX + hoveredWin.x,
      y: monitorY + hoveredWin.y,
      width: hoveredWin.width,
      height: hoveredWin.height,
      autoCopy,
    }).catch((err) => {
      banner.textContent = `Capture failed: ${err}`;
    });
    return;
  }

  const x1 = Math.round(Math.min(sx, e.clientX) * scaleX());
  const y1 = Math.round(Math.min(sy, e.clientY) * scaleY());
  const w = Math.round(Math.abs(e.clientX - sx) * scaleX());
  const h = Math.round(Math.abs(e.clientY - sy) * scaleY());
  invoke("finish_overlay_selection_cmd", {
    x: monitorX + x1,
    y: monitorY + y1,
    width: w,
    height: h,
    autoCopy,
  }).catch((err) => {
    banner.textContent = `Capture failed: ${err}`;
  });
});

canvas.addEventListener("contextmenu", (e) => {
  e.preventDefault();
  invoke("cancel_overlay_cmd");
});

window.addEventListener("keydown", (e) => {
  if (e.key === "Escape") invoke("cancel_overlay_cmd");
});

window.addEventListener("resize", resizeCanvas);

(async () => {
  try {
    const data = await invoke("get_overlay_data_cmd", { monitorIndex });
    imgW = data.width;
    imgH = data.height;
    monitorX = data.monitor_x || 0;
    monitorY = data.monitor_y || 0;
    snapWindows = Array.isArray(data.windows) ? data.windows : [];
    if (data.mode === "scroll") {
      banner.textContent =
        "Click a window or drag an area, then scroll or click Auto Scroll and press Stop";
    }
    bgImg = new Image();
    bgImg.onload = resizeCanvas;
    bgImg.onerror = () => {
      banner.textContent = "Could not load the screen snapshot.";
    };
    bgImg.src = data.data_url;
  } catch (err) {
    banner.textContent = `Overlay unavailable: ${err}`;
  }
  invoke("overlay_ready_cmd").catch(() => {});
})();
