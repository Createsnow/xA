import assert from "node:assert/strict";
import test from "node:test";
import { closeImageWorkers, compressImage, embedImage, embedImageAsync } from "../src/image-embed.mjs";
import { isImageAttachment, looksLikeImageName } from "../src/media-kind.mjs";

const PNG_1X1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);

test("按扩展名和魔数识别图片与文档", () => {
  assert.equal(looksLikeImageName("现场截图.png"), true);
  assert.equal(looksLikeImageName("诊断日志.txt"), false);
  assert.equal(isImageAttachment("shot.png", Buffer.from("not-a-real-png")), true);
  assert.equal(isImageAttachment("log.txt", Buffer.from("plain")), false);
  assert.equal(isImageAttachment("no-ext", PNG_1X1), true);
});

test("可解码 PNG 压缩为 JPEG 再转 data URI", () => {
  const compressed = compressImage(PNG_1X1, "dot.png");
  assert.equal(compressed.mime, "image/jpeg");
  assert.equal(compressed.compressed, true);
  const embedded = embedImage("dot.png", PNG_1X1);
  assert.match(embedded.dataUri, /^data:image\/jpeg;base64,[A-Za-z0-9+/=]+$/);
  assert.equal(embedded.fileName, "dot.png");
  assert.equal(typeof embedded.encodedBytes, "number");
  assert.ok(embedded.encodedBytes > 0);
});

test("无法解码的图片回退为原字节 data URI", () => {
  const embedded = embedImage("坏图.png", Buffer.from("image-auto"));
  assert.match(embedded.dataUri, /^data:image\/png;base64,/);
  assert.equal(embedded.compressed, false);
  assert.equal(embedded.dataUri.endsWith(Buffer.from("image-auto").toString("base64")), true);
});

test("embedImageAsync 在 worker 线程压图且结果与同步一致，支持并发与坏图回退", async (t) => {
  t.after(() => closeImageWorkers());
  const expected = embedImage("dot.png", PNG_1X1);
  const [first, second, broken] = await Promise.all([
    embedImageAsync("dot.png", PNG_1X1),
    embedImageAsync("dot2.png", PNG_1X1),
    embedImageAsync("坏图.png", Buffer.from("image-auto")),
  ]);
  assert.deepEqual(first, expected);
  assert.equal(second.fileName, "dot2.png");
  assert.equal(second.compressed, true);
  assert.match(second.dataUri, /^data:image\/jpeg;base64,[A-Za-z0-9+/=]+$/);
  assert.equal(broken.compressed, false);
  assert.match(broken.dataUri, /^data:image\/png;base64,/);
  assert.equal(broken.dataUri.endsWith(Buffer.from("image-auto").toString("base64")), true);
});
