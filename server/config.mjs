import { dataDirectory } from "./platform.mjs";
import os from "node:os";
import path from "node:path";

export const PLUGIN_NAME = "figma-web-image-mcp";
export { getBrowserExecutable } from "./platform.mjs";
export const PLUGIN_VERSION = "0.7.0";
export const FIGMA_ORIGIN = "https://www.figma.com";

// Integer dimensions, exact ratios and multiples of eight for the generation API.
export const ASPECT_RATIOS = Object.freeze({
  "1:1": [1024, 1024], "16:9": [1536, 864], "9:16": [864, 1536],
  "4:3": [1280, 960], "3:4": [960, 1280], "3:2": [1536, 1024],
  "2:3": [1024, 1536], "4:5": [1024, 1280], "5:4": [1280, 1024],
});

export const MODELS = Object.freeze({
  "gpt-image-2.6-sunburst": "GPT Image 2.6 Sunburst",
  "gpt-image-2.6-flare": "GPT Image 2.6 Flare",
  "gemini-nano-banana-3": "Gemini Nano Banana 3",
});

export const REFERENCE_LIMITS = Object.freeze({
  count: 8, fileBytes: 20 * 1024 * 1024, totalBytes: 60 * 1024 * 1024,
});

export const DEFAULTS = Object.freeze({
  model: "gpt-image-2.6-sunburst",
  endpoint: FIGMA_ORIGIN + "/api/cortex/design/editor_ai/images/create_or_edit",
});

export const getDataDir = () => dataDirectory();

export function getPaths() {
  const dataDir = getDataDir();
  return {
    dataDir,
    sessionFile: path.join(dataDir, process.platform === "win32" ? "session.dpapi" : "session.enc"),
    sessionMetaFile: path.join(dataDir, "session.meta.json"),
    stateFile: path.join(dataDir, "session-state.json"),
    runtimeFile: path.join(dataDir, "browser-runtime.json"),
    browserProfileDir: path.join(dataDir, "browser-profile"),
    recoveryDir: path.join(dataDir, "recovered"),
    defaultOutputDir: path.join(os.homedir(), "Documents", "Figma-Web-Images"),
  };
}

export const validId = (id) => typeof id === "string" && /^[1-9]\d{0,24}$/.test(id);
export const validVersion = (value) =>
  typeof value === "string" && /^[a-zA-Z0-9._-]{1,128}$/.test(value);

// Never reuse one account's configured identity for a different signed-in user.
export function apiSettings(values = {}) {
  const result = {};
  for (const [field, suffix, valid] of [
    ["userId", "USER_ID", validId],
    ["teamId", "TEAM_ID", validId],
    ["clientVersion", "CLIENT_VERSION", validVersion],
  ]) {
    const key = "FIGMA_WEB_IMAGE_" + suffix;
    const configured = process.env[key]?.trim();
    const value = configured || values[field];
    if (value == null) continue;
    if (!valid(value) || (configured && field !== "clientVersion" &&
        values[field] != null && values[field] !== configured)) {
      throw Object.assign(new Error(key + " 格式无效或与登录信息不符。请检查配置。"),
        { code: "CONFIG_MISMATCH" });
    }
    result[field] = value;
  }
  return result;
}

export function validateFileKey(value = process.env.FIGMA_WEB_IMAGE_FILE_KEY) {
  if (value == null) return null;
  if (typeof value === "string") value = designFileKey(value) ?? value;
  if (typeof value !== "string" || !/^[A-Za-z0-9]{10,128}$/.test(value)) {
    throw Object.assign(new Error("请提供文件 key 或 https://www.figma.com/design/ 开头的设计文件链接。"), { code: "INVALID_FILE_KEY" });
  }
  return value;
}

export function designFileKey(value) {
  try {
    const url = new URL(value);
    if (url.origin !== FIGMA_ORIGIN || url.username || url.password) return null;
    return /^\/design\/([a-zA-Z0-9]{10,128})(?:\/|$)/.exec(url.pathname)?.[1] ?? null;
  } catch {
    return null;
  }
}
