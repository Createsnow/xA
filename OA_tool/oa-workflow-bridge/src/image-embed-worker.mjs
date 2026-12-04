import { parentPort } from "node:worker_threads";
import { embedImage } from "./image-embed.mjs";

if (parentPort) {
  parentPort.on("message", ({ id, fileName, bytes }) => {
    try {
      const result = embedImage(fileName, Buffer.from(bytes));
      parentPort.postMessage({ id, ok: true, result });
    } catch (error) {
      parentPort.postMessage({ id, ok: false, message: error?.message || "Image compression failed" });
    }
  });
}
