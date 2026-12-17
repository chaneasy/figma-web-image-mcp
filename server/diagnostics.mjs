import fs from "node:fs";
import path from "node:path";
import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { checkOutputDirectory, validDirectory } from "./output.mjs";
import { DEFAULTS, MODELS, ASPECT_RATIOS, getDataDir, PLUGIN_NAME, PLUGIN_VERSION } from "./config.mjs";
import { atomicWrite } from "./atomic-write.mjs";

const DAY = 86_400_000;
const MAX_RECORDS = 500;
const LIMIT = 16 * 1024;
const context = new AsyncLocalStorage();
const defaults = { defaultAspectRatio: "1:1", outputDirectory: "", historyEnabled: true, cacheImages: true,
  defaultModel: MODELS[DEFAULTS.model], enabled: true, retentionDays: 7, exportDays: 7, errorsOnly: false };
const operations = new Set(["figma_login", "figma_complete_login", "figma_forget_session",
  "figma_auth_status", "figma_generate_image"]);
const phases = new Set(["start", "browser", "capture", "session", "output", "verify", "generate",
  "headers", "response", "decode", "save", "cleanup", "finish", "references", "upload", "detach"]);
const codes = new Set((
  "DEFAULT_CONFIRMATION_REQUIRED TEAM_REQUIRED TEAM_FILE_UNAVAILABLE INSUFFICIENT_CREDITS " +
  "TEAM_CONFIRMATION_REQUIRED PROJECT_CONFIRMATION_REQUIRED PROJECT_MISMATCH PROJECT_UNCONFIRMED PROJECT_FILE_REQUIRED SELECTION_EXPIRED " +
  "TEAM_MISMATCH TEAM_UNCONFIRMED TEAM_PLAN_CHANGED TEAM_CONTEXT_CONFLICT TEAM_FILE_REQUIRED TEAM_NOT_FOUND AMBIGUOUS_TEAM TEAM_DIRECTORY_INVALID " +
  "INVALID_ASPECT_RATIO INVALID_REFERENCE_ORDER PREVIEW_CHANGED DUPLICATE_GENERATION HISTORY_UNAVAILABLE " +
  "WEB_SCHEMA_CHANGED MODEL_UNAVAILABLE REFERENCE_CONTEXT_MISSING INVALID_REFERENCE REFERENCE_LIMIT REFERENCE_DECODE_FAILED REFERENCE_UPLOAD_FAILED " +
  "UPLOAD_CONTEXT_MISSING UPLOAD_THREAD_INVALID UPLOAD_DIGEST_MISMATCH UPLOAD_PACKAGE_INVALID " +
  "UPLOAD_TARGET_INVALID UPLOAD_COMMIT_REJECTED UPLOAD_ATTACHMENT_INVALID UPLOAD_METADATA_INVALID " +
  "REFERENCE_CLEANUP_FAILED SETTINGS_UNAVAILABLE INVALID_ARGUMENTS SUCCESS WAF_CHALLENGE GENERATION_PENDING GENERATION_UNCONFIRMED RATE_LIMITED HTTP_ERROR " +
  "INVALID_RESPONSE NO_IMAGE INVALID_IMAGE AUTH_REJECTED REAUTH_REQUIRED NETWORK_ERROR_OR_TIMEOUT " +
  "INVALID_FILE_KEY INVALID_SIZE INVALID_PROMPT UNSUPPORTED_MODEL OUTPUT_EXISTS INVALID_OUTPUT_PATH " +
  "IMAGE_SAVE_FAILED SAVED_TO_FALLBACK WRITE_FAILED FIGMA_LOGIN_REQUIRED SESSION_DECRYPT_FAILED " +
  "GENERATION_IN_PROGRESS SESSION_BUSY SESSION_CLEARED SESSION_SAVED SESSION_CLEAR_INCOMPLETE " +
  "SESSION_STATE_INVALID ACCOUNT_MISMATCH CONFIG_MISMATCH LOGIN_CANCELLED LOGIN_PENDING " +
  "KEYSTORE_UNAVAILABLE BROWSER_NOT_FOUND INVALID_BROWSER_PATH BROWSER_START_FAILED BROWSER_NOT_CONFIRMED BROWSER_STATE_INVALID BROWSER_PROFILE_IN_USE " +
  "BROWSER_CLEANUP_INCOMPLETE BROWSER_CLOSE_FAILED BROWSER_CLOSE_UNCONFIRMED PROFILE_CLEANUP_FAILED " +
  "LOGIN_BROWSER_OPEN LOGIN_TARGET_PENDING LOGIN_NOT_DETECTED LOGIN_VERIFICATION_INCONCLUSIVE " +
  "FIGMA_PAGE_NOT_FOUND MULTIPLE_FIGMA_FILES FIGMA_LOGIN_BROWSER_NOT_OPEN FILE_KEY_MISMATCH " +
  "IDENTITY_UNCONFIRMED IDENTITY_CONFLICT LOGIN_RESPONSE_UNCONFIRMED BOOTSTRAP_MISSING " +
  "SESSION_CONTEXT_MISSING NO_ACTIVE_USER FILE_MISMATCH UNEXPECTED_STATUS SIGNED_IN_USER " +
  "PLUGIN_ERROR UNKNOWN_ERROR NOT_RUNNING EACCES ENOSPC ENOENT EEXIST EPERM EBUSY ENOTDIR EIO " +
  "ECONNRESET ECONNREFUSED ETIMEDOUT ENOTFOUND EAI_AGAIN UND_ERR_CONNECT_TIMEOUT UND_ERR_SOCKET"
).split(" "));
const pattern = /^(\d{13})-([0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})\.json$/;
const fieldEnums = {
  verification: ["challenge", "captcha"], responseKind: ["empty", "html", "json", "other"],
  phase: ["headers", "body"], method: ["GET", "POST"], model: Object.keys(MODELS),
  step: ["prepare", "thread", "init", "transfer", "commit", "attach", "detach"],
  source: ["override", "settings"],
  mediaType: ["html", "json", "png", "text", "other", "unspecified"],
};
const flags = ["hasLocation", "doNotRetry", "mayHaveBeenAccepted", "generated", "remoteVerified",
  "valid", "hasSession", "closed", "profileRemoved", "targetReady", "reused", "timedOut", "generationSubmitted", "referenceCleanupFailed"];
const numbers = ["status", "elapsedMs", "retryAfterSeconds", "bytes", "width", "height", "referenceCount", "referenceIndex"];

// Rebuild at BOTH boundaries. Never persist or export free-form text, headers, paths or user data.
function safeFields(data) {
  const out = {};
  for (const key of ["code", "reason", "issue", "networkCode", "fileError"]) {
    if (codes.has(data?.[key])) out[key] = data[key];
  }
  for (const [key, allowed] of Object.entries(fieldEnums)) {
    if (allowed.includes(data?.[key])) out[key] = data[key];
  }
  for (const key of flags) if (typeof data?.[key] === "boolean") out[key] = data[key];
  for (const key of numbers) {
    const n = data?.[key];
    if (Number.isSafeInteger(n) && n >= 0 && n <= 2_147_483_647) out[key] = n;
  }
  return out;
}

function directory(name) {
  const dir = path.join(getDataDir(), name);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stat = fs.lstatSync(dir);
  if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error("Unsafe directory");
  return dir;
}

function readSmall(file) {
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.size > LIMIT) {
    throw new Error("Invalid diagnostic file");
  }
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

function validated(changes, keys) {
  if (!changes || typeof changes !== "object" || Array.isArray(changes) || !Object.keys(changes).length) {
    throw new Error("Invalid settings");
  }
  for (const [key, value] of Object.entries(changes)) {
    if (!keys.includes(key) || typeof value !== typeof defaults[key] ||
        (key === "defaultAspectRatio" && !Object.hasOwn(ASPECT_RATIOS, value)) ||
        (key === "outputDirectory" && value !== "" && !validDirectory(value)) ||
        (key === "defaultModel" && !Object.values(MODELS).includes(value)) ||
        (typeof value === "number" && (!Number.isInteger(value) || value < 1 || value > 30))) {
      throw new Error("Invalid setting");
    }
  }
  return changes;
}

const settingsPath = () => path.join(getDataDir(), "diagnostic-settings.json");
export function readSettings() {
  try {
    return { ...defaults, ...validated(readSmall(settingsPath()), Object.keys(defaults)) };
  } catch (error) {
    if (error.code === "ENOENT") return { ...defaults };
    throw error; // Never silently turn logging back on after settings corruption.
  }
}

export function updateSettings(changes) {
  const values = { ...readSettings(), ...validated(changes, Object.keys(defaults)) };
  if (changes.outputDirectory) checkOutputDirectory(changes.outputDirectory);
  fs.mkdirSync(getDataDir(), { recursive: true, mode: 0o700 });
  atomicWrite(settingsPath(), JSON.stringify(values));
  try { prune(values.retentionDays); } catch { /* Export enforces the same limits. */ }
  return values;
}

function prune(days, reserve = 0) {
  const dir = directory("diagnostics");
  const cutoff = Date.now() - days * DAY;
  const files = fs.readdirSync(dir).filter(name => pattern.test(name)).sort().reverse();
  const kept = [];
  for (const name of files) {
    const full = path.join(dir, name);
    if (Number(name.slice(0, 13)) < cutoff || kept.length >= MAX_RECORDS - reserve) {
      try {
        const stat = fs.lstatSync(full);
        if (stat.isFile() && stat.nlink === 1 && !stat.isSymbolicLink()) fs.unlinkSync(full);
      } catch { /* A concurrent writer may already have rotated the file. */ }
    } else kept.push(full);
  }
  return kept;
}

export function stage(name, data = {}) {
  const current = context.getStore();
  if (!current || !phases.has(name) || current.failed) return;
  try {
    const { record, file, start } = current;
    const atMs = Math.max(0, Math.round(performance.now() - start));
    record.stages.push({ name, atMs, ...safeFields(data) });
    atomicWrite(file, JSON.stringify(record));
  } catch {
    current.failed = true;
  }
}

function begin(operation) {
  const settings = readSettings();
  if (!settings.enabled) {
    if (fs.existsSync(path.join(getDataDir(), "diagnostics"))) prune(settings.retentionDays);
    return null;
  }
  prune(settings.retentionDays, 1);
  const now = Date.now(), id = randomUUID();
  return {
    start: performance.now(),
    file: path.join(getDataDir(), "diagnostics", now + "-" + id + ".json"),
    record: { id, operation, startedAt: new Date(now).toISOString(), version: PLUGIN_VERSION,
      outcome: "incomplete", stages: [] },
  };
}

export async function traced(operation, work) {
  if (!operations.has(operation)) return work();
  let current;
  try { current = begin(operation); } catch { current = { failed: true }; }
  if (!current) return work();
  return context.run(current, async () => {
    stage("start");
    const result = await work(); // Never call work twice, even on diagnostic I/O failure.
    try {
      const value = JSON.parse(result.content[0].text);
      const detail = value.details || {};
      const probe = value.probe || detail.probe || {};
      const browser = value.browser || detail.browser || {};
      const code = value.code || (typeof value.status === "string" ? value.status : null) ||
        (result.isError ? "UNKNOWN_ERROR" : "SUCCESS");
      if (current.record) {
        current.record.outcome = result.isError ? "error" :
          value.ok === false || value.referenceCleanupFailed || browser.closed === false || browser.profileRemoved === false ||
          code === "SAVED_TO_FALLBACK" ? "warning" : "success";
        stage("finish", {
          ...safeFields(detail), ...safeFields(probe), ...safeFields(value),
          code: codes.has(code) ? code : "UNKNOWN_ERROR",
          reason: probe.reason ?? browser.reason ?? detail.reason,
          closed: browser.closed, profileRemoved: browser.profileRemoved,
          hasSession: value.has_saved_session, remoteVerified: value.remote_verified,
          fileError: value.write_error ?? detail.reason,
        });
      }
      if (current.failed) value.diagnostics = "LOG_WRITE_FAILED";
      else value.diagnosticId = current.record.id;
      result.content[0].text = JSON.stringify(value, null, 2);
    } catch { /* A logging failure must not hide a result or trigger another generation. */ }
    return result;
  });
}

function sanitizeRecord(file) {
  const [, stamp, id] = pattern.exec(path.basename(file));
  const row = readSmall(file);
  if (row.id !== id || row.startedAt !== new Date(Number(stamp)).toISOString() ||
      !operations.has(row.operation) || typeof row.version !== "string" ||
      !/^\d{1,4}\.\d{1,4}\.\d{1,4}$/.test(row.version) ||
      !["incomplete", "success", "warning", "error"].includes(row.outcome) ||
      !Array.isArray(row.stages) || !row.stages.length || row.stages.length > 128) {
    throw new Error("Invalid record");
  }
  const stages = row.stages.map(item => {
    if (!phases.has(item.name) || !Number.isSafeInteger(item.atMs) || item.atMs < 0 ||
        item.atMs > 2_147_483_647) throw new Error("Invalid stage");
    return { name: item.name, atMs: item.atMs, ...safeFields(item) };
  });
  return { id, startedAt: row.startedAt, operation: row.operation, version: row.version,
    outcome: row.outcome, stages };
}

export function exportLogs(args = {}) {
  const settings = readSettings();
  if (!args || typeof args !== "object" || Array.isArray(args)) throw new Error("Invalid export");
  if (Object.keys(args).length) validated(args, ["exportDays", "errorsOnly"]);
  const days = Math.min(args.exportDays ?? settings.exportDays, settings.retentionDays);
  const errorsOnly = args.errorsOnly ?? settings.errorsOnly;
  const cutoff = Date.now() - days * DAY;
  const records = [];
  let skipped = 0;
  for (const file of prune(settings.retentionDays)) {
    if (Number(path.basename(file).slice(0, 13)) < cutoff) continue;
    try {
      const row = sanitizeRecord(file);
      if (!errorsOnly || row.outcome !== "success") records.push(row);
    } catch { skipped++; }
  }
  const outcomes = { success: 0, error: 0, warning: 0, incomplete: 0 };
  for (const row of records) outcomes[row.outcome]++;
  const summary = { days, errorsOnly, count: records.length, skipped, outcomes };
  const report = { schemaVersion: 1, plugin: PLUGIN_NAME, version: PLUGIN_VERSION,
    exportedAt: new Date().toISOString(), node: process.versions.node, platform: process.platform,
    loggingEnabled: settings.enabled, ...summary, records };
  const filename = "figma-diagnostics-" + report.exportedAt.replace(/[-:.]/g, "") +
    "-" + randomUUID().slice(0, 8) + ".json";
  const output_path = path.join(directory("diagnostic-exports"), filename);
  fs.writeFileSync(output_path, JSON.stringify(report, null, 2) + "\n", { flag: "wx", mode: 0o600 });
  return { ...summary, output_path };
}
