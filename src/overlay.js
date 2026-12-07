/* SnipTray region-selection overlay. */

const { invoke } = window.__TAURI__.core;
const canvas = document.getElementById("ov");
const ctx = canvas.getContext("2d");
const banner = document.getElementById("banner");

let bgImg = null;
let imgW = 1;
let imgH = 1;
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

function draw() {
  if (!bgImg) return;
  ctx.drawImage(bgImg, 0, 0, canvas.width, canvas.height);

  // Dim entire screen
  ctx.fillStyle = "rgba(0, 0, 0, 0.52)";
  ctx.fillRect(0, 0, canvas.width, canvas.height);

  // Crosshair guides
  ctx.save();
  ctx.strokeStyle = "#38bdf8";
  ctx.setLineDash([4, 4]);
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(cx, 0);
  ctx.lineTo(cx, canvas.height);
  ctx.moveTo(0, cy);
  ctx.lineTo(canvas.width, cy);
  ctx.stroke();
  ctx.restore();

  if (!dragging) return;

  const x1 = Math.min(sx, cx);
  const y1 = Math.min(sy, cy);
  const w = Math.abs(cx - sx);
  const h = Math.abs(cy - sy);
  if (w < 2 || h < 2) return;

  // Bright un-dimmed cutout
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
  ctx.strokeStyle = "#f97316";
  ctx.lineWidth = 2;
  ctx.strokeRect(x1, y1, w, h);

  // Live W x H pill in physical pixels
  const pw = Math.round(w * scaleX());
  const ph = Math.round(h * scaleY());
  const label = `${pw} × ${ph} px`;
  ctx.font = '700 12px "Segoe UI", sans-serif';
  const tw = ctx.measureText(label).width + 16;
  const px = Math.min(x1 + w + 10, canvas.width - tw - 10);
  const py = Math.max(y1 - 28, 56);
  ctx.fillStyle = "#f97316";
  if (typeof ctx.roundRect === "function") {
    ctx.beginPath();
    ctx.roundRect(px, py, tw, 24, 6);
    ctx.fill();
  } else {
    ctx.fillRect(px, py, tw, 24);
  }
  ctx.fillStyle = "#ffffff";
  ctx.textBaseline = "middle";
  ctx.fillText(label, px + 8, py + 12);
}

canvas.addEventListener("mousemove", (e) => {
  cx = e.clientX;
  cy = e.clientY;
  scheduleDraw();
});

canvas.addEventListener("mousedown", (e) => {
  if (e.button !== 0) return;
  dragging = true;
  sx = e.clientX;
  sy = e.clientY;
  cx = e.clientX;
  cy = e.clientY;
  scheduleDraw();
});

canvas.addEventListener("mouseup", (e) => {
  if (!dragging || e.button !== 0) return;
  dragging = false;
  const x1 = Math.round(Math.min(sx, e.clientX) * scaleX());
  const y1 = Math.round(Math.min(sy, e.clientY) * scaleY());
  const w = Math.round(Math.abs(e.clientX - sx) * scaleX());
  const h = Math.round(Math.abs(e.clientY - sy) * scaleY());
  const autoCopy = localStorage.getItem("sniptray_auto_copy") !== "0";
  invoke("finish_overlay_selection_cmd", {
    x: x1,
    y: y1,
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
    const data = await invoke("get_overlay_data_cmd");
    imgW = data.width;
    imgH = data.height;
    if (data.mode === "scroll") {
      banner.textContent =
        "Select the area, then scroll manually or click Auto Scroll, and press Stop";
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
  // Tell the watchdog the overlay is up and running so it doesn't restore
  // the main window if something goes wrong.
  invoke("overlay_ready_cmd").catch(() => {});
})();