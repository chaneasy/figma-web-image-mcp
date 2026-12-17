// Optional, host-assisted snapshots of visible Figma UI. No remote-control or session data.
// Keep them separate from verified bindings: a bookmark must never authorize a paid POST.
import fs from 'node:fs';
import path from 'node:path';
import { getDataDir, FIGMA_ORIGIN, designFileKey, validId } from './config.mjs';
import { cleanLabel } from './team-context.mjs';
import { protectJson, unprotectJson, removeKey } from './session-crypto.mjs';

const fail = () => { throw Object.assign(new Error('网页快照无效。请核对团队项目链接、设计链接和可见的 AI balance 数据。'),{code:'INVALID_TEAM_SNAPSHOT'}); };
const properties = {
  project_url:{type:'string',description:'文件所在项目的 Figma 链接，须含 /team/<id>/project/<id> 或 /folder/<id>。'},
  project_name:{type:'string'},file_url:{type:'string'},file_name:{type:'string'},
  observed_at:{type:'string',description:'读取网页时的 ISO 8601 时间。'},
  remaining:{type:'integer',minimum:0}, monthly:{type:'integer',minimum:0}, reset_date:{type:'string'},
};
export const snapshotSchema={type:'object',additionalProperties:false,properties,
  required:['project_url','project_name','file_url','file_name','observed_at'],
  description:'可选。仅 register_only=true 时用于保存用户或宿主从 Figma 可见页面确认的目录及余额快照。不可据此绑定生图。'};
function storeFile(create) {
  const dir=path.join(getDataDir(),'team-snapshots');
  if (create) fs.mkdirSync(dir,{recursive:true,mode:0o700});
  const stat=fs.lstatSync(dir,{throwIfNoEntry:false});
  if (stat && !stat.isDirectory()) fail();
  return path.join(dir,'observations.enc');
}
function readAll() {
  const file=storeFile(false);
  const stat=fs.lstatSync(file,{throwIfNoEntry:false});
  if (!stat) return [];
  if (!stat.isFile() || stat.nlink!==1 || stat.size>4*1024*1024) fail();
  const list=unprotectJson(file);
  if (!Array.isArray(list)) fail();
  return list;
}
export function saveObservation(teamId,input) {
  if (!validId(teamId) || !input || typeof input!=='object' || Array.isArray(input) ||
      Object.keys(input).some(k=>!Object.hasOwn(properties,k)) ||
      snapshotSchema.required.some(k=>typeof input[k]!=='string' || !input[k].trim() || input[k].length>2048)) fail();
  let url;
  try { url=new URL(input.project_url); } catch { fail(); }
  const parts=/^\/files\/(?:\d+\/)?team\/(\d+)\/(?:project|folder)\/(\d+)(?:\/|$)/.exec(url.pathname);
  const fileKey=designFileKey(input.file_url);
  const observed=Date.parse(input.observed_at);
  if (!parts || url.origin!==FIGMA_ORIGIN || url.username || url.password || parts[1]!==teamId || !validId(parts[2]) ||
      !fileKey || !Number.isFinite(observed) || observed>Date.now()+60000 || observed<Date.now()-86400000) fail();
  const item={teamId,projectId:parts[2],projectName:cleanLabel(input.project_name),fileKey,
    fileName:cleanLabel(input.file_name),observedAt:new Date(observed).toISOString()};
  if (input.remaining!==undefined || input.monthly!==undefined || input.reset_date!==undefined) {
    if (!Number.isSafeInteger(input.remaining) || input.remaining<0 ||
        (input.monthly!==undefined && (!Number.isSafeInteger(input.monthly) || input.monthly<0)) ||
        (input.reset_date!==undefined && (typeof input.reset_date!=='string' || !/^\d{4}-\d\d-\d\d$/.test(input.reset_date)))) fail();
    item.balance={remaining:input.remaining,monthly:input.monthly,resetDate:input.reset_date};
  }
  const list=readAll().filter(entry=>entry.fileKey!==fileKey);
  list.push(item);
  list.sort((a,b)=>Date.parse(b.observedAt)-Date.parse(a.observedAt));
  protectJson(list.slice(0,500),storeFile(true));
}
export function observations(teamId) {
  return readAll().filter(item=>item.teamId===teamId);
}
export function clearObservations() {
  const file=storeFile(false);
  if (!fs.lstatSync(file,{throwIfNoEntry:false})) return;
  removeKey(file);
  fs.unlinkSync(file);
}
