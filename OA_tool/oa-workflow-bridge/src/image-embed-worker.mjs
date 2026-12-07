import { parentPort } from "node:worker_threads";
import { embedImage } from "./image-embed.mjs";

if (parentPort) {
  parentPort.on("message", ({ id, fileName, bytes, options }) => {
    try {
      const buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      const result = embedImage(fileName, buffer, options);
      parentPort.postMessage({ id, ok: true, result });
    } catch (error) {
      parentPort.postMessage({ id, ok: false, message: error?.message || "Image compression failed" });
    }
  });
}
