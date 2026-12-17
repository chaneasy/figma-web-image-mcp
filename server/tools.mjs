import { clearObservations } from "./team-snapshots.mjs";
import { activeSession, defaultSetup, fileNotice, generationSession, handleTeam, loginTeamId, prepareLoginBindings, teamTools } from "./teams.mjs";
import { checkEnvironment } from "./doctor.mjs";
import * as managedBrowser from "./browser.mjs";
import path from "node:path";
import { observeProgress, progress } from "./progress.mjs";
import { prepareReferenceImages, previewReferences } from "./reference-images.mjs";
import { startHistory, listHistory, recoverImage, clearHistory } from "./history.mjs";
import { stage, traced, readSettings } from "./diagnostics.mjs";
import { handleSettings, settingsTools } from "./settings.mjs";
import { validateFileKey } from "./config.mjs";
import { generateImage, inspectCompatibility, probeSession, validateGeneration } from "./figma-api.mjs";
import { withOperationLock } from "./operation-lock.mjs";
import { validDirectory, prepareOutput, saveImage, discardOutput } from "./output.mjs";
import {
  beginLogin, clearSessionFiles, loadSession, pendingLogin, readSessionStatus, saveSession,
} from "./session-store.mjs";

function textResult(value, isError = false) {
  return {
    content: [{ type: "text", text: JSON.stringify(value, null, 2) }],
    ...(isError ? { isError: true } : {}),
  };
}

export function errorResult(code, message, details) {
  return textResult({ ok: false, code, message, details }, true);
}

function validateSnapshotForSave(capture) {
  const cookies = capture.cookies;
  const required = ["figma.session", "__Host-figma.authn", "figma.mst"];
  if (!Array.isArray(cookies) ||
      !required.every((name) => cookies.some((item) => item.name === name && item.value))) {
    throw Object.assign(new Error("尚未检测到完整登录态，请确认在专用窗口进入了设计文件。"),
      { code: "LOGIN_NOT_DETECTED" });
  }
  return {
    version: 2,
    createdAt: new Date().toISOString(),
    source: "plugin-managed-chrome-cdp",
    fileKey: capture.fileKey,
    browser: { userAgent: capture.userAgent },
    cookies,
  };
}

async function handleLogin(args, browser) {
  stage("browser");
  const opened = await browser.launchLoginBrowser(validateFileKey(args.file_key), loginTeamId());
  beginLogin();
  return textResult({
    ok: opened.targetReady,
    ...opened,
    instructions: opened.targetReady
      ? "专用窗口已定位到设计文件。请手动完成登录，进入文件后回复“已登录”。"
      : "尚未定位到设计文件。请在专用窗口登录并打开指定文件，未指定时只打开一个设计文件，然后回复“已登录”。",
  });
}

function verificationHint(probe) {
  const hints = {
    TEAM_MISMATCH: "文件与所选团队不一致，请重新绑定正确的设计文件。",
    TEAM_FILE_UNAVAILABLE: "无法访问已绑定的设计文件，请检查链接和访问权限，或重新绑定可用的设计文件。",
    TEAM_UNCONFIRMED: "网页没有明确的团队归属，已阻止提交。",
    PROJECT_UNCONFIRMED: "无法核实设计文件所属项目，请核对链接并重新绑定。",
    PROJECT_MISMATCH: "设计文件所属项目已变化，请核对链接并重新绑定。",
    TEAM_PLAN_CHANGED: "该文件的订阅计划已变化，请确认后重新绑定。",
    TEAM_CONTEXT_CONFLICT: "网页中的团队或计划信息冲突，已阻止提交。",
    FILE_MISMATCH: "当前设计文件与指定文件不一致。请核对原链接或重新绑定。",
    IDENTITY_CONFLICT: "页面中的账号信息不一致。请确认账号并刷新设计页。",
    NO_ACTIVE_USER: "未识别到已登录用户。请确认已登录并有权打开该文件。",
    SESSION_CONTEXT_MISSING: "设计页还缺少登录或文件信息。请等待页面完全加载后再确认。",
    BOOTSTRAP_MISSING: "未识别到设计页数据。请确认已通过网页验证，若仍失败请检查插件更新。",
    RATE_LIMITED: "Figma 暂时限制了验证请求。请稍后再检查登录，无需清除会话。",
    WAF_CHALLENGE: "请在 Figma 网页完成验证后再次检查登录。",
    ACCOUNT_MISMATCH: "当前账号和原登录账号不一致。请确认账号后重新登录。",
    AUTH_REJECTED: "Figma 拒绝了当前会话。请检查账号及设计文件权限后重新登录。",
  };
  return hints[probe.issue ?? probe.reason] ?? "无法确认登录身份，请检查网络和设计页状态。";
}

function verificationFailure(probe) {
  if (probe.reason === "WAF_CHALLENGE") {
    return errorResult("WAF_CHALLENGE", "请在专用窗口完成页面验证后再次确认登录。", { probe });
  }
  if (probe.valid === false) {
    return errorResult("LOGIN_NOT_DETECTED", verificationHint(probe), { probe });
  }
  return errorResult("LOGIN_VERIFICATION_INCONCLUSIVE",
    verificationHint(probe) + "未保存新会话，也没有提交生图请求。", { probe });
}

async function closeBrowser(browser) {
  try {
    return await browser.closeManagedBrowser();
  } catch (error) {
    return { closed: false, profileRemoved: false, reason: error.code || "BROWSER_CLOSE_FAILED" };
  }
}

async function handleCompleteLogin(args, browser) {
  // A logout or newer login can invalidate this attempt while the network is slow.
  const loginId = pendingLogin();
  stage("capture");
  const capture = await browser.captureLoginSession(validateFileKey(args.file_key));
  pendingLogin(loginId);
  const snapshot = validateSnapshotForSave(capture);
  const probe = await probeSession(snapshot);
  if (probe.valid !== true) return verificationFailure(probe);
  return withOperationLock("commit", async () => {
    stage("session");
    const team = prepareLoginBindings(snapshot);
    const setup = defaultSetup(snapshot);
    const meta = saveSession(snapshot, loginId);
    stage("cleanup");
    const closed = await closeBrowser(browser);
    const message = !closed.closed ? "专用窗口可能仍在运行，请检查并手动关闭。"
      : !closed.profileRemoved ? "专用窗口已关闭，但临时配置未清理完毕。"
      : "专用窗口已关闭，临时配置已清理。";
    return textResult({
      ok: true, status: "SESSION_SAVED", meta, probe, browser: closed, team, setup,
      prompt: ["Figma 登录成功。" + message, setup?.message ?? fileNotice].join("\n"),
    });
  });
}

async function handleAuthStatus(args) {
  stage("session");
  const { meta, loginPending } = readSessionStatus();
  const local = { has_saved_session: Boolean(meta), remote_verified: false, meta };
  if (loginPending || meta?.revoked) {
    return textResult({
      ...local, ok: false, usable: false,
      code: loginPending ? "LOGIN_PENDING" : "SESSION_CLEAR_INCOMPLETE",
      message: loginPending ? "请在专用窗口登录并打开一个设计文件，再回复“已登录”。窗口已关闭时请重新开始登录。" : "旧会话已禁用，需再次清理文件。",
    }, true);
  }
  if (!meta || args.verify_remote !== true) return textResult({ ...local, ok: true });
  let probe;
  try {
    probe = await probeSession(activeSession(loadSession()));
  } catch (error) {
    return textResult({
      ...local, ok: false, valid: null, code: error.code || "LOGIN_VERIFICATION_INCONCLUSIVE",
      message: error.message, details: error.details,
    }, true);
  }
  return textResult({
    ...local, ok: probe.valid === true, remote_verified: probe.valid === true,
    valid: probe.valid, probe,
    ...(probe.valid !== true && { code: probe.valid === false ? "REAUTH_REQUIRED" : probe.reason,
      message: verificationHint(probe) }),
  }, probe.valid !== true);
}

async function handleCompatibility() {
  const report = await inspectCompatibility(activeSession(loadSession()));
  const {textReady, referencesReady, probe} = report;
  let recent;
  try {
    const last = listHistory({limit:100}).entries.find(entry => ['saved','fallback','unsaved','unknown'].includes(entry.state));
    if (last) recent = { date:last.createdAt, code:last.code, state:last.state };
  } catch { /* The page check is independent of history. */ }
  const message = !textReady ? verificationHint(probe) : referencesReady ?
    "已识别设计页登录身份和参考图上下文。" : "已识别设计页登录身份，缺少参考图上传所需的方案信息。请检查文件权限或网页结构。";
  return textResult({ok:textReady, ...report, lastLocalAttempt:recent,
    message:message + "只读检查未调用生图或上传接口，不能确认模型权限、积分或付费接口可用性。"}, !textReady);
}

async function handleGenerate(args) {
  const keys = ["prompt","team","project_id","project_confirmed","selection_id","file_key","width","height","aspect_ratio","model","output_path","project_dir","reference_images",
    "reference_order","preview_id","allow_repeat"];
  if (!args || typeof args !== "object" || Object.keys(args).some(k => !keys.includes(k)) ||
      (args.allow_repeat !== undefined && typeof args.allow_repeat !== "boolean")) {
    return errorResult("INVALID_ARGUMENTS", "生图参数不正确。本次未发送请求。", {generationSubmitted:false});
  }
  const input = validateGeneration(args);
  let snapshot;
  try { snapshot = generationSession(loadSession(), args); }
  catch (error) { return errorResult(error.code || "PLUGIN_ERROR", error.message, {...error.details,generationSubmitted:false}); }
  const preferences = readSettings();
  const source = args.model === undefined ? "settings" : "override";
  const referenceCount = input.reference_images?.length ?? 0;
  let history;
  try { history = startHistory(input, preferences.historyEnabled, preferences.cacheImages); }
  catch { return errorResult("HISTORY_UNAVAILABLE", "无法安全记录生图状态，请检查历史目录和磁盘空间。本次未提交。", {generationSubmitted:false}); }
  return observeProgress(history?.progress, async () => {
    let destination, saved, submitted = false, historyWarning;
    try {
      progress("preflight", "正在检查会话和保存位置");
      stage("session", { width:input.width, height:input.height, model:input.model, source, referenceCount });
      stage("output");
      let directory = preferences.outputDirectory;
      if (args.output_path === undefined && !directory && args.project_dir !== undefined) {
        if (!validDirectory(args.project_dir)) throw Object.assign(new Error("请提供项目目录的本地绝对路径。"), {code:"INVALID_OUTPUT_PATH"});
        directory = path.join(args.project_dir, "generated");
      }
      destination = prepareOutput(args.output_path, directory);
      const prepared = await prepareReferenceImages(input.reference_images, input.reference_order, input.preview_id);
      const previous = history?.findDuplicate(snapshot, prepared.map(item => item.digest));
      if (previous && !args.allow_repeat) {
        throw Object.assign(new Error("5 分钟内已有相同请求，已阻止重复提交。请先找回原图或检查上次结果。"),
          { code: "DUPLICATE_GENERATION", details: {previous, doNotRetry:true} });
      }
      const check = await inspectCompatibility(snapshot);
      if (!check.textReady || (referenceCount && !check.referencesReady)) {
        const message = check.textReady ? "缺少参考图上传所需的方案信息，请检查文件权限或网页结构。" : verificationHint(check.probe);
        throw Object.assign(new Error(message + "未上传或提交生图。"), {code: check.code, details:{probe:check.probe}});
      }
      if (snapshot.view.balance?.remaining === 0) {
        throw Object.assign(new Error("该团队当前可用积分为零。是否改用其他已绑定团队？未上传或提交生图。"),
          {code:"INSUFFICIENT_CREDITS"});
      }
      const result = await generateImage(snapshot, input, {
        prepared,
        beforeSubmit() { history?.submit(); submitted = true; },
        onImage(image) {
          progress("save", "正在保存图片和更新本机历史");
          stage("save", {width:image.width, height:image.height, bytes:image.bytes});
          saved = saveImage(destination, image.png);
          try { history?.finish(image, saved); }
          catch { historyWarning = "生成历史或找回副本未完整保存。请保留当前图片，不要重发。"; }
        },
      });
      progress("complete", saved.output_path ? "图片已生成并保存" : "已生成，未能写入目标位置，请保留预览");
      const response = textResult({
        ok:Boolean(saved.output_path), generated:true, doNotRetry:true, ...saved,
        teamId:snapshot.api.teamId, projectId:snapshot.view.projectId, historyId:history?.id, historyWarning, status:result.status, elapsedMs:result.elapsedMs, model:result.model, source, referenceCount,
        ...(result.referenceCleanupFailed && {referenceCleanupFailed:true,
          referenceWarning:"图像已生成，但临时附件可能未全部移除。请勿重发生图。"}),
        requestedSize:{width:result.requestedWidth, height:result.requestedHeight},
        width:result.width, height:result.height, bytes:result.bytes, sha256:result.sha256,
        creditsNotice:"本次成功生成会消耗 Figma AI 积分。请勿重复提交。",
      }, !saved.output_path);
      response.content.push({type:"image", data:result.base64, mimeType:"image/png"});
      return response;
    } catch (error) {
      const code = error.code === "AUTH_REJECTED" ? "REAUTH_REQUIRED" : error.code || "PLUGIN_ERROR";
      progress("stopped", submitted ? "请求已发出，请核对结果和积分，不要重发。" : "已停止，本次未提交生图。");
      try { if (!saved) history?.fail(code); } catch { historyWarning = "未能更新本机生成历史。"; }
      return errorResult(code, error.message, { ...error.details, historyId:error.details?.previous?.id ?? history?.id, historyWarning,
        generationSubmitted:submitted, ...(submitted && {doNotRetry:true,mayHaveBeenAccepted:true}) });
    } finally { discardOutput(destination); }
  });
}

async function handleForgetSession(browser) {
  stage("cleanup");
  let failure;
  try {
    clearSessionFiles();
  } catch (error) {
    failure = error;
  }
  try { clearObservations(); } catch {
    failure ??= Object.assign(new Error("网页快照未完全清理，请检查密钥库和本地权限后重新清除。"), {code:"SESSION_CLEAR_INCOMPLETE"});
  }
  const closed = await closeBrowser(browser);
  if (failure) {
    return errorResult("SESSION_CLEAR_INCOMPLETE",
      failure.code === "SESSION_CLEAR_INCOMPLETE" ? failure.message :
        "未能确认登录已禁用或删除，请检查本地目录权限后再次清除。",
      { ...failure.details, browser: closed });
  }
  if (!closed.closed || !closed.profileRemoved) {
    return errorResult("BROWSER_CLEANUP_INCOMPLETE",
      "加密会话已删除，但未确认专用浏览器和临时配置已清理。请关闭专用窗口后再次清理。",
      { sessionCleared: true, browser: closed });
  }
  return textResult({ ok: true, status: "SESSION_CLEARED", browser: closed });
}

export async function callTool(name, args = {}, browser = managedBrowser) {
  if (settingsTools.some(tool => tool.name === name)) return handleSettings(name, args);
  return traced(name, () => dispatch(name, args, browser));
}

async function dispatch(name, args, browser) {
  try {
    if (teamTools.some(tool => tool.name === name)) {
      const report = await withOperationLock("team", () => handleTeam(name,args));
      return { ...textResult(report), structuredContent: report };
    }
    switch (name) {
      case "figma_preview_references":
        return await previewReferences(args);
      case "figma_check_compatibility":
        return await withOperationLock("compatibility", handleCompatibility);
      case "figma_generation_history": {
        const report = listHistory(args);
        return { ...textResult(report), structuredContent: report };
      }
      case "figma_recover_image":
        return recoverImage(args);
      case "figma_clear_history":
        return await withOperationLock("clear", () => textResult(clearHistory(args)));
      case "figma_check_environment": {
        const report = await checkEnvironment(args);
        return { ...textResult(report, !report.ok), structuredContent: report };
      }
      case "figma_login":
        return await withOperationLock("login", () => handleLogin(args, browser));
      case "figma_complete_login":
        return await handleCompleteLogin(args, browser);
      case "figma_auth_status":
        return await withOperationLock("status", () => handleAuthStatus(args));
      case "figma_generate_image":
        return await withOperationLock("generate", () => handleGenerate(args));
      case "figma_forget_session":
        return await withOperationLock("forget", () => handleForgetSession(browser));
      default:
        return errorResult("UNKNOWN_TOOL", "未知工具。");
    }
  } catch (error) {
    if (error.code === "AUTH_REJECTED") {
      return errorResult("REAUTH_REQUIRED", "Figma 拒绝了会话，请重新登录。不要自动重发生图。", error.details);
    }
    return errorResult(error.code || "PLUGIN_ERROR", error.message, error.details);
  }
}
