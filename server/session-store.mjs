import fs from "node:fs";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { getPaths } from "./config.mjs";
import { atomicWrite } from "./atomic-write.mjs";
import { protection, protectJson, unprotectJson, removeKey } from "./session-crypto.mjs";

function failure(code, message) {
  return Object.assign(new Error(message), { code });
}

// Only a login attempt ID and the revocation flag are stored in plaintext.
// All writes are made under the data directory's operation lock.
function readState() {
  try {
    const state = JSON.parse(fs.readFileSync(getPaths().stateFile, "utf8"));
    if (typeof state.revoked === "boolean" &&
        (state.loginId === null || typeof state.loginId === "string")) return state;
  } catch (error) {
    if (error.code === "ENOENT") return { revoked: false, loginId: null };
  }
  throw failure("SESSION_STATE_INVALID", "无法读取登录状态，请先清除会话再登录。");
}

function writeState(revoked, loginId = null) {
  const { dataDir, stateFile } = getPaths();
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  atomicWrite(stateFile, JSON.stringify({ revoked, loginId }));
}

export function beginLogin() {
  writeState(readState().revoked, randomUUID());
}

export function pendingLogin(expected) {
  const { loginId } = readState();
  if (expected !== undefined && expected !== loginId) {
    throw failure("LOGIN_CANCELLED", "本次登录已被退出或新的登录取代，未保存会话。");
  }
  if (!loginId) {
    throw failure("FIGMA_LOGIN_BROWSER_NOT_OPEN", "没有进行中的登录，请先调用 figma_login。");
  }
  return loginId;
}

export function saveSession(snapshot, loginId) {
  if (!loginId) throw failure("LOGIN_CANCELLED", "缺少有效的登录操作，未保存会话。");
  pendingLogin(loginId);
  const { sessionFile, sessionMetaFile } = getPaths();
  // Remove v0.1.0 plaintext metadata. The encrypted file is authoritative.
  fs.rmSync(sessionMetaFile, { force: true });
  protectJson(snapshot, sessionFile);
  writeState(false);
  return readSessionMeta();
}

export function readSessionStatus() {
  const { revoked, loginId } = readState();
  const loginPending = Boolean(loginId);
  const stat = fs.lstatSync(getPaths().sessionFile, { throwIfNoEntry: false });
  if (!stat) return { meta: null, loginPending };
  if (!stat.isFile()) throw failure("SESSION_STATE_INVALID", "会话路径不是普通文件。");
  const meta = {
    savedAt: stat.mtime.toISOString(),
    protection,
    encryptedBytes: stat.size,
    revoked,
    loginPending,
  };
  return { meta, loginPending };
}

function readSessionMeta() {
  return readSessionStatus().meta;
}

export function loadSession() {
  const meta = readSessionMeta();
  if (meta?.revoked) {
    throw failure("SESSION_CLEAR_INCOMPLETE", "旧会话已禁用，文件仍在。请再次清除会话。");
  }
  if (!meta || meta.loginPending) {
    throw failure("FIGMA_LOGIN_REQUIRED", "没有可用的会话。请在专用浏览器中完成登录。");
  }
  try {
    return unprotectJson(getPaths().sessionFile);
  } catch (error) {
    if (error.code === "KEYSTORE_UNAVAILABLE") throw error;
    throw failure("SESSION_DECRYPT_FAILED", "无法用当前系统账户解密会话。请确认密钥库已解锁，或重新登录。");
  }
}

// Writes run under the same cross-process lock as logout, login commit and generation.
// Only copy file metadata across re-login, and only within a confirmed account.
export function previousBindings(userId) {
  if (!userId || readState().revoked) return [];
  const {sessionFile} = getPaths();
  if (!fs.lstatSync(sessionFile, {throwIfNoEntry:false})?.isFile()) return [];
  try {
    const previous = unprotectJson(sessionFile);
    return previous.api?.userId === userId && !previous.pendingDefault && Array.isArray(previous.bindings) ? previous.bindings : [];
  } catch (error) {
    if (error.code === "KEYSTORE_UNAVAILABLE") throw error;
    return [];
  }
}

export function saveBindings(snapshot, bindings) {
  const saved = loadSession();
  if (!snapshot.api?.userId || saved.api?.userId !== snapshot.api.userId) {
    throw failure("ACCOUNT_MISMATCH", "当前账号已变化，未保存团队绑定。");
  }
  saved.bindings = bindings;
  if (snapshot.pendingDefault) saved.pendingDefault = snapshot.pendingDefault;
  else if (saved.pendingDefault) {
    saved.fileKey = snapshot.fileKey;
    saved.api = snapshot.api;
    saved.view = snapshot.view;
    delete saved.pendingDefault;
  }
  protectJson(saved, getPaths().sessionFile);
}

export function clearSessionFiles() {
  const { dataDir, sessionFile, sessionMetaFile } = getPaths();
  // Revoke before deleting. A locked file must never become usable again,
  // even in a different MCP process or after an interrupted cleanup.
  writeState(true);
  const temps = fs.readdirSync(dataDir)
    .filter((f) => /^session(?:\.dpapi|\.enc|\.meta\.json|-state\.json)\.tmp-[\da-f-]+$/i.test(f))
    .map((f) => path.join(dataDir, f));
  // Keep a revoked file on key deletion failure, so a later clear can retry.
  if (fs.lstatSync(sessionFile, { throwIfNoEntry: false })) {
    try { removeKey(sessionFile); }
    catch { throw failure("SESSION_CLEAR_INCOMPLETE", "会话已禁用，密钥未确认删除。请解锁系统密钥库后再次清除。"); }
  }
  const failed = [];
  for (const file of [sessionFile, sessionMetaFile, ...temps]) {
    try {
      fs.rmSync(file, { force: true });
      if (fs.lstatSync(file, { throwIfNoEntry: false })) failed.push(path.basename(file));
    } catch {
      failed.push(path.basename(file));
    }
  }
  if (failed.length) {
    throw Object.assign(failure("SESSION_CLEAR_INCOMPLETE",
      "登录已禁用，但部分会话文件未删除。请解除文件占用后再次清除。"), {
      details: { failed, revoked: true },
    });
  }
}
