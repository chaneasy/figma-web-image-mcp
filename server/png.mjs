import zlib from "node:zlib";

const signature = Buffer.from("89504e470d0a1a0a", "hex");
const maxBytes = 32 * 1024 * 1024;
const depths = { 0: [1, 2, 4, 8, 16], 2: [8, 16], 3: [1, 2, 4, 8], 4: [8, 16], 6: [8, 16] };
const channels = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };
const adam7 = [
  [0, 0, 8, 8], [4, 0, 8, 8], [0, 4, 4, 8], [2, 0, 4, 4],
  [0, 2, 2, 4], [1, 0, 2, 2], [0, 1, 1, 2],
];

// Node 22.0 and 22.1 predate zlib.crc32.
let crcTable;
function crc32(bytes) {
  if (zlib.crc32) return zlib.crc32(bytes);
  crcTable ??= Uint32Array.from({ length: 256 }, (_, code) => {
    for (let i = 0; i < 8; ++i) code = (code >>> 1) ^ (code & 1 ? 0xedb88320 : 0);
    return code;
  });
  let crc = 0xffffffff;
  for (const byte of bytes) crc = crcTable[(crc ^ byte) & 255] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function check(condition) {
  if (!condition) throw new Error("PNG 格式错误或数据不完整。");
}

function checkScanlines(compressed, width, height, bits, interlaced) {
  const passes = interlaced ? adam7 : [[0, 0, 1, 1]];
  const rows = [];
  let size = 0;
  for (const [x, y, dx, dy] of passes) {
    const w = Math.ceil((width - x) / dx);
    const h = Math.ceil((height - y) / dy);
    if (w <= 0 || h <= 0) continue;
    const stride = 1 + Math.ceil(w * bits / 8);
    rows.push([h, stride]);
    size += stride * h;
  }
  check(size > 0 && size <= 64 * 1024 * 1024);
  const { buffer, engine } = zlib.inflateSync(compressed, { maxOutputLength: size, info: true });
  check(buffer.length === size && engine.bytesWritten === compressed.length);
  let offset = 0;
  for (const [count, stride] of rows) {
    for (let row = 0; row < count; row++, offset += stride) check(buffer[offset] <= 4);
  }
}

export function decodePng(base64) {
  check(typeof base64 === "string" && base64.length <= 4 * Math.ceil(maxBytes / 3));
  const png = Buffer.from(base64, "base64");
  check(png.length <= maxBytes && png.toString("base64") === base64);
  return validatePngBytes(png);
}

// Reference images are already binary. Avoid a base64 encode/decode round trip for each one.
export function validatePngBytes(png, { reference = false } = {}) {
  check(Buffer.isBuffer(png) && png.length <= maxBytes && png.subarray(0, 8).equals(signature));
  let width, height, depth, color, interlaced;
  let palette = false, ended = false, afterData = false;
  const chunks = [];
  for (let pos = 8; pos < png.length;) {
    check(pos + 12 <= png.length && !ended);
    const length = png.readUInt32BE(pos);
    const end = pos + 8 + length;
    check(end + 4 <= png.length);
    const type = png.toString("latin1", pos + 4, pos + 8);
    check(/^[a-zA-Z]{4}$/.test(type) && (pos !== 8 || type === "IHDR"));
    check(png.readUInt32BE(end) === crc32(png.subarray(pos + 4, end)));
    const data = png.subarray(pos + 8, end);
    if (type === "IHDR") {
      check(pos === 8 && length === 13);
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      depth = data[8];
      color = data[9];
      interlaced = data[12];
      check(width > 0 && height > 0 && width <= 8192 && height <= 8192);
      if (reference) check(width * height <= 36_000_000);
      check(depths[color]?.includes(depth) && !data[10] && !data[11] && interlaced <= 1);
    } else if (type === "PLTE") {
      check(!palette && !chunks.length && color !== 0 && color !== 4);
      check(length > 0 && length % 3 === 0 && length <= 768);
      check(color !== 3 || length / 3 <= 2 ** depth);
      palette = true;
    } else if (type === "IDAT") {
      check(!afterData && (color !== 3 || palette) && chunks.length < 65536);
      chunks.push(data);
    } else if (type === "IEND") {
      check(length === 0 && chunks.length);
      ended = true;
    } else {
      if (reference) check(!["acTL", "fcTL", "fdAT"].includes(type));
      check(/^[a-z]/.test(type)); // Reject unknown critical chunks.
      if (chunks.length) afterData = true;
    }
    pos = end + 4;
  }
  check(ended);
  // The platform codec decodes references from these same bytes in a separate bounded process.
  // Avoid expanding them twice and keep the stricter 64 MiB limit for returned images.
  if (!reference) checkScanlines(Buffer.concat(chunks), width, height, depth * channels[color], interlaced);
  return { png, width, height };
}
