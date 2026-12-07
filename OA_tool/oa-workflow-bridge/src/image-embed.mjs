import { Worker } from "node:worker_threads";
import jpeg from "jpeg-js";
import pngjs from "pngjs";
import { detectImageMime, mimeFromFileName } from "./media-kind.mjs";

const PNG = pngjs.PNG;
const DEFAULT_MAX_OUTPUT_BYTES = 900 * 1024;
const DEFAULT_MAX_PIXELS = 3_200_000;
const DEFAULT_MAX_LONG_EDGE = 6144;
const DEFAULT_MIN_SHORT_EDGE = 900;
const PROTECTED_PIXELS_RATIO = 1.875; // 默认 3.2MP -> 6.0MP，保护长截图短边不被压太窄
const JPEG_QUALITIES = Object.freeze([85, 78, 70]);
const JPEG_DECODE_MAX_MEMORY_MB = 256;
const JPEG_DECODE_MAX_RESOLUTION_MP = 30;
const MAX_WORKERS = 2;
const WORKER_IDLE_MS = 5_000;
const WORKER_TASK_TIMEOUT_MS = 30_000;
const WORKER_URL = new URL("./image-embed-worker.mjs", import.meta.url);

function positiveIntOr(value, fallback) {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

function normalizeMime(mime) {
  const text = String(mime || "").trim().toLowerCase();
  return text === "image/jpg" ? "image/jpeg" : text;
}

export function resolveImageOptions(options = {}, env = process.env) {
  const maxOutputBytes = positiveIntOr(
    options?.maxOutputBytes ?? env?.OA_IMAGE_MAX_BYTES,
    DEFAULT_MAX_OUTPUT_BYTES,
  );
  const maxPixels = positiveIntOr(
    options?.maxPixels ?? env?.OA_IMAGE_MAX_PIXELS,
    DEFAULT_MAX_PIXELS,
  );
  const maxLongEdge = positiveIntOr(
    options?.maxLongEdge ?? env?.OA_IMAGE_MAX_LONG_EDGE,
    DEFAULT_MAX_LONG_EDGE,
  );
  const minShortEdge = positiveIntOr(
    options?.minShortEdge ?? env?.OA_IMAGE_MIN_SHORT_EDGE,
    DEFAULT_MIN_SHORT_EDGE,
  );
  const maxProtectedPixels = Math.max(
    maxPixels,
    positiveIntOr(options?.maxProtectedPixels, Math.round(maxPixels * PROTECTED_PIXELS_RATIO)),
  );
  return { maxOutputBytes, maxPixels, maxLongEdge, minShortEdge, maxProtectedPixels };
}

function clampByte(value) {
  if (value <= 0) return 0;
  if (value >= 255) return 255;
  return value;
}

/** 透明 PNG 转 JPEG 前先按白底合成，避免 jpeg-js 忽略 Alpha 导致透明区发黑。 */
function flattenAlphaOnWhite(data) {
  for (let i = 0; i < data.length; i += 4) {
    const alpha = data[i + 3];
    if (alpha === 255) continue;
    if (alpha === 0) {
      data[i] = 255;
      data[i + 1] = 255;
      data[i + 2] = 255;
      data[i + 3] = 255;
      continue;
    }
    const invAlpha = 255 - alpha;
    data[i] = Math.round((data[i] * alpha + 255 * invAlpha) / 255);
    data[i + 1] = Math.round((data[i + 1] * alpha + 255 * invAlpha) / 255);
    data[i + 2] = Math.round((data[i + 2] * alpha + 255 * invAlpha) / 255);
    data[i + 3] = 255;
  }
}

function decodeImage(bytes, mime) {
  if (mime === "image/png") {
    const png = PNG.sync.read(bytes);
    flattenAlphaOnWhite(png.data);
    return { width: png.width, height: png.height, data: png.data };
  }
  if (mime === "image/jpeg") {
    const decoded = jpeg.decode(bytes, {
      maxMemoryUsageInMB: JPEG_DECODE_MAX_MEMORY_MB,
      maxResolutionInMP: JPEG_DECODE_MAX_RESOLUTION_MP,
    });
    return { width: decoded.width, height: decoded.height, data: decoded.data };
  }
  return null;
}

/**
 * 按像素预算 + 长边硬上限计算目标尺寸，并为长截图/超宽图做短边保护：
 * 1080p / 手机单屏截屏尽量不缩；长截图避免被按长边硬压到三四百像素宽。
 */
export function computeTargetSize(width, height, options = {}) {
  const { maxPixels, maxLongEdge, minShortEdge, maxProtectedPixels } = resolveImageOptions(options);
  if (!width || !height) return { width, height, scale: 1 };
  const pixels = width * height;
  const longEdge = Math.max(width, height);
  const shortEdge = Math.min(width, height);

  const pixelScale = pixels > maxPixels ? Math.sqrt(maxPixels / pixels) : 1;
  const edgeScale = longEdge > maxLongEdge ? maxLongEdge / longEdge : 1;
  let scale = Math.min(1, pixelScale, edgeScale);

  if (scale < 1 && shortEdge * scale < minShortEdge) {
    const targetShort = Math.min(shortEdge, minShortEdge);
    const shortScale = targetShort / shortEdge;
    const hardPixelScale = pixels > maxProtectedPixels ? Math.sqrt(maxProtectedPixels / pixels) : 1;
    const cappedShortScale = Math.min(1, shortScale, edgeScale, hardPixelScale);
    if (cappedShortScale > scale) scale = cappedShortScale;
  }

  if (!Number.isFinite(scale) || scale >= 1) {
    return { width, height, scale: 1 };
  }
  return {
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
    scale,
  };
}

function buildHorizontalAreaPlan(srcW, dstW) {
  const scaleX = srcW / dstW;
  const ix0 = new Int32Array(dstW);
  const ix1 = new Int32Array(dstW);
  const wLeft = new Float64Array(dstW);
  const wRight = new Float64Array(dstW);
  const inv = new Float64Array(dstW);
  for (let x = 0; x < dstW; x += 1) {
    const x0 = x * scaleX;
    const x1 = x === dstW - 1 ? srcW : Math.min(srcW, (x + 1) * scaleX);
    const start = Math.floor(x0);
    const end = Math.max(start, Math.min(srcW - 1, Math.floor(x1 - 1e-9)));
    ix0[x] = start;
    ix1[x] = end;
    wLeft[x] = start === end ? x1 - x0 : start + 1 - x0;
    wRight[x] = start === end ? 0 : x1 - end;
    inv[x] = 1 / (x1 - x0);
  }
  return { ix0, ix1, wLeft, wRight, inv };
}

function resampleRowHorizontal(srcData, srcW, sy, dstW, plan, outRow) {
  const rowOffset = sy * srcW * 4;
  const { ix0, ix1, wLeft, wRight, inv } = plan;
  for (let x = 0; x < dstW; x += 1) {
    const start = ix0[x];
    const end = ix1[x];
    const pStart = rowOffset + start * 4;
    const wl = wLeft[x];
    let r = srcData[pStart] * wl;
    let g = srcData[pStart + 1] * wl;
    let b = srcData[pStart + 2] * wl;
    for (let sx = start + 1; sx < end; sx += 1) {
      const p = rowOffset + sx * 4;
      r += srcData[p];
      g += srcData[p + 1];
      b += srcData[p + 2];
    }
    if (end > start) {
      const pEnd = rowOffset + end * 4;
      const wr = wRight[x];
      r += srcData[pEnd] * wr;
      g += srcData[pEnd + 1] * wr;
      b += srcData[pEnd + 2] * wr;
    }
    const scale = inv[x];
    const out = x * 3;
    outRow[out] = r * scale;
    outRow[out + 1] = g * scale;
    outRow[out + 2] = b * scale;
  }
}

/**
 * 流式两趟可分离区域平均（Area/Box）下采样：
 * 相比最近邻抽点保留细字体笔画与抗锯齿，且仅需 O(dstWidth) 临时内存。
 */
export function resizeRgba(image, targetWidth, targetHeight) {
  const srcW = image.width;
  const srcH = image.height;
  const dstW = Math.max(1, Math.min(srcW, Math.round(targetWidth)));
  const dstH = Math.max(1, Math.min(srcH, Math.round(targetHeight)));
  if (dstW === srcW && dstH === srcH) return image;

  const srcData = image.data;
  const dstData = Buffer.alloc(dstW * dstH * 4);
  const hPlan = buildHorizontalAreaPlan(srcW, dstW);
  const cachedRow = new Float64Array(dstW * 3);
  const accRow = new Float64Array(dstW * 3);
  let cachedSy = -1;
  const scaleY = srcH / dstH;

  for (let y = 0; y < dstH; y += 1) {
    const y0 = y * scaleY;
    const y1 = y === dstH - 1 ? srcH : Math.min(srcH, (y + 1) * scaleY);
    const iy0 = Math.floor(y0);
    const iy1 = Math.max(iy0, Math.min(srcH - 1, Math.floor(y1 - 1e-9)));
    const invY = 1 / (y1 - y0);
    accRow.fill(0);

    for (let sy = iy0; sy <= iy1; sy += 1) {
      const wy = iy0 === iy1
        ? y1 - y0
        : (sy === iy0 ? iy0 + 1 - y0 : (sy === iy1 ? y1 - iy1 : 1));
      if (cachedSy !== sy) {
        resampleRowHorizontal(srcData, srcW, sy, dstW, hPlan, cachedRow);
        cachedSy = sy;
      }
      for (let i = 0; i < accRow.length; i += 1) {
        accRow[i] += cachedRow[i] * wy;
      }
    }

    const rowOut = y * dstW * 4;
    for (let x = 0; x < dstW; x += 1) {
      const p = rowOut + x * 4;
      const k = x * 3;
      dstData[p] = clampByte(Math.round(accRow[k] * invY));
      dstData[p + 1] = clampByte(Math.round(accRow[k + 1] * invY));
      dstData[p + 2] = clampByte(Math.round(accRow[k + 2] * invY));
      dstData[p + 3] = 255;
    }
  }

  return { width: dstW, height: dstH, data: dstData };
}

function encodeJpeg(image, quality) {
  return Buffer.from(jpeg.encode(image, quality).data);
}

function toDataUri(mime, bytes) {
  return `data:${mime};base64,${bytes.toString("base64")}`;
}

export function compressImage(bytes, fileName, options = {}) {
  const original = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes || []);
  const detectedMime = normalizeMime(detectImageMime(original) || mimeFromFileName(fileName));
  const resolved = resolveImageOptions(options);

  // 小图原样直通：PNG 保持无损清晰与透明通道，JPEG 避免二次有损重编码与 EXIF 丢失。
  if (original.length <= resolved.maxOutputBytes) {
    return { mime: detectedMime, bytes: original, compressed: false };
  }

  try {
    const decoded = decodeImage(original, detectedMime);
    if (!decoded?.width || !decoded?.height) {
      return { mime: detectedMime, bytes: original, compressed: false };
    }
    const target = computeTargetSize(decoded.width, decoded.height, resolved);
    const resized = resizeRgba(decoded, target.width, target.height);
    let best = encodeJpeg(resized, JPEG_QUALITIES[0]);
    for (const quality of JPEG_QUALITIES.slice(1)) {
      if (best.length <= resolved.maxOutputBytes) break;
      const next = encodeJpeg(resized, quality);
      if (next.length < best.length) best = next;
    }
    if (original.length <= best.length) {
      return { mime: detectedMime, bytes: original, compressed: false };
    }
    return { mime: "image/jpeg", bytes: best, compressed: true };
  } catch {
    return { mime: detectedMime, bytes: original, compressed: false };
  }
}

export function embedImage(fileName, bytes, options = {}) {
  const original = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes || []);
  const compressed = compressImage(original, fileName, options);
  return {
    fileName: String(fileName || "image.jpg"),
    dataUri: toDataUri(compressed.mime || "image/jpeg", compressed.bytes),
    compressed: compressed.compressed,
    encodedBytes: compressed.bytes.length,
  };
}

function fallbackEmbed(fileName, original) {
  const detectedMime = normalizeMime(detectImageMime(original) || mimeFromFileName(fileName)) || "image/jpeg";
  return {
    fileName: String(fileName || "image.jpg"),
    dataUri: toDataUri(detectedMime, original),
    compressed: false,
    encodedBytes: original.length,
  };
}

const workerPool = [];
const taskQueue = [];
let nextTaskId = 1;

function removeSlot(slot) {
  if (slot.idleTimer) {
    clearTimeout(slot.idleTimer);
    slot.idleTimer = null;
  }
  const index = workerPool.indexOf(slot);
  if (index >= 0) workerPool.splice(index, 1);
}

function scheduleIdleShutdown(slot) {
  if (slot.idleTimer) clearTimeout(slot.idleTimer);
  slot.worker.unref();
  slot.idleTimer = setTimeout(() => {
    if (slot.busy) return;
    removeSlot(slot);
    void slot.worker.terminate().catch(() => {});
  }, WORKER_IDLE_MS);
  slot.idleTimer.unref?.();
}

function finishTask(slot, result) {
  const current = slot.current;
  if (!current) return;
  slot.current = null;
  slot.busy = false;
  clearTimeout(current.timer);
  current.resolve(result);
}

function failSlot(slot) {
  const current = slot.current;
  removeSlot(slot);
  if (current) {
    slot.current = null;
    slot.busy = false;
    clearTimeout(current.timer);
    current.resolve(fallbackEmbed(current.fileName, current.original));
  }
  void slot.worker.terminate().catch(() => {});
  drainQueue();
}

function spawnWorkerSlot() {
  const worker = new Worker(WORKER_URL);
  const slot = { worker, busy: false, idleTimer: null, current: null };
  worker.on("message", (msg) => {
    if (!slot.current || msg?.id !== slot.current.id) return;
    const { fileName, original } = slot.current;
    const result = msg?.ok && msg.result ? msg.result : fallbackEmbed(fileName, original);
    finishTask(slot, result);
    if (taskQueue.length) {
      drainQueue();
    } else {
      scheduleIdleShutdown(slot);
    }
  });
  worker.on("error", () => failSlot(slot));
  worker.on("exit", () => {
    if (workerPool.includes(slot) || slot.current) failSlot(slot);
  });
  workerPool.push(slot);
  return slot;
}

function dispatch(slot, task) {
  if (slot.idleTimer) {
    clearTimeout(slot.idleTimer);
    slot.idleTimer = null;
  }
  slot.busy = true;
  slot.worker.ref();
  const id = nextTaskId++;
  const timer = setTimeout(() => failSlot(slot), WORKER_TASK_TIMEOUT_MS);
  timer.unref?.();
  slot.current = { id, fileName: task.fileName, original: task.original, resolve: task.resolve, timer };
  // 拷贝到独立 ArrayBuffer 再转移，避免 detach Node Buffer 共享内存池。
  const transferable = new Uint8Array(task.original.length);
  transferable.set(task.original);
  slot.worker.postMessage(
    { id, fileName: task.fileName, bytes: transferable, options: task.options },
    [transferable.buffer],
  );
}

function drainQueue() {
  while (taskQueue.length) {
    let slot = workerPool.find((item) => !item.busy);
    if (!slot && workerPool.length < MAX_WORKERS) {
      slot = spawnWorkerSlot();
    }
    if (!slot) return;
    dispatch(slot, taskQueue.shift());
  }
}

/**
 * 在 worker_threads 里异步压图，避免大尺寸 PNG/JPEG 纯 JS 编解码阻塞 Gateway 单进程事件循环。
 * 小图（<= maxOutputBytes）直接在主线程原样转 data URI，免去无谓的 worker 唤醒与拷贝；
 * worker 异常或超时时自动回退为原图 data URI，不中断建单。
 */
export function embedImageAsync(fileName, bytes, options = {}) {
  const original = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes || []);
  const safeName = String(fileName || "image.jpg");
  const resolved = resolveImageOptions(options);
  if (original.length <= resolved.maxOutputBytes) {
    return Promise.resolve(embedImage(safeName, original, resolved));
  }
  return new Promise((resolve) => {
    taskQueue.push({ fileName: safeName, original, options: resolved, resolve });
    drainQueue();
  });
}

/** 关闭常驻压图 worker（Gateway 停机或测试清理用）。 */
export async function closeImageWorkers() {
  const pending = taskQueue.splice(0, taskQueue.length);
  for (const task of pending) {
    task.resolve(fallbackEmbed(task.fileName, task.original));
  }
  const slots = workerPool.splice(0, workerPool.length);
  await Promise.all(slots.map(async (slot) => {
    if (slot.idleTimer) clearTimeout(slot.idleTimer);
    if (slot.current) {
      clearTimeout(slot.current.timer);
      slot.current.resolve(fallbackEmbed(slot.current.fileName, slot.current.original));
      slot.current = null;
    }
    await slot.worker.terminate().catch(() => {});
  }));
}
