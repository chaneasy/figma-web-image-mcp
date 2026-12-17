import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { atomicWrite } from './atomic-write.mjs';
import { getDataDir, validId, validateFileKey, FIGMA_ORIGIN } from './config.mjs';
import { loadSession, readSessionStatus, saveBindings, previousBindings } from './session-store.mjs';
import { probeSession } from './figma-api.mjs';
import { observations, saveObservation, snapshotSchema } from './team-snapshots.mjs';
import { cleanLabel } from './team-context.mjs';
import { startSelection, confirmTeam, consumeSelection } from './generation-selection.mjs';
import { directoryConfigured, checkDirectoryAccount, directoryPage, dailyUsage } from './team-api.mjs';

const fail = (code, message) => { throw Object.assign(new Error(message), {code}); };
const invalid = () => fail('INVALID_ARGUMENTS','请检查团队、文件或项目参数，ID 需使用字符串。');
const location = () => path.join(getDataDir(),'team-directory.json');
const teamUrl = id => FIGMA_ORIGIN+'/files/team/'+id+'/all-folders';

// The local directory contains only explicit bookmarks and routing preferences.
// Verified design keys and plan IDs stay in the user's existing encrypted session.
function readDirectory() {
  try {
    const file = location();
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 512*1024) throw Error();
    const data = JSON.parse(fs.readFileSync(file,'utf8'));
    if (data.version !== 1 || !Array.isArray(data.teams) || data.teams.length > 500 ||
        data.teams.some(t=>!validId(t?.id) || cleanLabel(t.name)!==t.name) ||
        new Set(data.teams.map(t=>t.id)).size !== data.teams.length ||
        [data.currentId,data.defaultId].some(v=>v!==null && !data.teams.some(t=>t.id===v))) throw Error();
    return data;
  } catch (error) {
    if (error.code === 'ENOENT') return {version:1,teams:[],currentId:null,defaultId:null};
    fail('TEAM_DIRECTORY_INVALID','团队目录无法读取，未自动切换。请检查 team-directory.json。');
  }
}
function storeDirectory(data) {
  if (data.teams.length > 500) fail('TEAM_LIMIT','最多保存 500 个团队。');
  atomicWrite(location(), JSON.stringify(data));
}
function optionalSession() {
  const {meta,loginPending} = readSessionStatus();
  return meta && !meta.revoked && !loginPending ? loadSession() : null;
}
function bindingOf(snapshot) {
  const id = snapshot?.api?.teamId;
  if (!validId(id)) return null;
  const {teamName, fileName, projectId, projectName} = snapshot.view ?? {};
  return {id, teamName, fileKey:snapshot.fileKey, fileName, projectId, projectName, planId:snapshot.api.planId};
}
function bindings(snapshot) {
  const entries = new Map();
  const original = bindingOf(snapshot);
  if (original && !snapshot.pendingDefault) entries.set(original.id, original);
  for (const item of snapshot?.bindings ?? []) entries.set(item.id,item);
  return entries;
}
function catalog(data, snapshot) {
  const map = new Map();
  const add = (id,name) => {
    if (validId(id)) map.set(id,{id, name:cleanLabel(name) || map.get(id)?.name || id});
  };
  for (const team of snapshot?.view?.known ?? []) add(team.id,team.name);
  const candidate=snapshot?.pendingDefault?.candidate;
  if (candidate) add(candidate.id,candidate.teamName);
  for (const b of bindings(snapshot).values()) add(b.id,b.teamName);
  for (const t of data.teams) add(t.id,t.name===t.id ? null : t.name);
  return map;
}
function currentId(data,snapshot) {
  return data.currentId ?? data.defaultId ?? snapshot?.api?.teamId ?? null;
}
function parseTeam(value) {
  if (validId(value)) return value;
  if (typeof value !== 'string' || !value.trim() || value.length>2048) invalid();
  if (!value.includes('://')) return null;
  let url;
  try { url = new URL(value); } catch { invalid(); }
  const id = /^\/files\/(?:\d+\/)?team\/(\d+)(?:\/|$)/.exec(url.pathname)?.[1];
  if (url.origin !== FIGMA_ORIGIN || url.username || url.password || !validId(id)) invalid();
  return id;
}
function resolve(data,snapshot,value) {
  if (value === undefined) {
    const id=currentId(data,snapshot);
    if (!id) fail('TEAM_REQUIRED','请先选择团队，或提供团队链接。');
    return id;
  }
  const id=parseTeam(value);
  if (id) return id;
  const norm = s => s.trim().normalize('NFKC').toLowerCase();
  const matches = [...catalog(data,snapshot).values()].filter(t=>norm(t.name)===norm(value));
  if (matches.length>1) fail('AMBIGUOUS_TEAM','多个团队同名，请用团队 ID 或链接选择。');
  if (!matches.length) fail('TEAM_NOT_FOUND','未找到该团队。首次添加请提供团队链接和名称。');
  return matches[0].id;
}
function info(data,snapshot,id) {
  if (!id) return null;
  const record = catalog(data,snapshot).get(id);
  const bound = bindings(snapshot).get(id);
  return {id, name:record?.name ?? id, url:teamUrl(id), current:currentId(data,snapshot)===id,
    isDefault:data.defaultId===id, bound:Boolean(bound),
    ...(bound && {fileKey:bound.fileKey, fileName:bound.fileName || undefined, projectId:bound.projectId,
      projectName:bound.projectName || undefined})};
}
function pinned(id) {
  const pin=process.env.FIGMA_WEB_IMAGE_TEAM_ID?.trim();
  if (pin && pin!==id) fail('TEAM_MISMATCH','当前环境配置锁定了其他团队，未切换或提交生图。');
}
function forTeam(snapshot,id,explicitFile,{rebind=false,projectId}={}) {
  pinned(id);
  if (!validId(snapshot?.api?.userId)) fail('FIGMA_LOGIN_REQUIRED','请先完成 Web MCP 登录，再验证团队设计文件。');
  const bound=bindings(snapshot).get(id);
  if (!explicitFile && !bound) fail('TEAM_FILE_REQUIRED','该团队尚未绑定设计文件。请提供该团队的设计链接，未使用其他团队代替。');
  if (!explicitFile && projectId && bound.projectId!==projectId) {
    fail('PROJECT_FILE_REQUIRED','请用 figma_list_files 查看所选项目，或提供该项目的设计文件链接。本次不会更改绑定。');
  }
  const fileKey=explicitFile || bound.fileKey;
  // Construct a fresh request context. Never carry plan, client or team headers between files.
  return {version:snapshot.version, browser:snapshot.browser, cookies:snapshot.cookies,
    fileKey, api:{userId:snapshot.api.userId}, expectedTeamId:id, expectedProjectId:projectId,
    expectedPlanId:!rebind && fileKey===bound?.fileKey ? bound.planId : undefined};
}
export function loginTeamId() {
  const data=readDirectory();
  const id=data.currentId ?? data.defaultId;
  if (id) pinned(id);
  return id;
}
export function activeSession(snapshot, team) {
  if (snapshot.pendingDefault && team===undefined) return snapshot;
  const data=readDirectory();
  if (team===undefined && !currentId(data,snapshot)) return snapshot;
  const id=resolve(data,snapshot,team);
  if (!data.currentId && !data.defaultId && team===undefined && !snapshot.bindings?.length && !snapshot.api?.userId) return snapshot;
  return forTeam(snapshot,id);
}
// The current directory can differ from the team used for paid requests.
function automaticTeam(data,bound) {
  return data.defaultId ?? (bound.size===1 ? bound.keys().next().value : null);
}
export function generationSession(snapshot,args) {
  if (snapshot.pendingDefault) {
    throw Object.assign(new Error('首次使用请先展示团队、项目和文件，等待用户确认默认设置或选择其他文件。'),
      {code:'DEFAULT_CONFIRMATION_REQUIRED',details:{setup:defaultSetup(snapshot)}});
  }
  // An incomplete or expired manual choice must never charge the default team.
  if (['selection_id','project_id','project_confirmed','file_key'].some(k=>Object.hasOwn(args,k))) {
    consumeSelection(snapshot,args);
    const key=args.file_key===undefined ? undefined : validateFileKey(args.file_key);
    if (args.file_key!==undefined && !key) invalid();
    return forTeam(snapshot,args.team,key,{projectId:args.project_id});
  }
  const data=readDirectory();
  const bound=bindings(snapshot);
  const id=args.team===undefined ? automaticTeam(data,bound) : resolve(data,snapshot,args.team);
  if (!id) {
    if (!bound.size) fail('TEAM_FILE_REQUIRED','尚未绑定设计文件。请提供 Figma 设计链接，用 figma_select_team 绑定后再生成。');
    fail('TEAM_REQUIRED','多个团队已绑定文件且未设置默认团队。请用 figma_list_teams 列出已绑定团队，只询问本次使用哪个团队。');
  }
  return forTeam(snapshot,id,undefined,{projectId:bound.get(id)?.projectId});
}
export function prepareLoginBindings(snapshot) {
  const data=readDirectory();
  const expected=data.currentId ?? data.defaultId;
  if (expected && snapshot.api?.teamId!==expected) fail('TEAM_MISMATCH','设计文件未能匹配当前选择的团队，请打开该团队的设计文件再确认登录。');
  const item=bindingOf(snapshot);
  const map=new Map(previousBindings(snapshot.api.userId).map(b=>[b.id,b]));
  // A first login is a proposal, not permission to spend team credits.
  // Re-authentication must not silently replace a previously chosen file.
  if (!map.size) snapshot.pendingDefault={id:randomUUID(),candidate:item};
  else {
    delete snapshot.pendingDefault;
    if (item && !map.has(item.id)) map.set(item.id,item);
  }
  snapshot.bindings = [...map.values()];
  if (snapshot.view) delete snapshot.view.balance;
  return info(data,snapshot,item?.id);
}

export const fileNotice='此文件仅用于调用 Figma AI 生图。生成的图片会保存到本地，不会自动插入 Figma 画板，也不会修改原设计。';

export function defaultSetup(snapshot) {
  if (!snapshot?.pendingDefault) return undefined;
  const {id,candidate}=snapshot.pendingDefault;
  const team=candidate?.teamName || snapshot.view?.known?.find(t=>t.id===candidate?.id)?.name || candidate?.id || '未识别';
  const project=candidate?.projectName || candidate?.projectId || '未识别';
  const file=candidate?.fileName || candidate?.fileKey || snapshot.view?.fileName || snapshot.fileKey;
  const question=candidate ? '是否将这个团队和文件设为默认生图环境？\n1. 确认设为默认\n2. 选择其他团队或文件' :
    '未能核实团队，请提供一个可访问的 Figma 设计文件链接重新识别。';
  return {team,project,file,teamId:candidate?.id,projectId:candidate?.projectId,
    confirmationId:candidate ? id : undefined, canConfirm:Boolean(candidate),
    message:['团队　'+team,'项目　'+project,'文件　'+file,fileNotice,
      '设置默认文件不扣费，实际生图会消耗 Figma AI 积分。',question].join('\n'),
    instructions:'向用户展示 message 并等待回复。明确同意后才可调用 figma_select_team，仅传 confirm_default=confirmationId。改选时传 file_key 预览新文件。'};
}
async function verify(snapshot) {
  const result=await probeSession(snapshot);
  if (!result.valid) fail(result.issue ?? result.reason,'未能确认当前账号、设计文件和团队归属，未改写绑定或提交生图。');
  return snapshot;
}

async function confirmDefault(data,snapshot,args) {
  if (Object.keys(args).length!==1) invalid();
  const pending=snapshot?.pendingDefault;
  if (!pending?.candidate || pending.id!==args.confirm_default) {
    fail('DEFAULT_CONFIRMATION_EXPIRED','待确认的文件已变化或已确认。请用 figma_get_current_team 查看当前设置。');
  }
  const item=pending.candidate;
  const context=forTeam(snapshot,item.id,item.fileKey,{projectId:item.projectId});
  context.expectedPlanId=item.planId;
  const verified=await verify(context);
  const confirmed=bindingOf(verified);
  const old=data.teams.find(t=>t.id===item.id);
  if (!old) data.teams.push({id:item.id,name:confirmed.teamName || item.id});
  data.defaultId=item.id;
  data.currentId=null;
  // Persist the preference before lifting the encrypted generation guard.
  storeDirectory(data);
  // Use the chosen design as the login file too. A discarded candidate must
  // never become an implicit binding when the session is loaded again.
  snapshot.fileKey=verified.fileKey;
  snapshot.api=verified.api;
  snapshot.view={...verified.view,known:verified.view.known.length ? verified.view.known : snapshot.view?.known};
  delete snapshot.view.balance;
  snapshot.bindings=[confirmed];
  delete snapshot.pendingDefault;
  saveBindings(snapshot,snapshot.bindings);
  return {ok:true,code:'DEFAULT_CONFIRMED',ready:true,team:info(data,snapshot,item.id),
    message:'已将该团队和文件设为默认。仅在用户已明确要求生图且尚未提交时继续原请求。'};
}

async function select(data,snapshot,args) {
  if (args.confirm_default!==undefined) return confirmDefault(data,snapshot,args);
  const choosing=snapshot?.pendingDefault && !args.register_only;
  if (choosing && (!args.file_key || Object.keys(args).some(k=>!['file_key','team'].includes(k)))) {
    fail('DEFAULT_CONFIRMATION_REQUIRED','请用 figma_get_current_team 查看待确认的默认设置。改选请传设计文件链接 file_key。');
  }
  if (args.browser_snapshot !== undefined && !args.register_only) invalid();
  if (args.register_only && (args.set_default!==undefined || args.file_key || args.use_default)) invalid();
  if (args.name && (!cleanLabel(args.name) || (validId(args.name) && args.name!==args.team))) invalid();
  if (args.use_default && (args.team!==undefined || args.set_default!==undefined || args.name || args.file_key)) invalid();
  if (args.use_default && !data.defaultId) fail('NO_DEFAULT_TEAM','尚未设置默认团队。');
  const infer = !args.use_default && args.team===undefined;
  if (infer && !args.file_key) invalid();
  let verified;
  if (infer) {
    if (!snapshot?.api?.userId) fail('FIGMA_LOGIN_REQUIRED','请先完成 Web MCP 登录，再用设计文件识别团队。');
    verified=await verify({cookies:snapshot.cookies,browser:snapshot.browser,api:{userId:snapshot.api.userId},fileKey:validateFileKey(args.file_key)});
    if (!verified.view.teamId) fail('TEAM_UNCONFIRMED','无法从该文件确认团队，未保存。');
  }
  const id=infer ? verified.view.teamId : args.use_default ? data.defaultId : resolve(data,snapshot,args.team);
  const old=catalog(data,snapshot).get(id);
  if (!args.register_only) pinned(id);
  if (!infer && args.file_key!==undefined) {
    const key=validateFileKey(args.file_key);
    if (!key) invalid();
    verified=await verify(forTeam(snapshot,id,key,{rebind:true}));
  } else if (!infer && !args.register_only && bindings(snapshot).has(id)) {
    verified=await verify(forTeam(snapshot,id));
  }
  if (choosing) {
    snapshot.pendingDefault={id:randomUUID(),candidate:bindingOf(verified)};
    saveBindings(snapshot,snapshot.bindings);
    return {ok:true,code:'DEFAULT_CONFIRMATION_REQUIRED',ready:false,setup:defaultSetup(snapshot)};
  }
  const bookmark={id,name:cleanLabel(args.name) || (old?.name!==id && old?.name) || verified?.view?.teamName || id};
  data.teams=data.teams.filter(t=>t.id!==id).concat(bookmark);
  if (data.teams.length>500) fail('TEAM_LIMIT','最多保存 500 个团队。');
  if (!args.register_only) {
    if (args.set_default===true) data.defaultId=id;
    if (args.set_default===false && data.defaultId===id) data.defaultId=null;
    data.currentId=args.use_default || args.set_default ? null : id;
  }
  if (verified) {
    const map=bindings(snapshot);
    map.set(id,bindingOf(verified));
    snapshot.bindings=[...map.values()];
    saveBindings(snapshot,snapshot.bindings);
  }
  if (args.browser_snapshot) saveObservation(id,args.browser_snapshot);
  storeDirectory(data);
  const code=args.register_only?'TEAM_REGISTERED':verified?'TEAM_SELECTED':'TEAM_FILE_REQUIRED';
  return {ok:true,code,team:info(data,snapshot,id),ready:Boolean(verified),
    message:args.register_only?'已添加本机团队书签，未改变当前团队。':verified?'已验证并选中该团队的设计文件。':
      '已保存团队选择，尚未绑定可验证的设计文件。请在 Web MCP 登录时打开该团队的文件，或登录后用 file_key 绑定。'};
}

async function projects(data,snapshot,args,files) {
  const id=resolve(data,snapshot,args.team);
  const team=info(data,snapshot,id);
  if (args.file_key!==undefined) {
    if (!args.selection_id || args.project_id || args.project_path || args.source || args.offset || args.limit) invalid();
    const checked=await verify(forTeam(snapshot,id,validateFileKey(args.file_key)));
    const {projectId,projectName,fileName}=checked.view;
    if (!projectId) fail('PROJECT_UNCONFIRMED','该设计页没有明确的项目归属。请核对链接或提供同一项目的其他设计文件。');
    return {ok:true,source:'verified_design_page',partial:true,team,total:1,nextOffset:null,
      projects:[{id:projectId,name:projectName || projectId,fileKey:checked.fileKey,fileName}]};
  }
  if (args.project_id!==undefined && args.project_path!==undefined) invalid();
  const route=args.project_path ?? (args.project_id ? [args.project_id] : []);
  if (!Array.isArray(route) || route.length>16 || route.some(i=>!validId(i)) || new Set(route).size!==route.length) invalid();
  const remote=args.source==='rest' || (args.source!=='local' && directoryConfigured());
  if (!remote) {
    const item=bindings(snapshot).get(id);
    const entries=item ? [item] : snapshot ? [] : observations(id);
    const results=new Map();
    for (const entry of entries) {
      if (files && (!route.length || (route.length===1 && entry.projectId===route[0]))) {
        results.set(entry.fileKey,{fileKey:entry.fileKey,name:entry.fileName || entry.fileKey,observedAt:entry.observedAt});
      } else if (!files && entry.projectId && !route.length) {
        results.set(entry.projectId,{id:entry.projectId,name:entry.projectName || entry.projectId,
          projectPath:[entry.projectId],observedAt:entry.observedAt});
      }
    }
    return {ok:true,source:!item && entries.length?'browser_snapshot':'bindings',partial:true,team,
      ...pageOf([...results.values()],args,files?'files':'projects'),
      message:'仅包含绑定或已记录的网页快照，可能不完整。查询完整目录请配置只读 REST 令牌。'};
  }
  if (files && !route.length) fail('PROJECT_REQUIRED','请先列出项目，再指定 project_id 或 project_path。');
  await checkDirectoryAccount(snapshot?.api?.userId);
  const listing=await directoryPage(id,route,files);
  const key=files?'files':'projects';
  return {ok:true,source:'figma_rest',team,teamName:listing.teamName,projectName:listing.projectName,
    ...pageOf(listing[key],args,key)};
}
function pageOf(items,args,key) {
  const offset=args.offset ?? 0, limit=args.limit ?? 50;
  return {[key]:items.slice(offset,offset+limit), total:items.length, nextOffset:offset+limit<items.length?offset+limit:null};
}
async function credits(data,snapshot,args) {
  if (args.team===undefined && !currentId(data,snapshot) && !snapshot && !args.include_usage && data.teams.length) {
    const balances=[];
    for (const t of data.teams.slice(0,20)) balances.push(await credits(data,snapshot,{team:t.id}));
    return {ok:true,balances,source:'local',partial:data.teams.length>balances.length,live:false,
      message:'当前没有选中团队。仅显示本机最近记录的网页读数，不能跨计划累加。'};
  }
  const id=resolve(data,snapshot,args.team);
  const team=info(data,snapshot,id);
  const result={ok:true,team,remaining:null,available:false,live:false,source:'unavailable',
    message:'未获取实时余额。请在该团队的 Figma 文件中打开主菜单 → AI balance 查看。用量并不等同于余额。'};
  if (!team.bound) {
    if (args.include_usage) fail('USAGE_UNAVAILABLE','查询计划用量前需验证该团队的设计文件。');
    const observed=!snapshot && observations(id).find(item=>item.balance);
    if (!observed) return result;
    const stale=Date.now()-Date.parse(observed.observedAt)>86400000 ||
      (observed.balance.resetDate && observed.balance.resetDate<=new Date().toISOString().slice(0,10));
    return {...result,source:'browser_snapshot',live:false,observedAt:observed.observedAt,
      available:!stale,remaining:stale?null:observed.balance.remaining,monthly:observed.balance.monthly,
      resetDate:observed.balance.resetDate,stale:Boolean(stale),
      message:stale?'网页快照已过期，请从该团队的 AI balance 刷新。':'仅为网页读取时的快照，未实时核对。请同时说明读取时间。'};
  }
  const checked=await verify(forTeam(snapshot,id));
  if (checked.view.balance) Object.assign(result,{remaining:checked.view.balance.remaining, available:true,
    source:'verified_design_page', live:true, checkedAt:new Date().toISOString(),message:'当前账号、团队与文件计划匹配的网页余额。'});
  if (args.include_usage) result.usage=await dailyUsage(checked,args.days ?? 7);
  return result;
}

const text = {type:'string',minLength:1,maxLength:2048};
const team={...text,description:'精确团队名称、数字 ID 或 Figma 团队链接。重名时用 ID。'};
const paging={limit:{type:'integer',minimum:1,maximum:100},offset:{type:'integer',minimum:0,maximum:1000000}};
const folderArgs={team,project_id:text,project_path:{type:'array',items:text,minItems:1,maxItems:16},
  source:{type:'string',enum:['auto','local','rest']},...paging};
export const selectionId={type:'string',minLength:1,maxLength:36,description:'本次 figma_list_teams 返回的 selection_id，仅限本次生成。'};
function tool(name,title,description,properties,readOnlyHint=true) {
  return {name,title,description,inputSchema:{type:'object',additionalProperties:false,properties},
    annotations:{readOnlyHint, destructiveHint:false,openWorldHint:true}};
}
export const teamTools=[
  tool('figma_list_teams','列出团队','列出已知团队。普通生图无需调用。仅在用户要求手动选择项目或临时文件时传 for_generation=true。refresh=true 只读刷新当前设计页。',
    {refresh:{type:'boolean'},for_generation:{type:'boolean',description:'开启本次生图选择，返回本页团队的 selection_id。'},...paging}),
  tool('figma_select_team','切换或绑定团队','按名称、ID 或链接切换。首次提供团队及 file_key 验证绑定。只给设计链接时自动识别团队。set_default=true 设为默认，use_default=true 恢复默认。register_only=true 仅保存书签。',
    {team,name:{...text,maxLength:160,description:'本机团队别名'},file_key:text,set_default:{type:'boolean'},use_default:{type:'boolean'},register_only:{type:'boolean'},browser_snapshot:snapshotSchema,
      confirm_default:{type:'string',minLength:1,maxLength:36,description:'首次登录展示 setup.message 后，用户明确同意才可单独传入 setup.confirmationId。改选时仅传 file_key 重新预览。'}},false),
  tool('figma_get_current_team','当前团队与生图设置','显示当前目录团队、默认团队和自动生图目标 generationTeam。verify_remote=true 只读核对当前目录团队的设计文件。',{verify_remote:{type:'boolean'}}),
  tool('figma_list_projects','列出项目与文件夹','列出团队项目，传 project_id 或 project_path 查看下级。普通生图无需调用。手动选择项目时传 selection_id 和 team 数字 ID。',
    {...folderArgs,selection_id:selectionId,file_key:{...text,description:'生图选项目时，若目录不全，可另传用户提供的设计链接，只读识别项目。需带 team 和 selection_id，省略目录和分页参数。'}}),
  tool('figma_list_files','列出项目文件','传顶层 project_id 或逐层 project_path，列出文件夹的直属文件。列出文件不会改变绑定。',folderArgs),
  tool('figma_get_credits','检查团队积分','只读检查团队余额。若 live=false 仅为网页快照，请报告时间。未知时返回 null。include_usage=true 另查有授权的计划用量，不会估算余额。',
    {team,include_usage:{type:'boolean'},days:{type:'integer',minimum:1,maximum:31}}),
];
export async function handleTeam(name,args) {
  const properties=teamTools.find(t=>t.name===name).inputSchema.properties;
  if (!args || typeof args!=='object' || Array.isArray(args)) invalid();
  for (const [key,value] of Object.entries(args)) {
    if (!Object.hasOwn(properties,key)) invalid();
    const rule=properties[key];
    if (rule.type==='object' && (!value || Array.isArray(value))) invalid();
    if (rule.type==='integer' ? !Number.isInteger(value)||value<rule.minimum||value>rule.maximum :
        rule.type==='array' ? !Array.isArray(value)||!value.length : typeof value!==rule.type) invalid();
    if (typeof value==='string' && (!value.trim() || value.length>rule.maxLength || (rule.enum && !rule.enum.includes(value)))) invalid();
  }
  const data=readDirectory();
  const snapshot=optionalSession();
  if (name==='figma_select_team') return select(data,snapshot,args);
  if (name==='figma_list_projects' && args.selection_id) {
    if (!validId(args.team)) invalid();
    pinned(args.team);
    const record=confirmTeam(snapshot,args.selection_id,args.team);
    const report=await projects(data,snapshot,args,false);
    record(report.projects);
    return {...report,selection_id:args.selection_id, instructions:report.projects.length ?
      '请列出该团队的项目，提醒生成会消耗积分，等用户明确选择项目后才可调用 figma_generate_image。即使只有一项也要询问。' :
      '没有可确认的项目。请核对目录，或请用户提供设计链接，带上 file_key 再调用 figma_list_projects 识别项目。切勿自动生图。'};
  }
  if (name==='figma_list_projects' || name==='figma_list_files') return projects(data,snapshot,args,name==='figma_list_files');
  if (name==='figma_get_credits') return credits(data,snapshot,args);
  const id=currentId(data,snapshot);
  if (args.refresh || args.verify_remote) {
    if (!snapshot) fail('FIGMA_LOGIN_REQUIRED','需要先完成 Web MCP 登录。');
    const checked=await verify(activeSession(snapshot));
    if (checked.view.known.length) snapshot.view={...snapshot.view,known:checked.view.known};
  }
  const current=info(data,snapshot,id), defaultTeam=info(data,snapshot,data.defaultId);
  if (name==='figma_get_current_team') return {ok:true,current,defaultTeam,hasSession:Boolean(snapshot),
    setup:defaultSetup(snapshot),generationTeam:snapshot?.pendingDefault ? null : info(data,snapshot,automaticTeam(data,bindings(snapshot))),
    verified:Boolean(args.verify_remote && current?.bound), message:snapshot?.pendingDefault?'请先确认默认生图文件。':!id?'尚未选择团队。':!current.bound?'当前团队还未绑定设计文件。':'生成前会再次核对文件归属。'};
  const teams=[...catalog(data,snapshot).keys()].map(key=>info(data,snapshot,key));
  const page=pageOf(teams,args,'teams');
  const selection=args.for_generation ? {selection_id:startSelection(snapshot,page.teams),
    instructions:page.teams.length ? '向用户展示已知团队并等待选择。收到回复后，用所选团队 ID 和本页 selection_id 调用 figma_list_projects。不要自动选用默认团队。' :
      '未找到已知团队。请提供团队或设计文件链接，完成绑定后重新列出团队。'} : {};
  return {ok:true, partial:true, source:'bookmarks_and_design_page', ...page, ...selection,
    message:'包括本机书签和设计页已识别的团队。缺少团队时可用团队链接添加，书签不代表成员权限。'};
}
