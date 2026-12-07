import assert from "node:assert/strict";
import test from "node:test";
import jpeg from "jpeg-js";
import pngjs from "pngjs";
import {
  closeImageWorkers,
  compressImage,
  computeTargetSize,
  embedImage,
  embedImageAsync,
  resizeRgba,
  resolveImageOptions,
} from "../src/image-embed.mjs";
import { isImageAttachment, looksLikeImageName } from "../src/media-kind.mjs";

const { PNG } = pngjs;

const PNG_1X1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);

function makePng(width, height, paint) {
  const png = new PNG({ width, height });
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const idx = (y * width + x) * 4;
      const [r, g, b, a = 255] = paint(x, y);
      png.data[idx] = r;
      png.data[idx + 1] = g;
      png.data[idx + 2] = b;
      png.data[idx + 3] = a;
    }
  }
  return PNG.sync.write(png);
}

function makeNoisyPng(width, height) {
  let seed = 20261207;
  return makePng(width, height, (x, y) => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return [
      ((x * 3) + ((seed >>> 24) & 0x7f)) & 0xff,
      ((y * 5) + ((seed >>> 16) & 0x7f)) & 0xff,
      (((x + y) * 7) + ((seed >>> 8) & 0x7f)) & 0xff,
      255,
    ];
  });
}

test("按扩展名和魔数识别图片与文档", () => {
  assert.equal(looksLikeImageName("现场截图.png"), true);
  assert.equal(looksLikeImageName("诊断日志.txt"), false);
  assert.equal(isImageAttachment("shot.png", Buffer.from("not-a-real-png")), true);
  assert.equal(isImageAttachment("log.txt", Buffer.from("plain")), false);
  assert.equal(isImageAttachment("no-ext", PNG_1X1), true);
});

test("体积未超预算的小 PNG / JPEG 原样直通，保留无损画质", () => {
  const smallPng = makePng(64, 32, (x, y) => (x === 10 || y === 10 ? [20, 20, 20, 255] : [255, 255, 255, 255]));
  const compressedPng = compressImage(smallPng, "screenshot.png");
  assert.equal(compressedPng.mime, "image/png");
  assert.equal(compressedPng.compressed, false);
  assert.equal(compressedPng.bytes.equals(smallPng), true);

  const embeddedPng = embedImage("screenshot.png", smallPng);
  assert.match(embeddedPng.dataUri, /^data:image\/png;base64,[A-Za-z0-9+/=]+$/);
  assert.equal(embeddedPng.compressed, false);
  assert.equal(embeddedPng.encodedBytes, smallPng.length);

  const rawJpg = Buffer.from(jpeg.encode({ width: 32, height: 32, data: Buffer.alloc(32 * 32 * 4, 200) }, 90).data);
  const compressedJpg = compressImage(rawJpg, "photo.jpg");
  assert.equal(compressedJpg.mime, "image/jpeg");
  assert.equal(compressedJpg.compressed, false);
  assert.equal(compressedJpg.bytes.equals(rawJpg), true);
});

test("超过预算的 PNG 压缩为更小的 JPEG，且透明底按白底合成不发黑", () => {
  // 左半边全透明 (0,0,0,0)，右半边半透明蓝 (0,0,255,128) + 高频噪点保证体积触发压缩
  const bigTransparentPng = makePng(240, 240, (x, y) => {
    if (x < 60 && y < 60) return [0, 0, 0, 0];
    if (x >= 60 && x < 120 && y < 60) return [0, 0, 255, 128];
    const v = ((x * 73 + y * 137 + x * y * 19) & 0xff);
    return [v, (v * 3) & 0xff, (v * 7) & 0xff, 255];
  });
  const compressed = compressImage(bigTransparentPng, "transparent.png", { maxOutputBytes: 4096 });
  assert.equal(compressed.mime, "image/jpeg");
  assert.equal(compressed.compressed, true);
  assert.ok(compressed.bytes.length < bigTransparentPng.length);

  const decoded = jpeg.decode(compressed.bytes);
  // 原透明区域 (20, 20) 应合成为接近纯白，而不是黑色 (0, 0, 0)
  const whiteIdx = (20 * decoded.width + 20) * 4;
  assert.ok(decoded.data[whiteIdx] > 235, `expected R>235 got ${decoded.data[whiteIdx]}`);
  assert.ok(decoded.data[whiteIdx + 1] > 235, `expected G>235 got ${decoded.data[whiteIdx + 1]}`);
  assert.ok(decoded.data[whiteIdx + 2] > 235, `expected B>235 got ${decoded.data[whiteIdx + 2]}`);

  // 原半透明蓝区域 (90, 20) 应合成为浅蓝 (~127, ~127, 255)
  const blendIdx = (20 * decoded.width + 90) * 4;
  assert.ok(decoded.data[blendIdx] > 100 && decoded.data[blendIdx] < 155);
  assert.ok(decoded.data[blendIdx + 1] > 100 && decoded.data[blendIdx + 1] < 155);
  assert.ok(decoded.data[blendIdx + 2] > 235);
});

test("重编码结果不小于原图时保留原图，避免越压越大且画质下降", () => {
  const data = Buffer.alloc(128 * 128 * 4, 255);
  for (let y = 0; y < 128; y += 1) {
    for (let x = 0; x < 128; x += 1) {
      const idx = (y * 128 + x) * 4;
      data[idx] = (x * 17 + y * 31) & 0xff;
      data[idx + 1] = (x * 13 + y * 29) & 0xff;
      data[idx + 2] = (x * 7 + y * 43) & 0xff;
    }
  }
  const lowQualityJpg = Buffer.from(jpeg.encode({ width: 128, height: 128, data }, 35).data);
  // 设极小阈值强制走重编分支：原图本身 Q=35 很小，按 Q=85/78/70 重编反而更大，必须回退保留原图
  const result = compressImage(lowQualityJpg, "already-small.jpg", { maxOutputBytes: 100 });
  assert.equal(result.mime, "image/jpeg");
  assert.equal(result.compressed, false);
  assert.equal(result.bytes.equals(lowQualityJpg), true);
});

test("computeTargetSize 保留 1080p 与手机单屏原尺寸，长截图保护短边不被压糊", () => {
  assert.deepEqual(computeTargetSize(1920, 1080), { width: 1920, height: 1080, scale: 1 });
  assert.deepEqual(computeTargetSize(1170, 2532), { width: 1170, height: 2532, scale: 1 });

  // 4K 截屏按像素预算缩到 ~2385x1342，远清晰于旧版 1280x720
  const uhd = computeTargetSize(3840, 2160);
  assert.ok(uhd.width >= 2300 && uhd.width <= 2450);
  assert.ok(uhd.height >= 1300 && uhd.height <= 1400);

  // 1080x4500 长截图：短边保持 >= 900px（旧版会被压到 307x1280）
  const longShot = computeTargetSize(1080, 4500);
  assert.equal(longShot.width, 900);
  assert.equal(longShot.height, 3750);

  // 1080x7000 超长截图：短边仍受保护在 900px，长边 <= 6144
  const veryLong = computeTargetSize(1080, 7000);
  assert.equal(veryLong.width, 900);
  assert.ok(veryLong.height <= 6144 && veryLong.height >= 5800);

  // 3440x1440 超宽表格截图：宽度远大于旧版 1280
  const ultraWide = computeTargetSize(3440, 1440);
  assert.ok(ultraWide.width >= 2700 && ultraWide.height >= 1100);

  // 4032x3024 12MP 照片：缩到 ~2066x1549
  const photo = computeTargetSize(4032, 3024);
  assert.ok(photo.width >= 2000 && photo.width <= 2100);
  assert.ok(photo.height >= 1500 && photo.height <= 1600);
});

test("区域平均下采样保留 1px 细线且纯色不漂移", () => {
  // 构造 8x8 白底，在奇数行 y=1 和奇数列 x=1 画 1px 纯黑线；2x 缩小为 4x4。
  // 旧版最近邻只取偶数坐标 (0,2,4,6) 会让整条黑线彻底消失，区域平均必须保留灰线。
  const data = Buffer.alloc(8 * 8 * 4, 255);
  for (let i = 0; i < 8; i += 1) {
    const rowIdx = (1 * 8 + i) * 4;
    data[rowIdx] = 0;
    data[rowIdx + 1] = 0;
    data[rowIdx + 2] = 0;
    const colIdx = (i * 8 + 1) * 4;
    data[colIdx] = 0;
    data[colIdx + 1] = 0;
    data[colIdx + 2] = 0;
  }
  const resized = resizeRgba({ width: 8, height: 8, data }, 4, 4);
  assert.equal(resized.width, 4);
  assert.equal(resized.height, 4);
  // (0,0) 覆盖原图 (0..1, 0..1)，其中 3 个黑像素 1 个白像素 -> 255/4 ≈ 64
  assert.equal(resized.data[0], 64);
  // (2,0) 覆盖原图 (4..5, 0..1)，其中 2 个黑像素 2 个白像素 -> 128（细横线得以保留）
  assert.equal(resized.data[(0 * 4 + 2) * 4], 128);
  // (0,2) 覆盖原图 (0..1, 4..5)，其中 2 个黑像素 2 个白像素 -> 128（细竖线得以保留）
  assert.equal(resized.data[(2 * 4 + 0) * 4], 128);
  // (2,2) 纯白区保持 255
  assert.equal(resized.data[(2 * 4 + 2) * 4], 255);

  // 非整数倍缩放纯色图不应出现亮度漂移
  const solidData = Buffer.alloc(13 * 11 * 4);
  for (let i = 0; i < solidData.length; i += 4) {
    solidData[i] = 42;
    solidData[i + 1] = 137;
    solidData[i + 2] = 211;
    solidData[i + 3] = 255;
  }
  const solidResized = resizeRgba({ width: 13, height: 11, data: solidData }, 5, 7);
  for (let i = 0; i < solidResized.data.length; i += 4) {
    assert.equal(solidResized.data[i], 42);
    assert.equal(solidResized.data[i + 1], 137);
    assert.equal(solidResized.data[i + 2], 211);
    assert.equal(solidResized.data[i + 3], 255);
  }
});

test("resolveImageOptions 支持环境变量微调并忽略非法值", () => {
  const custom = resolveImageOptions({}, {
    OA_IMAGE_MAX_BYTES: "1048576",
    OA_IMAGE_MAX_PIXELS: "4000000",
    OA_IMAGE_MAX_LONG_EDGE: "8192",
    OA_IMAGE_MIN_SHORT_EDGE: "1080",
  });
  assert.equal(custom.maxOutputBytes, 1048576);
  assert.equal(custom.maxPixels, 4000000);
  assert.equal(custom.maxLongEdge, 8192);
  assert.equal(custom.minShortEdge, 1080);

  const fallback = resolveImageOptions({}, {
    OA_IMAGE_MAX_BYTES: "-5",
    OA_IMAGE_MAX_PIXELS: "abc",
  });
  assert.equal(fallback.maxOutputBytes, 900 * 1024);
  assert.equal(fallback.maxPixels, 3_200_000);
});

test("无法解码的图片回退为原字节 data URI（含超预算坏图）", () => {
  const smallBroken = embedImage("坏图.png", Buffer.from("image-auto"));
  assert.match(smallBroken.dataUri, /^data:image\/png;base64,/);
  assert.equal(smallBroken.compressed, false);
  assert.equal(smallBroken.dataUri.endsWith(Buffer.from("image-auto").toString("base64")), true);

  const bigBrokenBytes = Buffer.alloc(16 * 1024, 0x41);
  const bigBroken = embedImage("大坏图.png", bigBrokenBytes, { maxOutputBytes: 4096 });
  assert.match(bigBroken.dataUri, /^data:image\/png;base64,/);
  assert.equal(bigBroken.compressed, false);
  assert.equal(bigBroken.encodedBytes, bigBrokenBytes.length);
});

test("embedImageAsync 在小图直通与大图 worker 线程压图上与同步结果一致，支持并发与坏图回退", async (t) => {
  t.after(() => closeImageWorkers());
  const noisyPng = makeNoisyPng(320, 240);
  const opts = { maxOutputBytes: 8 * 1024 };
  const expectedSmall = embedImage("dot.png", PNG_1X1);
  const expectedBig = embedImage("big.png", noisyPng, opts);

  const [small, big1, big2, broken] = await Promise.all([
    embedImageAsync("dot.png", PNG_1X1),
    embedImageAsync("big.png", noisyPng, opts),
    embedImageAsync("big2.png", noisyPng, opts),
    embedImageAsync("坏图.png", Buffer.alloc(16 * 1024, 0x42), opts),
  ]);

  assert.deepEqual(small, expectedSmall);
  assert.equal(small.compressed, false);
  assert.match(small.dataUri, /^data:image\/png;base64,/);

  assert.deepEqual(big1, expectedBig);
  assert.equal(big1.compressed, true);
  assert.match(big1.dataUri, /^data:image\/jpeg;base64,/);
  assert.ok(big1.encodedBytes < noisyPng.length);

  assert.equal(big2.fileName, "big2.png");
  assert.equal(big2.compressed, true);
  assert.match(big2.dataUri, /^data:image\/jpeg;base64,/);

  assert.equal(broken.compressed, false);
  assert.match(broken.dataUri, /^data:image\/png;base64,/);
});
