import { Worker } from "node:worker_threads";
import jpeg from "jpeg-js";
import pngjs from "pngjs";
import { detectImageMime, mimeFromFileName } from "./media-kind.mjs";

const PNG = pngjs.PNG;
const MAX_EDGE = 1280;
const JPEG_QUALITIES = [72, 50, 40];
const MAX_OUTPUT_BYTES = 400 * 1024;
const MAX_WORKERS = 2;
const WORKER_IDLE_MS = 5_000;
const WORKER_TASK_TIMEOUT_MS = 30_000;
const WORKER_URL = new URL("./image-embed-worker.mjs", import.meta.url);

function decodeImage(bytes, mime) {
  if (mime === "image/png") {
    const png = PNG.sync.read(bytes);
    return { width: png.width, height: png.height, data: Buffer.from(png.data) };
  }
  if (mime === "image/jpeg") {
    const decoded = jpeg.decode(bytes, { maxMemoryUsageInMB: 64 });
    return { width: decoded.width, height: decoded.height, data: Buffer.from(decoded.data) };
  }
  return null;
}

function resizeRgba(image, maxEdge) {
  const scale = Math.min(1, maxEdge / Math.max(image.width, image.height));
  if (!Number.isFinite(scale) || scale >= 1) return image;
  const width = Math.max(1, Math.round(image.width * scale));
  const height = Math.max(1, Math.round(image.height * scale));
  const data = Buffer.alloc(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    const srcY = Math.min(image.height - 1, Math.floor((y * image.height) / height));
    for (let x = 0; x < width; x += 1) {
      const srcX = Math.min(image.width - 1, Math.floor((x * image.width) / width));
      image.data.copy(data, (y * width + x) * 4, (srcY * image.width + srcX) * 4, (srcY * image.width + srcX) * 4 + 4);
    }
  }
  return { width, height, data };
}

function encodeJpeg(image, quality) {
  return Buffer.from(jpeg.encode(image, quality).data);
}

function toDataUri(mime, bytes) {
  return `data:${mime};base64,${bytes.toString("base64")}`;
}

export function compressImage(bytes, fileName) {
  const original = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes || []);
  const detectedMime = detectImageMime(original) || mimeFromFileName(fileName);
  try {
    const decoded = decodeImage(original, detectedMime === "image/jpg" ? "image/jpeg" : detectedMime);
    if (!decoded?.width || !decoded?.height) {
      return { mime: detectedMime, bytes: original, compressed: false };
    }
    const resized = resizeRgba(decoded, MAX_EDGE);
    const resizedChanged = resized.width !== decoded.width || resized.height !== decoded.height;
    let best = encodeJpeg(resized, JPEG_QUALITIES[0]);
    for (const quality of JPEG_QUALITIES.slice(1)) {
      if (best.length <= MAX_OUTPUT_BYTES) break;
      const next = encodeJpeg(resized, quality);
      if (next.length < best.length) best = next;
    }
    if (!resizedChanged && detectedMime === "image/jpeg" && original.length <= best.length) {
      return { mime: "image/jpeg", bytes: original, compressed: false };
    }
    return { mime: "image/jpeg", bytes: best, compressed: true };
  } catch {
    return { mime: detectedMime, bytes: original, compressed: false };
  }
}

export function embedImage(fileName, bytes) {
  const original = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes || []);
  const compressed = compressImage(original, fileName);
  return {
    fileName: String(fileName || "image.jpg"),
    dataUri: toDataUri(compressed.mime || "image/jpeg", compressed.bytes),
    compressed: compressed.compressed,
    encodedBytes: compressed.bytes.length,
  };
}

function fallbackEmbed(fileName, original) {
  const detectedMime = detectImageMime(original) || mimeFromFileName(fileName) || "image/jpeg";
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
  slot.worker.postMessage({ id, fileName: task.fileName, bytes: transferable }, [transferable.buffer]);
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
 * worker 异常或超时时自动回退为原图 data URI，不中断建单。
 */
export function embedImageAsync(fileName, bytes) {
  const original = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes || []);
  const safeName = String(fileName || "image.jpg");
  return new Promise((resolve) => {
    taskQueue.push({ fileName: safeName, original, resolve });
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
