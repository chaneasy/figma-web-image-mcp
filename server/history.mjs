import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { getDataDir, MODELS } from './config.mjs';
import { atomicWrite } from './atomic-write.mjs';
import { prepareOutput, discardOutput } from './output.mjs';
import { validatePngBytes } from './png.mjs';

const DAY = 86400000;
const idPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const hash = data => createHash('sha256').update(data).digest('hex');
const states = {
  preparing: '正在准备，尚未提交', submitted: '正在等待生成结果', not_submitted: '未提交生图',
  unknown: '已尝试提交，结果未确认，请核对积分，不要重发', saved: '已保存',
  fallback: '已保存至备用位置', unsaved: '图片已生成，原位置保存失败',
};
const fail = (code, message, details) => Object.assign(new Error(message), {code, details});

// Separate from diagnostics. Do not keep prompts, reference paths, account IDs or remote bodies.
function folder() {
  const dir = path.join(getDataDir(), 'generation-history');
  fs.mkdirSync(dir, {recursive: true, mode: 0o700});
  if (!fs.lstatSync(dir).isDirectory()) throw fail('HISTORY_UNAVAILABLE', '历史目录无效。');
  return dir;
}
function filename(dir, id, suffix = '.json') {
  if (typeof id !== 'string' || !idPattern.test(id)) throw fail('INVALID_HISTORY_ID', '请从生成历史中选择有效的记录编号。');
  return path.join(dir, id + suffix);
}
function readBounded(file, max) {
  const before = fs.lstatSync(file);
  if (!before.isFile() || before.size < 1 || before.size > max) throw Error('Invalid file');
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
  try {
    const now = fs.fstatSync(fd);
    if (before.ino !== now.ino || before.dev !== now.dev || before.size !== now.size || !now.isFile()) throw Error('File changed');
    const bytes = Buffer.alloc(now.size);
    if (fs.readSync(fd,bytes,0,bytes.length,0) !== bytes.length) throw Error('Short read');
    return bytes;
  } finally { fs.closeSync(fd); }
}
function rows(dir) {
  const result = [];
  for (const name of fs.readdirSync(dir)) {
    const id = name.slice(0, -5);
    if (!name.endsWith('.json') || !idPattern.test(id)) continue;
    try {
      const row = JSON.parse(readBounded(filename(dir,id), 32768));
      if (row.id !== id || !Number.isSafeInteger(row.created) || row.created < 0 || row.created > Date.now()+DAY ||
          !Object.hasOwn(states, row.state) ||
          !Object.hasOwn(MODELS, row.model)) continue;
      result.push(row);
    } catch { /* A corrupt entry cannot authorize a file read or obscure the other entries. */ }
  }
  return result.sort((a,b) => b.created - a.created);
}
function cacheFile(dir, id) { return filename(dir, id, '.png.cache'); }
function cacheSize(dir, row) {
  try {
    const stat = fs.lstatSync(cacheFile(dir,row.id));
    if (stat.isFile() && row.created >= Date.now()-7*DAY) return stat.size;
  } catch { /* No cached copy. */ }
  return 0;
}
function prune(dir) {
  let bytes = 0, count = 0;
  const keep = new Set();
  for (const [i, row] of rows(dir).entries()) {
    if (i >= 100 || row.created < Date.now() - 30*DAY) {
      fs.unlinkSync(filename(dir,row.id));
      continue;
    }
    const size = cacheSize(dir,row);
    if (size && count < 10 && bytes + size <= 128*1024*1024) {
      keep.add(row.id); bytes += size; count++;
    }
  }
  for (const name of fs.readdirSync(dir)) {
    if (!name.endsWith('.png.cache')) continue;
    const id = name.slice(0,-10);
    if (idPattern.test(id) && !keep.has(id)) fs.unlinkSync(cacheFile(dir,id));
  }
}

function stateOf(row) {
  if (!['preparing','submitted'].includes(row.state)) return row.state;
  if (Number.isInteger(row.pid) && row.pid > 0 && Date.now() - row.updated < 30*60000) {
    try { process.kill(row.pid, 0); return row.state; } catch { /* interrupted */ }
  }
  return row.state === 'submitted' ? 'unknown' : 'not_submitted';
}
function publicRow(dir, row) {
  const state = stateOf(row);
  const active = state === 'submitted' || state === 'preparing';
  return { id: row.id, createdAt: new Date(row.created).toISOString(), state, status: states[state],
    ...(active && {progress: row.progress}), code: row.code, model: row.model, width: row.width, height: row.height,
    referenceCount: row.referenceCount, output_path: row.output_path, cached: Boolean(cacheSize(dir,row)),
    doNotRetry: state !== 'not_submitted' };
}
export function listHistory({limit = 10, id} = {}) {
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw fail('INVALID_ARGUMENTS', '请指定 1 至 100 条记录。');
  const dir = folder();
  if (id !== undefined) filename(dir, id);
  const entries = rows(dir).filter(row => row.created >= Date.now()-30*DAY && (id === undefined || row.id === id))
    .slice(0,limit).map(row => publicRow(dir,row));
  return {ok: true, entries, count: entries.length, message: entries.length ? '仅显示本机记录，找回时将校验图片。' : '没有匹配的本机记录。'};
}
export function clearHistory(args) {
  if (args?.confirm !== true) throw fail('CONFIRM_REQUIRED', '清理历史需要明确确认，不会删除用户保存的 PNG。');
  const dir = folder();
  let records = 0, copies = 0;
  for (const name of fs.readdirSync(dir)) {
    const ext = name.endsWith('.png.cache') ? '.png.cache' : '.json';
    const id = name.slice(0,-ext.length);
    if (!name.endsWith(ext) || !idPattern.test(id)) continue;
    fs.unlinkSync(filename(dir, id, ext));
    if (ext === '.json') records++; else copies++;
  }
  return {ok:true, records, copies, message:'已清理本机历史和找回副本，保留用户保存的图片。'};
}

// Executed under the generation lock. A pre-POST checkpoint survives a lost client or crash.
export function startHistory(input, enabled, cacheImages) {
  if (!enabled) return null;
  const dir = folder();
  prune(dir);
  const row = {id:randomUUID(), pid:process.pid, state:'preparing', created:Date.now(), model:input.model,
    width:input.width, height:input.height, referenceCount:input.reference_images?.length ?? 0};
  const file = filename(dir,row.id);
  function persist() {
    row.updated = Date.now();
    try { atomicWrite(file, JSON.stringify(row)); }
    catch { throw fail('HISTORY_UNAVAILABLE','无法写入生成历史，请检查数据目录及磁盘空间。'); }
  }
  persist();
  return {
    id: row.id,
    progress(event) { if (row.pid) { row.progress = event; persist(); } },
    findDuplicate(snapshot, digests) {
      row.fingerprint = hash(JSON.stringify([snapshot.api?.userId, snapshot.fileKey, input.model, input.width,
        input.height, input.prompt, digests]));
      const match = rows(dir).find(item => item.id !== row.id && item.fingerprint === row.fingerprint &&
        item.submittedAt >= Date.now()-300000 && item.state !== 'not_submitted');
      if (match) return publicRow(dir, match);
    },
    submit() {
      row.state = 'submitted'; row.submittedAt = Date.now();
      try { persist(); } catch (error) { row.state = 'preparing'; throw error; }
    },
    fail(code) {
      // An intercepted duplicate is the same intent. Keep the real attempt at the top.
      if (code === 'DUPLICATE_GENERATION') { fs.unlinkSync(file); return; }
      row.state = row.state === 'submitted' ? 'unknown' : 'not_submitted';
      row.code = code;
      delete row.pid; delete row.progress;
      persist(); prune(dir);
    },
    finish(image, saved) {
      Object.assign(row, {state: saved.code === 'SUCCESS' ? 'saved' : saved.output_path ? 'fallback' : 'unsaved',
        code: saved.code, output_path: saved.output_path, width: image.width, height: image.height, sha256: image.sha256});
      delete row.pid; delete row.progress;
      persist();
      if (cacheImages) atomicWrite(cacheFile(dir,row.id), image.png);
      prune(dir);
    },
  };
}

export function recoverImage({id, output_path} = {}) {
  const dir = folder();
  if (id !== undefined) filename(dir,id);
  const row = rows(dir).find(entry => entry.created >= Date.now()-30*DAY && (id === undefined || id === entry.id));
  if (!row) throw fail('HISTORY_NOT_FOUND','未找到这条生成历史。');
  const entry = publicRow(dir,row);
  if (!row.sha256) throw fail('RESULT_UNAVAILABLE', entry.status + '。没有可验证的本机图片。', entry);
  const files = [];
  if (typeof row.output_path === 'string' && path.isAbsolute(row.output_path) && /\.png$/i.test(row.output_path)) {
    files.push(['original',row.output_path]);
  }
  if (entry.cached) files.push(['cache',cacheFile(dir,row.id)]);
  for (const [source, file] of files) {
    let bytes;
    try {
      bytes = readBounded(file, 32*1024*1024);
      if (hash(bytes) !== row.sha256) continue;
      validatePngBytes(bytes);
    } catch { continue; }
    let target = source === 'original' ? file : null;
    if (output_path !== undefined) {
      const destination = prepareOutput(output_path);
      try { target = destination.publish(bytes); } finally { discardOutput(destination); }
    }
    const report = {ok:true, id:row.id, source, output_path:target, width:row.width, height:row.height,
      generationSubmitted:false, message:'已从本机找回并校验图片，没有重新生成。'};
    return {structuredContent:report, content:[{type:'text',text:JSON.stringify(report)},
      {type:'image',mimeType:'image/png',data:bytes.toString('base64')}]};
  }
  throw fail('RESULT_UNAVAILABLE','原图和副本均不可用或校验失败。没有重新生成，请先检查原保存位置。', entry);
}
