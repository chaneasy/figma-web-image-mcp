import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { progress } from "./progress.mjs";
import { spawnSync, execFile } from "node:child_process";
import { REFERENCE_LIMITS } from "./config.mjs";
import { decodePng, validatePngBytes } from "./png.mjs";

export function referenceError(code, referenceIndex, message) {
  return Object.assign(new Error(message), {code, details: {
    ...(referenceIndex && {referenceIndex}), step: "prepare", generationSubmitted: false,
  }});
}

export function checkReferencePaths(paths) {
  if (paths === undefined) return;
  if (!Array.isArray(paths) || !paths.length || paths.length > REFERENCE_LIMITS.count) {
    throw referenceError("REFERENCE_LIMIT", null, "请按顺序提供 1 至 8 张参考图。纯文生图时请省略 reference_images。");
  }
  for (let i = 0; i < paths.length; i++) {
    const file = paths[i];
    const local = typeof file === "string" && path.isAbsolute(file) && !/[\x00-\x1f]/.test(file) &&
      (process.platform !== "win32" || (/^[a-z]:[\\/]/i.test(file) &&
       !/[<>:"|?*]/.test(file.slice(2)) && !file.slice(3).split(/[\\/]/).some(p =>
        /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(p) || /[. ]$/.test(p))));
    if (!local || !/\.(png|jpe?g|webp)$/i.test(file)) {
      throw referenceError("INVALID_REFERENCE", i+1, "第 " + (i+1) + " 张参考图须为本地 PNG、JPEG 或 WebP 文件的绝对路径。");
    }
  }
}

function animatedWebP(bytes) {
  return bytes.toString("latin1", 12, 16) === "VP8X" && Boolean(bytes[20] & 0x02);
}

function detect(bytes) {
  if (bytes.subarray(0,8).equals(Buffer.from("89504e470d0a1a0a","hex"))) return "png";
  if (bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255 &&
      bytes.at(-2) === 255 && bytes.at(-1) === 217) return "jpeg";
  if (bytes.toString("ascii",0,4) === "RIFF" && bytes.toString("ascii",8,12) === "WEBP" &&
      bytes.readUInt32LE(4) + 8 === bytes.length) return "webp";
  return null;
}

// Display dimensions only. The platform decoder independently enforces the pixel limit.
function dimensions(bytes) {
  const format = detect(bytes);
  if (format === "png") return [bytes.readUInt32BE(16), bytes.readUInt32BE(20)];
  if (format === "webp") {
    const type = bytes.toString("latin1", 12, 16);
    if (type === "VP8X") return [bytes.readUIntLE(24,3)+1, bytes.readUIntLE(27,3)+1];
    if (type === "VP8 ") return [bytes.readUInt16LE(26)&0x3fff, bytes.readUInt16LE(28)&0x3fff];
    if (type === "VP8L") {
      const packed = bytes.readUInt32LE(21);
      return [(packed&0x3fff)+1, ((packed>>>14)&0x3fff)+1];
    }
  }
  if (format === "jpeg") {
    for (let i = 2; i+8 < bytes.length && bytes[i] === 0xff;) {
      while (bytes[i] === 0xff) i++;
      const marker = bytes[i++];
      if (marker === 0xda || i+7 > bytes.length) break;
      const len = bytes.readUInt16BE(i);
      if (len < 2 || i+len > bytes.length) break;
      if (marker >= 0xc0 && marker <= 0xcf && ![0xc4,0xc8,0xcc].includes(marker)) {
        return [bytes.readUInt16BE(i+5), bytes.readUInt16BE(i+3)];
      }
      i += len;
    }
  }
}

// Each helper receives only bytes via stdin and returns little-endian length-prefixed frames.
function codec(asResult) {
  const mode = asResult ? "result" : "reference";
  if (process.platform === "darwin") {
    return ["/usr/bin/osascript", "-l", "JavaScript", fileURLToPath(new URL("./image-codec-mac.js", import.meta.url)), mode];
  }
  if (process.platform === "linux") {
    return ["python3", "-I", fileURLToPath(new URL("./image-codec.py", import.meta.url)), mode];
  }
  const script = fs.readFileSync(new URL("./image-codec.ps1", import.meta.url), "utf8");
  const command = "$asResult=$" + (asResult ? "true" : "false") + "\n" + script;
  return ["powershell.exe", "-NoProfile", "-NonInteractive", "-Command", command];
}

export function convert(bytes, asResult) {
  const [program, ...args] = codec(asResult);
  const proc = spawnSync(program, args,
    { input: bytes, timeout: 30000, windowsHide: true, maxBuffer: 34*1024*1024 });
  if (proc.error || proc.status !== 0) throw new Error("Image decoder unavailable");
  return unpack(proc.stdout, asResult);
}

// Keep MCP responsive while each platform codec runs. Limit to one full-size frame at a time.
function convertReference(bytes) {
  const [program, ...args] = codec(false);
  return new Promise((resolve, reject) => {
    const child = execFile(program, args, { encoding: "buffer", timeout: 30000, windowsHide: true,
      maxBuffer: 34*1024*1024 }, (error, stdout) => {
      if (error) return reject(error);
      try { resolve(unpack(stdout, false)); } catch (failure) { reject(failure); }
    });
    child.stdin.on("error", reject);
    child.stdin.end(bytes);
  });
}

function unpack(output, asResult) {
  let cursor = 0;
  function read() {
    const len = output.readUInt32LE(cursor);
    cursor += 4;
    if (!len || cursor + len > output.length) throw new Error("Incomplete image");
    const buffer = output.subarray(cursor,cursor+len);
    cursor += len;
    return buffer;
  }
  const data = read(), thumbnail = asResult ? null : read();
  if (cursor !== output.length || !["jpeg","png"].includes(detect(data)) ||
      (thumbnail && detect(thumbnail) !== "png")) throw new Error("Invalid codec output");
  return {data, thumbnail, mime: "image/" + detect(data)};
}

export function orderedReferences(paths, order) {
  checkReferencePaths(paths);
  if (order === undefined) return paths?.map((_, i) => i + 1) ?? [];
  if (!paths || !Array.isArray(order) || order.length !== paths.length ||
      new Set(order).size !== paths.length || order.some(n => !Number.isInteger(n) || n < 1 || n > paths.length)) {
    throw referenceError("INVALID_REFERENCE_ORDER", null, "排序需包含每个原图编号且仅出现一次，例如 [2,1,3]。未上传图片。");
  }
  return order;
}

export function previewId(items) {
  return createHash("sha256").update(items.map(item => item.digest).join(":")).digest("hex");
}

export async function prepareReferenceImages(paths, order, expected) {
  const sequence = orderedReferences(paths, order);
  const items = [];
  let readSize = 0, uploadSize = 0;
  for (const originalIndex of sequence) {
    const index = items.length + 1;
    const file = paths[originalIndex - 1];
    progress("prepare", "正在本地检查第 " + index + "/" + paths.length + " 张参考图（原图 " + originalIndex + "）");
    let bytes;
    try {
      const stat = fs.lstatSync(file);
      if (!stat.isFile() || stat.isSymbolicLink() || !stat.size) throw new Error();
      if (stat.size > REFERENCE_LIMITS.fileBytes || (readSize += stat.size) > REFERENCE_LIMITS.totalBytes) {
        throw referenceError("REFERENCE_LIMIT", index, "参考图每张最多 20 MiB，合计最多 60 MiB。");
      }
      const fd = fs.openSync(file,"r");
      try {
        const current = fs.fstatSync(fd);
        if (stat.size !== current.size || stat.dev !== current.dev || stat.ino !== current.ino || !current.isFile()) throw new Error();
        bytes = Buffer.alloc(stat.size);
        if (fs.readSync(fd,bytes,0,stat.size,0) !== stat.size) throw new Error();
      } finally { fs.closeSync(fd); }
    } catch (e) {
      if (e.code === "REFERENCE_LIMIT") throw e;
      throw referenceError("INVALID_REFERENCE", index, "无法读取第 " + index + " 张本地参考图，未提交生成。");
    }
    let result;
    try {
      const format = detect(bytes);
      if (format !== path.extname(file).slice(1).toLowerCase().replace(/^jpg$/,"jpeg")) throw new Error();
      if (format === "png") validatePngBytes(bytes, { reference: true });
      if (format === "webp" && animatedWebP(bytes)) throw new Error("Animated WebP");
      result = await convertReference(bytes);
    } catch {
      throw referenceError("REFERENCE_DECODE_FAILED", index, "第 " + index + " 张图片无法解码。请检查格式和尺寸，或改用静态 PNG、JPEG。也可先运行“检查 Figma 生图环境”。");
    }
    if (result.data.length > REFERENCE_LIMITS.fileBytes ||
        (uploadSize += result.data.length) > REFERENCE_LIMITS.totalBytes) {
      throw referenceError("REFERENCE_LIMIT", index, "参考图处理后过大，请缩小尺寸再使用。未提交生成。");
    }
    items.push({ ...result, originalIndex, originalSize: dimensions(bytes), size: dimensions(result.data),
      digest: createHash("sha256").update(bytes).digest("hex") });
  }
  if (expected !== undefined && (!paths || expected !== previewId(items))) {
    throw referenceError("PREVIEW_CHANGED", null, "参考图内容或顺序已变化，请重新预览。未上传或提交生图。");
  }
  return items;
}

export async function previewReferences(args) {
  if (!args.reference_images) throw referenceError("INVALID_REFERENCE", null, "请提供要预览的本地图片。");
  const items = await prepareReferenceImages(args.reference_images, args.reference_order);
  const report = { ok: true, preview_id: previewId(items), uploaded: false,
    reference_order: items.map(item => item.originalIndex),
    images: items.map(({ originalIndex, mime, data, originalSize, size }, i) => ({ position: i+1, originalIndex,
      mime, bytes: data.length, originalSize, size, resized: originalSize && size && Math.max(...originalSize) > Math.max(...size) })) };
  const content = [{ type: "text", text: JSON.stringify(report) }];
  for (const [i, item] of items.entries()) {
    content.push({type: "text", text: "图 " + (i+1) + "（原图 " + item.originalIndex + "） · " +
      item.mime.slice(6).toUpperCase() + (item.size ? " · " + item.size.join("×") : "") + " · " + Math.ceil(item.data.length / 1024) + " KiB"});
    content.push({type: "image", mimeType: "image/png", data: item.thumbnail.toString("base64")});
  }
  progress("preview", "已按指定顺序生成缩略图，未上传至 Figma。");
  return { content, structuredContent: report };
}

// Some models respond with JPEG. Keep the public PNG output contract.
export function decodeResult(base64) {
  if (typeof base64 !== "string" || base64.length > 4*Math.ceil(32*1024*1024/3)) throw new Error("Invalid image");
  if (base64.startsWith("iVBOR")) return { ...decodePng(base64), base64 };
  const raw = Buffer.from(base64,"base64");
  if (raw.toString("base64") !== base64 || !["jpeg","webp"].includes(detect(raw))) throw new Error("Invalid image");
  if (detect(raw) === "webp" && animatedWebP(raw)) {
    throw new Error("Animated WebP");
  }
  const {data} = convert(raw, true);
  return { ...validatePngBytes(data), base64: data.toString("base64") };
}
