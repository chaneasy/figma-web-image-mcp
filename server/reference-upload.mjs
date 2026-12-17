import crypto from "node:crypto";
import { FIGMA_ORIGIN } from "./config.mjs";
import { stage } from "./diagnostics.mjs";
import { progress } from "./progress.mjs";

const uuid = value => typeof value === "string" &&
  /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(value);
const hash = bytes => crypto.createHash("sha1").update(bytes).digest("hex");
const isObject = value => value && typeof value === "object" && !Array.isArray(value);
const names = {
  thread: "创建图片上下文", init: "初始化上传", transfer: "传输参考图",
  commit: "确认上传", attach: "添加参考图", detach: "清理临时附件",
};

function failed(step, referenceIndex, details = {}) {
  const { status, verification, issue, timedOut } = details;
  const code = verification ? "WAF_CHALLENGE" : status === 429 ? "RATE_LIMITED" :
    status === 401 && step !== "transfer" ? "AUTH_REJECTED" : "REFERENCE_UPLOAD_FAILED";
  const reason = verification ? "Figma 要求网页验证。" : status === 429 ? "Figma 暂时限流。" :
    timedOut ? "上传请求超时。" : issue === "UPLOAD_CONTEXT_MISSING" ? "无法确认当前设计文件的上传权限信息。" : "";
  const prefix = referenceIndex ? "第 " + referenceIndex + " 张图" : "";
  return Object.assign(new Error(prefix + names[step] + "失败。" + reason + "本次未提交生图。"),
    { code, details: { step, ...(referenceIndex && { referenceIndex }), ...details,
      generationSubmitted: false, mayHaveBeenAccepted: false } });
}

async function metadata(response) {
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    if ((size += chunk.length) > 1024 * 1024) throw new Error("Metadata too large");
    chunks.push(chunk);
  }
  const body = JSON.parse(Buffer.concat(chunks,size).toString("utf8"));
  if (!isObject(body) || body.error || body.success === false ||
      (body.status !== undefined && ![200,201,204].includes(body.status))) throw new Error("Unexpected response");
  return body.meta;
}

// A signed upload form is sent only to Figma's blob service. It never receives
// the session headers, file identifiers, original file name or local path.
function transfer(packageInfo, bytes, sha1, filename, mime) {
  if (!isObject(packageInfo) || !isObject(packageInfo.fields) ||
      !Object.keys(packageInfo.fields).length || typeof packageInfo.commit_key !== "string" ||
      !packageInfo.commit_key || typeof packageInfo.upload_url !== "string") throw new Error();
  const url = new URL(packageInfo.upload_url);
  if (url.origin !== "https://blobs.figma.com" || url.username || url.password || url.search || url.hash ||
      !/^\/blobs\/[a-z0-9-]+\/upload\/[a-zA-Z0-9_-]{12,256}$/.test(url.pathname)) throw new Error();
  const form = new FormData();
  for (const [key,value] of Object.entries(packageInfo.fields)) {
    if (!/^[a-z0-9_-]{1,80}$/i.test(key) || key.toLowerCase() === "file" || typeof value !== "string") throw new Error();
    form.append(key,value);
  }
  if (form.get("x-amz-checksum-algorithm")?.toUpperCase() === "SHA1") {
    form.set("x-amz-checksum-sha1",Buffer.from(sha1,"hex").toString("base64"));
  }
  form.append("file",new Blob([bytes], { type:mime }),filename);
  return {url:url.href, body:form};
}

export async function withReferences(snapshot, headers, inputs, generate) {
  if (!inputs.length) return generate({references:[]});
  stage("references",{step:"prepare",referenceCount:inputs.length});
  const owner = {owner_type:"file", owner_id:snapshot.fileKey};
  const base = FIGMA_ORIGIN + "/api/ai_chat";
  const blobs = base + "/" + snapshot.fileKey + "/message_content_blobs";
  const cleanup = [];
  const cache = new Map();

  async function send(step, index, url, body) {
    const started = performance.now(), uploading = step === "transfer", removing = step === "detach";
    const info = {step, ...(index && {referenceIndex:index})};
    try {
      const response = await fetch(url,{
        method:removing ? "DELETE" : "POST",
        ...(uploading ? {body,credentials:"omit"} : {headers,body:JSON.stringify(body)}),
        redirect:"error", signal:AbortSignal.timeout(removing ? 8000 : uploading ? 60000 : 30000),
      });
      info.status = response.status;
      const challenge=response.headers.get("x-amzn-waf-action")?.toLowerCase();
      if (["challenge","captcha"].includes(challenge)) info.verification = challenge;
      if (info.verification || ![200,201,204].includes(response.status)) {
        await response.body?.cancel();
        throw new Error();
      }
      if (uploading || response.status === 204) {
        await response.body?.cancel();
        return null;
      }
      return await metadata(response);
    } catch (error) {
      if (error?.name === "TimeoutError") info.timedOut = true;
      if ([200, 201, 204].includes(info.status) && !info.verification && !info.timedOut) {
        info.issue = "UPLOAD_METADATA_INVALID";
      }
      throw failed(step,index,info);
    } finally {
      info.elapsedMs=Math.round(performance.now()-started);
      stage(removing ? "detach" : "upload",info);
    }
  }

  if (!uuid(snapshot.api?.planId)) throw failed("thread", null, { issue: "UPLOAD_CONTEXT_MISSING" });
  const thread = await send("thread",null,base+"/threads",{
    ...owner,thread_type:"assistant",plan_id:snapshot.api.planId,privacy_mode:"file",
  });
  if (!uuid(thread?.thread_id)) throw failed("thread", null, { issue: "UPLOAD_THREAD_INVALID" });
  const threadId=thread.thread_id;
  const attachmentUrl=base+"/threads/"+threadId+"/attachments";

  async function storeFile(bytes,mime,filename,index) {
    const digest = hash(bytes);
    if (cache.has(digest)) return cache.get(digest);
    const initialized = await send("init",index,blobs+"/"+threadId+"/init_uploads",{
      file_key:snapshot.fileKey, thread_id:threadId, content_sha1s:[digest],
    });
    const entry=initialized?.upload_packages?.[digest];
    if (!entry || entry.content_key !== digest) {
      throw failed("init", index, { issue: "UPLOAD_DIGEST_MISMATCH" });
    }
    // Figma returns a matched digest and "Entity already exists" on later uses.
    // An arbitrary per-item error or a missing upload package must stop the request.
    const state = typeof entry.error_message === "string" ?
      entry.error_message.trim().toLowerCase().replace(/[-_\s]+/g," ").replace(/[.!]$/, "") : "";
    const exists = /^(?:(?:entity|file|blob|content) )?already exists$/.test(state);
    if (exists && entry.package == null) {
      stage("upload",{step:"init",referenceIndex:index,reused:true});
    } else {
      if (entry.error_message || !isObject(entry.package)) {
        throw failed("init", index, { issue: "UPLOAD_PACKAGE_INVALID" });
      }
      let target;
      try { target=transfer(entry.package,bytes,digest,filename,mime); }
      catch { throw failed("init", index, { issue: "UPLOAD_TARGET_INVALID" }); }
      await send("transfer",index,target.url,target.body);
      const key=entry.package.commit_key;
      const committed=await send("commit",index,blobs+"/commit_uploads",{
        file_key:snapshot.fileKey, commit_keys:[key],
      });
      if (committed?.commit_key_to_result?.[key]?.success !== true) {
        throw failed("commit", index, { issue: "UPLOAD_COMMIT_REJECTED" });
      }
    }
    cache.set(digest,entry.content_key);
    return entry.content_key;
  }

  let result, generationError, cleanupFailed = false;
  try {
    const references=[];
    for (const [i, input] of inputs.entries()) {
      const index=i+1;
      progress("upload", "正在上传参考图 " + index + "/" + inputs.length);
      const filename="reference-"+index+(input.mime==="image/jpeg"?".jpg":".png");
      const contentKey=await storeFile(input.data,input.mime,filename,index);
      const thumb=await storeFile(input.thumbnail,"image/png","preview-"+index+".png",index);
      const linked=await send("attach",index,attachmentUrl,{
        ...owner,filename,mimetype:input.mime,blobstore_content_key:contentKey,
        thumbnail_blobstore_content_key:thumb,
      });
      const id=linked?.attachment?.id;
      if (!uuid(id)) throw failed("attach", index, { issue: "UPLOAD_ATTACHMENT_INVALID" });
      cleanup.push({id,index});
      references.push({contentKey,type:"file"});
    }
    result = await generate({ references, aiChatThreadId: threadId });
  } catch (error) {
    generationError = error;
    throw error;
  } finally {
    // Unlink only IDs returned for this operation. A cleanup failure never
    // discards a paid result, changes its status, or triggers a second POST.
    if (cleanup.length) progress("cleanup", "正在移除本次参考图的临时关联");
    await Promise.all(cleanup.map(async ({id,index})=>{
      try { await send("detach",index,attachmentUrl+"/"+id,owner); }
      catch { cleanupFailed=true; }
    }));
    if (cleanupFailed) {
      stage("cleanup", { code: "REFERENCE_CLEANUP_FAILED", referenceCleanupFailed: true });
      if (generationError?.details) generationError.details.referenceCleanupFailed = true;
    }
  }
  if (cleanupFailed) result.referenceCleanupFailed = true;
  return result;
}
