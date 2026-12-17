import fs from "node:fs";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { atomicWrite } from "./atomic-write.mjs";
import {
  FIGMA_ORIGIN,
  designFileKey,
  getBrowserExecutable,
  getPaths,
  validateFileKey, validId,
} from "./config.mjs";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

class CdpConnection {
  constructor(socket) {
    this.socket = socket;
    this.nextId = 0;
    this.pending = new Map();
    socket.addEventListener("message", (event) => {
      let message;
      try {
        message = JSON.parse(event.data);
      } catch {
        return;
      }
      if (!message.id) return;
      const pending = this.pending.get(message.id);
      if (!pending) return;
      this.pending.delete(message.id);
      clearTimeout(pending.timer);
      if (message.error) {
        pending.reject(
          new Error(
            "CDP " + pending.method + " 失败：" + JSON.stringify(message.error)
          )
        );
      } else {
        pending.resolve(message.result || {});
      }
    });
    socket.addEventListener("close", () => {
      for (const pending of this.pending.values()) {
        clearTimeout(pending.timer);
        pending.reject(new Error("CDP 连接已关闭。"));
      }
      this.pending.clear();
    });
    socket.addEventListener("error", () => {
      for (const pending of this.pending.values()) {
        clearTimeout(pending.timer);
        pending.reject(new Error("CDP WebSocket 发生错误。"));
      }
      this.pending.clear();
    });
  }

  static async connect(wsUrl, timeoutMs = 12000) {
    const socket = new WebSocket(wsUrl);
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        try {
          socket.close();
        } catch {}
        reject(new Error("连接 Chrome CDP 超时。"));
      }, timeoutMs);
      socket.addEventListener(
        "open",
        () => {
          clearTimeout(timer);
          resolve();
        },
        { once: true }
      );
      socket.addEventListener(
        "error",
        () => {
          clearTimeout(timer);
          reject(new Error("无法连接 Chrome CDP。"));
        },
        { once: true }
      );
    });
    return new CdpConnection(socket);
  }

  send(method, params = {}, timeoutMs = 20000) {
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error("CDP 命令超时：" + method));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer, method });
      try {
        this.socket.send(JSON.stringify({ id, method, params }));
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(error);
      }
    });
  }

  close() {
    try {
      this.socket.close();
    } catch {}
  }
}

async function fetchJson(url, timeoutMs = 2500) {
  const response = await fetch(url, {
    signal: AbortSignal.timeout(timeoutMs),
    cache: "no-store",
    redirect: "error",
  });
  if (!response.ok) {
    throw new Error("HTTP " + response.status + " from " + url);
  }
  return response.json();
}

function browserError(code, message) {
  return Object.assign(new Error(message), { code });
}

function readRuntimeFile() {
  try {
    const runtime = JSON.parse(fs.readFileSync(getPaths().runtimeFile, "utf8"));
    if (runtime && typeof runtime === "object") return runtime;
  } catch (error) {
    if (error.code === "ENOENT") return null;
  }
  throw browserError("BROWSER_STATE_INVALID", "专用浏览器记录损坏，无法确认归属。请手动关闭该窗口。");
}

const profileMarker = ".codex-figma-profile";
function ownsProfile(runtime) {
  const { dataDir, browserProfileDir } = getPaths();
  try {
    const stat = fs.lstatSync(browserProfileDir);
    return stat.isDirectory() && !stat.isSymbolicLink() &&
      fs.realpathSync.native(browserProfileDir) ===
        path.join(fs.realpathSync.native(dataDir), "browser-profile") &&
      typeof runtime.profileId === "string" && /^[a-f0-9-]{36}$/.test(runtime.profileId) &&
      fs.readFileSync(path.join(browserProfileDir, profileMarker), "utf8") === runtime.profileId;
  } catch {
    return false;
  }
}

function activePort() {
  const file = path.join(getPaths().browserProfileDir, "DevToolsActivePort");
  const [number, browserPath] = fs.readFileSync(file, "utf8").split(/\r?\n/);
  const port = Number(number);
  if (!Number.isInteger(port) || port < 1 || port > 65535 ||
      !/^\/devtools\/browser\/[a-zA-Z0-9-]+$/.test(browserPath)) {
    throw new Error("Invalid browser endpoint");
  }
  return { port, browserPath };
}

function localSocket(value, port) {
  try {
    const url = new URL(value);
    if (url.protocol !== "ws:" || !["127.0.0.1", "localhost"].includes(url.hostname) ||
        Number(url.port) !== port || url.search || url.hash || url.username || url.password) return null;
    url.hostname = "127.0.0.1";
    return url;
  } catch {
    return null;
  }
}

async function versionReachable(port) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  try {
    return await fetchJson("http://127.0.0.1:" + port + "/json/version", 1200);
  } catch {
    return null;
  }
}

async function verifiedEndpoint(runtime) {
  if (!ownsProfile(runtime)) return null;
  try {
    const { port, browserPath } = activePort();
    if (runtime.port !== port || runtime.browserPath !== browserPath) return null;
    const version = await versionReachable(port);
    const ws = localSocket(version?.webSocketDebuggerUrl, port);
    return ws?.pathname === browserPath ? ws.href : null;
  } catch {
    return null;
  }
}

async function findFigmaTarget(runtime, fileKey, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  do {
    if (!(await verifiedEndpoint(runtime))) {
      throw browserError("BROWSER_NOT_CONFIRMED", "无法确认浏览器归属，已停止操作。请检查专用窗口。");
    }
    const targets = await fetchJson("http://127.0.0.1:" + runtime.port + "/json/list");
    const matches = [];
    for (const target of Array.isArray(targets) ? targets : []) {
      if (target?.type !== "page") continue;
      const key = designFileKey(target.url);
      const ws = localSocket(target.webSocketDebuggerUrl, runtime.port);
      if (key && (!fileKey || key === fileKey) && ws &&
          /^\/devtools\/page\/[a-zA-Z0-9-]+$/.test(ws.pathname)) {
        matches.push({ fileKey: key, webSocketDebuggerUrl: ws.href });
      }
    }
    if (new Set(matches.map((entry) => entry.fileKey)).size > 1) {
      throw browserError("MULTIPLE_FIGMA_FILES", "专用窗口有多个设计文件，请只保留需要使用的文件。");
    }
    if (matches.length) return matches[0];
    await sleep(300);
  } while (Date.now() < deadline);
  return null;
}

function loginUrl(fileKey, teamId) {
  if (fileKey) return FIGMA_ORIGIN + "/design/" + fileKey + "/";
  return FIGMA_ORIGIN + (validId(teamId) ? "/files/team/" + teamId + "/all-folders" : "/");
}

async function openBrowser(fileKey, teamId) {
  const { browserProfileDir, runtimeFile } = getPaths();
  const executable = getBrowserExecutable();
  const profileId = randomUUID();
  if (fs.existsSync(browserProfileDir)) {
    throw browserError("BROWSER_PROFILE_IN_USE",
      "存在无法确认归属的旧浏览器目录。请先关闭专用窗口并移走旧的 browser-profile 目录。");
  }
  fs.mkdirSync(browserProfileDir, { mode: 0o700 });
  fs.writeFileSync(path.join(browserProfileDir, profileMarker), profileId, { flag: "wx" });
  const url = loginUrl(fileKey,teamId);
  const env = Object.fromEntries(Object.entries(process.env).filter(([key])=>!key.toUpperCase().startsWith("FIGMA_WEB_IMAGE_")));
  const child = spawn(executable, [
    "--remote-debugging-port=0", "--remote-debugging-address=127.0.0.1",
    "--user-data-dir=" + browserProfileDir, "--no-first-run", "--no-default-browser-check",
    "--window-size=1440,1000", "--new-window", url,
  ], { env, detached: true, stdio: "ignore", windowsHide: false });
  try {
    await new Promise((resolve, reject) => {
      child.once("spawn", resolve);
      child.once("error", reject);
    });
  } catch (error) {
    cleanupProfile({ profileId }, false);
    throw browserError("BROWSER_START_FAILED", "无法启动专用浏览器，请检查浏览器路径。");
  }
  child.unref();
  const runtime = { profileId, pid: child.pid, fileKey };
  atomicWrite(runtimeFile, JSON.stringify(runtime));
  const deadline = Date.now() + 30000;
  while (Date.now() < deadline && child.exitCode === null) {
    // DevToolsActivePort may still be incomplete while Chrome is starting.
    try {
      Object.assign(runtime, activePort());
    } catch {
      await sleep(300);
      continue;
    }
    if (await verifiedEndpoint(runtime)) {
      atomicWrite(runtimeFile, JSON.stringify(runtime));
      return runtime;
    }
    await sleep(300);
  }
  throw browserError("BROWSER_START_FAILED", "无法确认专用浏览器已启动，请手动关闭残留窗口并清理登录。");
}

export async function launchLoginBrowser(fileKeyInput, teamId) {
  const { dataDir, runtimeFile } = getPaths();
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  let runtime = readRuntimeFile();
  const requested = validateFileKey(fileKeyInput);
  if (runtime && !(await verifiedEndpoint(runtime))) {
    if (!ownsProfile(runtime) || !exited(runtime.pid) || await versionReachable(runtime.port) ||
        !cleanupProfile(runtime, false).profileRemoved) {
      throw browserError("BROWSER_NOT_CONFIRMED",
        "无法确认旧浏览器归属，未复用或关闭它。请先手动关闭专用窗口。");
    }
    runtime = null;
  }
  const reused = Boolean(runtime);
  if (!runtime) runtime = await openBrowser(requested,teamId);
  const fileKey = requested ?? runtime.fileKey;
  const target = await findFigmaTarget(runtime, fileKey, 1500);
  runtime.fileKey = target?.fileKey ?? fileKey;
  atomicWrite(runtimeFile, JSON.stringify(runtime));
  return {
    reused,
    status: target ? "LOGIN_BROWSER_OPEN" : "LOGIN_TARGET_PENDING",
    targetReady: Boolean(target),
    ...((fileKey || teamId) && !target && { requestedUrl: loginUrl(fileKey,teamId) }),
  };
}

export async function captureLoginSession(fileKeyInput) {
  const runtime = readRuntimeFile();
  if (!runtime) {
    throw browserError("FIGMA_LOGIN_BROWSER_NOT_OPEN", "专用登录浏览器未打开，请先调用 figma_login。");
  }
  const requested = validateFileKey(fileKeyInput);
  if (requested && runtime.fileKey && requested !== runtime.fileKey) {
    throw browserError("FILE_KEY_MISMATCH", "文件与登录开始时不一致，请重新指定目标并开始登录。");
  }
  const target = await findFigmaTarget(runtime, requested ?? runtime.fileKey, 5000);
  if (!target) {
    throw browserError("FIGMA_PAGE_NOT_FOUND", "未找到目标设计文件，请在专用窗口进入该文件后再确认。");
  }
  const { fileKey } = target;
  const connection = await CdpConnection.connect(target.webSocketDebuggerUrl);
  try {
    const cookieResult = await connection.send("Network.getCookies", {
      urls: [
        "https://www.figma.com/design/" + fileKey + "/",
        "https://www.figma.com/",
      ],
    });
    const uaResult = await connection.send("Runtime.evaluate", {
      expression: "navigator.userAgent",
      returnByValue: true,
    });
    const allowed = new Set([
      "name",
      "value",
      "domain",
      "path",
      "expires",
      "size",
      "httpOnly",
      "secure",
      "session",
      "sameSite",
      "priority",
      "sameParty",
      "sourceScheme",
      "sourcePort",
      "partitionKey",
    ]);
    const cookies = (cookieResult.cookies || [])
      .filter((cookie) => {
        const host = String(cookie.domain || "").replace(/^\./, "");
        return host === "figma.com" || host.endsWith(".figma.com");
      })
      .map((cookie) => {
        if (typeof cookie.name !== "string" || typeof cookie.value !== "string") {
          throw new Error("CDP 返回了格式异常的 Cookie。");
        }
        return Object.fromEntries(
          Object.entries(cookie).filter(([key]) => allowed.has(key))
        );
      });
    return {
      cookies,
      userAgent:
        typeof uaResult?.result?.value === "string"
          ? uaResult.result.value
          : null,
      fileKey,
    };
  } finally {
    connection.close();
  }
}

// This is only an exit check. A PID from disk is never used to terminate a process.
function exited(pid) {
  if (!Number.isInteger(pid) || pid < 1 || pid > 0x7fffffff) {
    return false;
  }
  if (process.platform !== "win32") {
    // Signal 0 only tests whether the PID exists. EPERM is not proof of exit.
    try { process.kill(pid, 0); return false; }
    catch (error) { return error.code === "ESRCH"; }
  }
  const check = spawnSync("powershell.exe", [
    "-NoProfile", "-NonInteractive", "-Command",
    "try { [void][System.Diagnostics.Process]::GetProcessById(" + pid +
      "); exit 1 } catch [ArgumentException] { exit 0 } catch { exit 2 }",
  ], { windowsHide: true, stdio: "ignore", timeout: 4000 });
  return check.status === 0;
}

function cleanupProfile(runtime, graceful) {
  const { runtimeFile, browserProfileDir } = getPaths();
  try {
    if (fs.existsSync(browserProfileDir)) {
      if (!ownsProfile(runtime)) throw new Error("Profile identity changed");
      fs.rmSync(browserProfileDir, { recursive: true, maxRetries: 3, retryDelay: 200 });
    }
    fs.rmSync(runtimeFile, { force: true });
    return { closed: true, profileRemoved: true, graceful };
  } catch {
    return { closed: true, profileRemoved: false, reason: "PROFILE_CLEANUP_FAILED" };
  }
}

export async function closeManagedBrowser() {
  const runtime = readRuntimeFile();
  const uncertain = { closed: false, profileRemoved: false, reason: "BROWSER_NOT_CONFIRMED" };
  if (!runtime) {
    return fs.existsSync(getPaths().browserProfileDir) ? uncertain :
      { closed: true, profileRemoved: true, reason: "NOT_RUNNING" };
  }
  if (!ownsProfile(runtime)) return uncertain;
  const endpoint = await verifiedEndpoint(runtime);
  if (!endpoint) {
    return exited(runtime.pid) && !(await versionReachable(runtime.port))
      ? cleanupProfile(runtime, false) : uncertain;
  }

  let acknowledged = false;
  try {
    const connection = await CdpConnection.connect(endpoint, 4000);
    try {
      await connection.send("Browser.close", {}, 3000);
      acknowledged = true;
    } finally {
      connection.close();
    }
  } catch {
    // A socket may close before the reply. Only observed exit permits cleanup.
  }
  const deadline = Date.now() + 7000;
  while (Date.now() < deadline) {
    if (!(await versionReachable(runtime.port)) && exited(runtime.pid)) {
      return cleanupProfile(runtime, acknowledged);
    }
    await sleep(350);
  }
  return { ...uncertain, reason: "BROWSER_CLOSE_UNCONFIRMED" };
}
