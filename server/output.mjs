import fs from "node:fs";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { getPaths } from "./config.mjs";

function freshName() {
  return "figma-" + new Date().toISOString().replace(/[-:.]/g, "") +
    "-" + randomUUID().slice(0, 8) + ".png";
}

function resolveTarget(input) {
  if (typeof input !== "string" || !path.isAbsolute(input) ||
      /[\\/]$/.test(input) || input.trim() !== input || /[\x00-\x1f]/.test(input)) {
    throw new Error("Invalid path");
  }
  if (process.platform === "win32") {
    const parts = input.slice(3).split(/[\\/]/);
    if (!/^[a-z]:[\\/]/i.test(input) || parts.some((part) =>
      part.length > 255 || /[<>:"|?*]|[. ]$/.test(part) ||
      /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i.test(part))) {
      throw new Error("Invalid local Windows path");
    }
  }
  const target = path.resolve(input);
  const ext = path.extname(target);
  if (ext && ext.toLowerCase() !== ".png") throw new Error("Invalid file type");
  const file = ext ? target : target + ".png";
  if (path.basename(file).length > 255) throw new Error("Invalid filename length");
  return file;
}

// Opening a real staging file exercises the destination ACL before billing.
// Publish without replacement, even if another writer appears during the POST.
function reserve(target) {
  const dir = path.dirname(target);
  fs.mkdirSync(dir, { recursive: true });
  if (fs.lstatSync(target, { throwIfNoEntry: false })) {
    throw Object.assign(new Error("目标已存在，请换一个文件名。本次未发送请求。"),
      { code: "OUTPUT_EXISTS" });
  }
  const temp = path.join(dir, ".figma-" + randomUUID() + ".tmp");
  let fd = fs.openSync(temp, "wx", 0o600);
  let removed = false;
  function close() {
    if (fd === undefined) return;
    const file = fd;
    fd = undefined;
    fs.closeSync(file);
  }
  function discard() {
    if (removed) return;
    try {
      close();
    } finally {
      fs.rmSync(temp, { force: true });
      removed = true;
    }
  }
  function publish(bytes) {
    fs.writeFileSync(fd, bytes);
    fs.fsyncSync(fd);
    close();
    try {
      fs.linkSync(temp, target);
    } catch (error) {
      if (!["ENOTSUP", "EPERM", "ENOSYS", "EXDEV", "EINVAL"].includes(error.code)) throw error;
      fs.copyFileSync(temp, target, fs.constants.COPYFILE_EXCL);
    }
    return target;
  }
  return { target, publish, discard };
}

export function validDirectory(dir) {
  if (typeof dir !== "string" || !path.isAbsolute(dir) || dir.trim() !== dir || dir.length > 2048 ||
      /[\x00-\x1f]/.test(dir) || /^[/\\]{2}/.test(dir)) return false;
  try {
    resolveTarget(path.join(dir, "check.png"));
    return true;
  } catch { return false; }
}

export function prepareOutput(input, directory) {
  try {
    if (input === undefined) {
      const dir = directory || getPaths().defaultOutputDir;
      if (!validDirectory(dir)) throw new Error("Invalid directory");
      input = path.join(dir, freshName());
    }
    return reserve(resolveTarget(input));
  } catch (error) {
    if (error.code === "OUTPUT_EXISTS") throw error;
    throw Object.assign(new Error("请指定可写的本地绝对 PNG 文件路径。本次未发送请求。"),
      { code: "INVALID_OUTPUT_PATH", details: { reason: error.code, requestSent: false } });
  }
}

export function saveImage(destination, bytes) {
  try {
    return { code: "SUCCESS", output_path: destination.publish(bytes) };
  } catch (error) {
    const details = { requested_path: destination.target, write_error: error.code || "WRITE_FAILED" };
    let backup;
    try {
      backup = reserve(path.join(getPaths().recoveryDir, freshName()));
      return {
        code: "SAVED_TO_FALLBACK", output_path: backup.publish(bytes), ...details,
        message: "图片已生成，原路径写入失败。已保存到备用位置，请勿重新生图。",
      };
    } catch (fallbackError) {
      return {
        code: "IMAGE_SAVE_FAILED", output_path: null, ...details,
        fallback_error: fallbackError.code || "WRITE_FAILED",
        message: "图片已生成，两个保存位置均写入失败。请保留返回的图片，不要重新生图。",
      };
    } finally {
      discardOutput(backup);
    }
  }
}

export function discardOutput(destination) {
  try {
    destination?.discard();
  } catch {
    // Cleanup failure cannot change the result of a paid generation.
    process.stderr.write("[codex-figma-web-image] 未能清理输出临时文件。\n");
  }
}

export function checkOutputDirectory(dir) {
  if (!validDirectory(dir)) throw Object.assign(new Error("请提供本机目录的绝对路径。"), {code:"INVALID_OUTPUT_PATH"});
  // Exercise directory creation and file permissions without leaving an image behind.
  const destination = prepareOutput(undefined, dir);
  discardOutput(destination);
}
