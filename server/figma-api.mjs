import crypto from "node:crypto";
import { pageContext } from "./team-context.mjs";
import {
  ASPECT_RATIOS, DEFAULTS, MODELS, FIGMA_ORIGIN, apiSettings, designFileKey, validId, validVersion, validateFileKey,
} from "./config.mjs";
import { progress, waitingForImage } from "./progress.mjs";
import { orderedReferences, prepareReferenceImages, decodeResult } from "./reference-images.mjs";
import { withReferences } from "./reference-upload.mjs";
import { stage, readSettings } from "./diagnostics.mjs";

export class FigmaRemoteError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = "FigmaRemoteError";
    this.code = code;
    this.details = details;
  }
}

function parseJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function rejected(status, data) {
  const fault = data?.cortex_error ?? data?.error ?? data;
  const type = typeof fault === "string" ? fault : fault?.type ?? fault?.code;
  return status === 401 || status === 403 ||
    (typeof type === "string" &&
      /^(unauthorized|unauthenticated|authentication_required|not_authenticated|forbidden)$/i.test(type));
}

function sessionHeaders(snapshot) {
  if (!Array.isArray(snapshot?.cookies) || !snapshot.cookies.length ||
      !snapshot.fileKey || validateFileKey(snapshot.fileKey) !== snapshot.fileKey) {
    throw new FigmaRemoteError("FIGMA_LOGIN_REQUIRED", "会话缺少必要信息，请重新登录。");
  }
  return {
    cookie: snapshot.cookies.map((c) => c.name + "=" + c.value).join("; "),
    ...(snapshot.browser?.userAgent ? { "user-agent": snapshot.browser.userAgent } : {}),
  };
}

export function buildRequestHeaders(snapshot) {
  const api = apiSettings(snapshot.api);
  return {
    ...sessionHeaders(snapshot),
    "content-type": "application/json",
    origin: FIGMA_ORIGIN,
    referer: FIGMA_ORIGIN + "/design/" + snapshot.fileKey + "/",
    accept: "*/*",
    "accept-language": "zh-CN,zh;q=0.9,en-US;q=0.8,en;q=0.7",
    ...(api.userId && { "x-figma-user-id": api.userId }),
    ...(api.clientVersion && { "x-figma-client-version": api.clientVersion }),
    ...(api.teamId && { "x-figma-team-id": api.teamId }),
    "x-figma-client-lifecycle-id": crypto.randomUUID(),
    "x-figma-file-key": snapshot.fileKey,
    "x-figma-owner-id": snapshot.fileKey,
    "x-figma-owner-type": "file",
    "x-referer-service": "web",
  };
}

async function readBody(response, limit) {
  if (!response.body?.[Symbol.asyncIterator]) return response.text();
  const parts = [];
  let size = 0;
  for await (const part of response.body) {
    size += part.length;
    if (size > limit) throw new Error("Response too large");
    parts.push(part);
  }
  return Buffer.concat(parts, size).toString("utf8");
}

// Keep response bodies, cookies, identifiers and URLs out of MCP diagnostics.
// A 202 alone does not tell us whether the service is asking for verification.
function responseSignals(response) {
  const header = name => response.headers?.get(name)?.trim().toLowerCase();
  const action = header("x-amzn-waf-action");
  const retry = response.headers?.get("retry-after")?.trim();
  let retryAfterSeconds;
  if (/^\d{1,7}$/.test(retry)) retryAfterSeconds = Number(retry);
  else if (retry && /^[A-Za-z]{3}, \d{2} [A-Za-z]{3} \d{4} \d{2}:\d{2}:\d{2} GMT$/.test(retry)) {
    const until = Date.parse(retry);
    if (Number.isFinite(until)) retryAfterSeconds = Math.max(0, Math.ceil((until - Date.now()) / 1000));
  }
  const challenge = action === "challenge" || action === "captcha" ? action : null;
  return {
    ...(challenge && { verification: challenge }),
    hasLocation: Boolean(header("location")),
    ...(retryAfterSeconds !== undefined && { retryAfterSeconds }),
  };
}

function responseKind(text, data) {
  if (!text.trim()) return "empty";
  if (data !== null) return "json";
  return /^\s*<(?:!doctype\s+html|html|head|body|script)\b/i.test(text) ? "html" : "other";
}

async function request(url, options) {
  const started = performance.now();
  const generation = options.method === "POST";
  let response;
  const elapsed = () => Math.round(performance.now() - started);
  stage(generation ? "generate" : "verify", { method: options.method });
  try {
    response = await fetch(url, options);
    const signals = responseSignals(response);
    const type = response.headers?.get("content-type")?.split(";")[0].trim().toLowerCase();
    const mediaType = !type ? "unspecified" : type === "application/json" ? "json" :
      type === "text/html" ? "html" : type === "image/png" ? "png" : type === "text/plain" ? "text" : "other";
    stage("headers", { status: response.status, elapsedMs: elapsed(), mediaType, ...signals });
    const text = await readBody(response, (generation ? 48 : 8) * 1024 * 1024);
    stage("response", { elapsedMs: elapsed(), bytes: Buffer.byteLength(text) });
    return {
      status: response.status, text, elapsedMs: elapsed(),
      location: response.headers?.get("location"), signals,
    };
  } catch (error) {
    stage("response", { phase: response ? "body" : "headers", elapsedMs: elapsed(),
      networkCode: error?.cause?.code ?? error?.code, timedOut: error?.name === "TimeoutError" });
    throw new FigmaRemoteError("NETWORK_ERROR_OR_TIMEOUT",
      generation ? "未取得完整响应，服务端可能已受理。请检查积分，不要重发。"
        : "未取得完整的只读验证响应，无法确认登录状态。", {
        elapsedMs: Math.round(performance.now() - started),
        phase: response ? "body" : "headers",
        mayHaveBeenAccepted: generation, doNotRetry: generation,
      });
  }
}

// Only read the first-party page's structured bootstrap data. Neither a public
// file, a file owner, a status code nor the presence of cookies proves login.
function pageOptions(text, json) {
  let initial = json;
  if (!initial) {
    const match = /<script\b([^>]*?\sdata-initial(?=[\s=>])[^>]*)>([\s\S]*?)<\/script\s*>/i.exec(text);
    if (!match) return null;
    if (/\stype\s*=\s*["']application\/json["']/i.test(match[1]) && match[2].trim()) {
      initial = parseJson(match[2]);
    } else {
      const attr = /\sdata-initial\s*=\s*(?:"([^"]+)"|'([^']+)')/i.exec(match[1]);
      if (!attr) return null;
      const encoded = attr[1] ?? attr[2];
      initial = parseJson(encoded.replace(/&(?:quot|#34|#x22);/gi, '"')
        .replace(/&(?:apos|#39|#x27);/gi, "'").replaceAll("&lt;", "<")
        .replaceAll("&gt;", ">").replaceAll("&amp;", "&"));
    }
  }
  if (initial?.INITIAL_OPTIONS) return initial.INITIAL_OPTIONS;
  return initial?.current_user || initial?.currentUser ? initial : null;
}

function notSignedIn(value) {
  return value.logged_in === false || value.isLoggedIn === false || value.is_logged_in === false ||
    value.anonymous || value.is_anonymous || value.is_guest || value.isAnonymous || value.isGuest;
}

function identity(options, fileKey) {
  if (!options || typeof options !== "object") return { issue: "BOOTSTRAP_MISSING" };
  if (notSignedIn(options) || options.existing_session === false ||
      options.error || options.cortex_error) return { issue: "NO_ACTIVE_USER" };
  const file = options.editing_file ?? options.file;
  const keys = [file?.key, file?.file_key, options.file_key].filter(k => k != null);
  if (keys.some(k => k !== fileKey)) return { issue: "FILE_MISMATCH" };

  // The current editor puts the viewer in INITIAL_OPTIONS.user_data.
  // Only use it with a positive session marker and the requested design.
  const fields = ["current_user", "currentUser"];
  if (keys.length) fields.push("user");
  if (Object.hasOwn(options, "user_data")) {
    if (options.existing_session !== true || !keys.length) return { issue: "SESSION_CONTEXT_MISSING" };
    fields.push("user_data");
  }
  const users = fields.filter(name => Object.hasOwn(options, name)).map(name => options[name]);
  if (!users.length || users.some(user => !validId(user?.id) || notSignedIn(user))) {
    return { issue: "NO_ACTIVE_USER" };
  }
  const userId = users[0].id;
  // Analytics can contradict an identity, but can never establish one.
  const analyticsId = options.user_analytics_data?.user_id;
  if (users.some(user => user.id !== userId) || (analyticsId != null && analyticsId !== userId)) {
    return { issue: "IDENTITY_CONFLICT" };
  }
  const version = options.client_version ?? options.clientVersion;
  return {
    userId,
    ...(validVersion(version) && { clientVersion: version }),
  };
}

export async function probeSession(snapshot) {
  const headers = { ...sessionHeaders(snapshot), accept: "text/html" };
  const options = { method: "GET", headers, cache: "no-store", redirect: "manual",
    signal: AbortSignal.timeout(20000) };
  const url = FIGMA_ORIGIN + "/design/" + snapshot.fileKey + "/";
  let result = await request(url, options);
  // Follow a canonical file-name redirect once, only on this origin and file.
  if ([301, 302, 303, 307, 308].includes(result.status) && result.location) {
    const next = URL.canParse(result.location, url) ? new URL(result.location, url) : null;
    if (next && designFileKey(next) === snapshot.fileKey && next.href !== url) {
      const second = await request(next, options);
      second.elapsedMs += result.elapsedMs;
      result = second;
    }
  }
  const { status, elapsedMs, text } = result;
  const verdict = (valid, reason) => ({ valid, reason, status, elapsedMs });
  if (result.signals.verification) return verdict(null, "WAF_CHALLENGE");
  if (status === 202) return verdict(null, "LOGIN_RESPONSE_UNCONFIRMED");
  if (status === 429) return verdict(null, "RATE_LIMITED");
  if (snapshot.expectedTeamId && [404,410].includes(status)) return verdict(null, "TEAM_FILE_UNAVAILABLE");
  const json = parseJson(text);
  if (rejected(status, json)) return verdict(false, "AUTH_REJECTED");
  if (status !== 200 || json?.cortex_error || json?.error) return verdict(null, "UNEXPECTED_STATUS");
  const page = pageOptions(text, json);
  const api = identity(page, snapshot.fileKey);
  if (api.issue) {
    return { ...verdict(null, "IDENTITY_UNCONFIRMED"), issue: api.issue };
  }
  if (snapshot.api?.userId && api.userId !== snapshot.api.userId) {
    return verdict(false, "ACCOUNT_MISMATCH");
  }
  const view = pageContext(page, snapshot.fileKey);
  if (view.issue) return { ...verdict(null, "IDENTITY_UNCONFIRMED"), issue:view.issue };
  const pinned = process.env.FIGMA_WEB_IMAGE_TEAM_ID?.trim();
  const expected = snapshot.expectedTeamId ?? snapshot.api?.teamId ?? pinned;
  if ((expected || pinned) && (!view.matched || !view.teamId)) return verdict(null, "TEAM_UNCONFIRMED");
  if ((expected && view.teamId !== expected) || (pinned && view.teamId !== pinned)) return verdict(false, "TEAM_MISMATCH");
  if (snapshot.expectedPlanId && snapshot.expectedPlanId !== view.planId) return verdict(false, "TEAM_PLAN_CHANGED");
  if (snapshot.expectedProjectId && !view.projectId) return verdict(null, "PROJECT_UNCONFIRMED");
  if (snapshot.expectedProjectId && snapshot.expectedProjectId !== view.projectId) return verdict(false, "PROJECT_MISMATCH");
  // Rebuild file-specific settings. Switching teams must drop the old team and plan.
  snapshot.api = apiSettings({...api, teamId:view.teamId, clientVersion:api.clientVersion ?? snapshot.api?.clientVersion});
  if (view.planId) snapshot.api.planId = view.planId;
  if (view.balance?.userId !== api.userId) delete view.balance;
  snapshot.view = view;
  return verdict(true, "SIGNED_IN_USER");
}

function validateDimension(value, name) {
  if (!Number.isInteger(value) || value < 256 || value > 2048 || value % 8 !== 0) {
    const suggested = Number.isFinite(value) ? Math.max(256, Math.min(2048, Math.round(value / 8) * 8)) : 1024;
    throw new FigmaRemoteError("INVALID_SIZE",
      (name === "width" ? "宽度" : "高度") + "必须是 256 到 2048 之间且能被 8 整除的整数。建议使用 " +
        suggested + " 像素。本次未提交生图。", { field: name, suggested, generationSubmitted: false });
  }
}

export function validateGeneration(input) {
  const prompt = typeof input?.prompt === "string" ? input.prompt.trim() : "";
  if (!prompt || prompt.length > 12000) {
    throw new FigmaRemoteError("INVALID_PROMPT", "提示词必须是 1 到 12000 个字符的字符串。");
  }
  const { reference_images, reference_order, preview_id, aspect_ratio } = input;
  const hasPixels = input.width !== undefined || input.height !== undefined;
  if (aspect_ratio !== undefined && (hasPixels || typeof aspect_ratio !== "string" || !Object.hasOwn(ASPECT_RATIOS, aspect_ratio))) {
    throw new FigmaRemoteError("INVALID_ASPECT_RATIO", "请单独指定画幅或像素尺寸。支持 " + Object.keys(ASPECT_RATIOS).join("、") + "。", {generationSubmitted:false});
  }
  let defaults;
  try { defaults = readSettings(); } catch {
    throw new FigmaRemoteError("SETTINGS_UNAVAILABLE", "无法读取生图偏好，请检查插件设置。未提交生图。");
  }
  const [width, height] = hasPixels ? [input.width === undefined ? 1024 : input.width,
    input.height === undefined ? 1024 : input.height] : ASPECT_RATIOS[aspect_ratio ?? defaults.defaultAspectRatio];
  validateDimension(width, "width");
  validateDimension(height, "height");
  orderedReferences(reference_images, reference_order);
  if (preview_id !== undefined && (!reference_images || typeof preview_id !== "string" || !/^[a-f0-9]{64}$/.test(preview_id))) {
    throw new FigmaRemoteError("PREVIEW_CHANGED", "请提供与当前参考图对应的预览编号。", {generationSubmitted:false});
  }
  const model = input.model === undefined ? Object.keys(MODELS).find(id => MODELS[id] === defaults.defaultModel) : input.model;
  if (typeof model !== "string" || !Object.hasOwn(MODELS,model)) {
    throw new FigmaRemoteError("UNSUPPORTED_MODEL", "请选择 " + Object.values(MODELS).join("、") + " 中的一个模型。");
  }
  return { prompt, width, height, model, reference_images, reference_order, preview_id };
}

// Only inspect the signed-in design page. A GET cannot prove a paid endpoint or model works.
export async function inspectCompatibility(snapshot) {
  progress("verify", "正在只读检查登录身份、设计页结构和参考图上下文");
  const probe = await probeSession(snapshot);
  const schemaIssue = ["BOOTSTRAP_MISSING", "SESSION_CONTEXT_MISSING"].includes(probe.issue);
  const code = probe.issue === "TEAM_CONTEXT_CONFLICT" ? probe.issue : /^(TEAM|PROJECT)_/.test(probe.reason) ? probe.reason :
    schemaIssue ? "WEB_SCHEMA_CHANGED" : probe.valid === false ? "REAUTH_REQUIRED" :
    probe.valid !== true ? probe.reason : snapshot.api?.planId ? "PAGE_COMPATIBLE" : "REFERENCE_CONTEXT_MISSING";
  const generation = probe.valid === true;
  return {code, probe, textReady: generation, referencesReady: generation && Boolean(snapshot.api?.planId),
    generationEndpoint: "untested", generationSubmitted:false};
}

export async function generateImage(snapshot, input, hooks = {}) {
  const options = validateGeneration(input);
  const headers = buildRequestHeaders(snapshot);
  const images = hooks.prepared ?? await prepareReferenceImages(options.reference_images, options.reference_order, options.preview_id);
  return withReferences(snapshot, headers, images, async context => {
    const result = await generateOnce(headers, options, context, hooks.beforeSubmit);
    // Publish before detaching references so an interrupted cleanup does not lose the paid result.
    hooks.onImage?.(result);
    return result;
  });
}

async function generateOnce(headers, {prompt,width,height,model}, context, beforeSubmit) {
  const options = {
    method: "POST", headers,
    body: JSON.stringify({
      ...context, prompt, size: { x: width, y: height },
      modelType: model, action: "generate-image",
    }),
    redirect: "error",
    signal: AbortSignal.timeout(180000),
  };
  beforeSubmit?.();
  progress("waiting", "正在提交并等待 Figma 返回图片，请勿重复提交。");
  const { status, text, elapsedMs, signals } = await waitingForImage(() => request(DEFAULTS.endpoint, options));
  const data = parseJson(text);
  const details = {
    status, elapsedMs, ...signals, responseKind: responseKind(text, data),
    mayHaveBeenAccepted: true, doNotRetry: true,
  };
  if (signals.verification) {
    throw new FigmaRemoteError("WAF_CHALLENGE",
      "生图请求收到网页验证要求。请在 Figma 网页完成验证并核对结果和积分。不要自动重发。", details);
  }
  if (status === 429) {
    throw new FigmaRemoteError("RATE_LIMITED",
      "生图请求被限流。请先核对结果和积分，不要自动重发。", details);
  }
  const fault = data?.cortex_error ?? data?.error ?? data?.data?.cortex_error ?? data?.data?.error;
  const faultCode = typeof fault === "string" ? fault : fault?.code ?? fault?.type;
  if (typeof faultCode === "string" && /^(insufficient_(ai_)?credits|(?:ai_)?credits_exhausted|out_of_credits)$/i.test(faultCode)) {
    throw new FigmaRemoteError("INSUFFICIENT_CREDITS", "服务提示积分不足。请先核对结果，再询问是否换用其他团队。未自动重发。", details);
  }
  if (rejected(status, data)) {
    throw new FigmaRemoteError("AUTH_REJECTED", "Figma 拒绝了当前会话。", details);
  }
  if (typeof faultCode === "string" && /^(model_not_found|unsupported_model|model_unavailable|model_not_allowed)$/i.test(faultCode)) {
    throw new FigmaRemoteError("MODEL_UNAVAILABLE", "服务提示该模型不可用。请核对模型权限和积分，未自动换模型。", details);
  }
  if ([404,405,410].includes(status) || (status === 200 && !data)) {
    throw new FigmaRemoteError("WEB_SCHEMA_CHANGED", "生图地址或响应格式可能已变更。请检查接口兼容性和积分，不要重发。", details);
  }
  const states = [data?.status, data?.state, data?.data?.status, data?.data?.state]
    .filter(value => typeof value === "string").map(value => value.trim().toLowerCase());
  if (![200, 202].includes(status) || data?.cortex_error || data?.error ||
      data?.data?.error || data?.data?.cortex_error || data?.success === false || data?.data?.success === false ||
      states.some(state => ["failed", "error", "cancelled", "canceled"].includes(state))) {
    throw new FigmaRemoteError("HTTP_ERROR", "生图服务返回错误，请检查状态和积分。", details);
  }
  // Never re-POST a job or forward session headers to a server-supplied URL.
  const base64 = data?.base64_image ?? data?.image?.base64 ?? data?.data?.base64_image;
  const hasTask = [data, data?.data].some(item => item?.job_id || item?.task_id || item?.operation_id);
  if (states.some(state => ["queued", "pending", "processing", "accepted", "running", "in_progress"].includes(state)) ||
      (status === 202 && !base64 && hasTask)) {
    throw new FigmaRemoteError("GENERATION_PENDING",
      "服务返回了任务信息，尚未确认出图。请查看原任务和积分，不要重发。", details);
  }
  if (status === 202 && !base64) {
    throw new FigmaRemoteError("GENERATION_UNCONFIRMED",
      "HTTP 202 未附图片或明确的验证标记，无法确认结果。请核对积分，不要重发。", details);
  }
  if (!data || typeof data !== "object") {
    throw new FigmaRemoteError("INVALID_RESPONSE", "无法解析生图结果，不能确认是否已扣费。", details);
  }
  if (!base64) {
    throw new FigmaRemoteError("NO_IMAGE", "响应中没有图片，不能确认是否已扣费。", details);
  }
  let image;
  progress("decode", "已收到响应，正在解码并校验图片");
  stage("decode");
  try {
    image = decodeResult(base64);
  } catch {
    throw new FigmaRemoteError("INVALID_IMAGE", "返回的图片无法完整解码，不能确认是否已扣费。", details);
  }
  return {
    status, elapsedMs, model, requestedWidth: width, requestedHeight: height,
    ...image, bytes: image.png.length,
    sha256: crypto.createHash("sha256").update(image.png).digest("hex"),
  };
}
