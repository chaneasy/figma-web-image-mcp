// Directory credentials are opt-in, read-only, and never used for web generation.
import { validId } from './config.mjs';

const DAY = 86400000;
const base = 'https://api.figma.com';
function failure(code, message, details) {
  return Object.assign(new Error(message), {code, details});
}
function invalid() { throw failure('DIRECTORY_RESPONSE_INVALID', 'Figma 返回的目录或用量格式异常，未采用这些数据。'); }
function id(value) {
  if (!validId(value)) throw failure('INVALID_DIRECTORY_ID', '团队和文件夹 ID 需要使用数字字符串。');
  return value;
}
function label(value) {
  if (typeof value !== 'string' || !value.trim()) invalid();
  return value.replace(/[\x00-\x1f\x7f]/g,' ').trim().slice(0,256);
}

export function directoryConfigured() {
  return Boolean(process.env.FIGMA_WEB_IMAGE_REST_TOKEN || process.env.FIGMA_WEB_IMAGE_OAUTH_TOKEN);
}

async function get(route, plan = false) {
  const token = plan ? process.env.FIGMA_WEB_IMAGE_PLAN_TOKEN : process.env.FIGMA_WEB_IMAGE_REST_TOKEN;
  const oauth = !plan && process.env.FIGMA_WEB_IMAGE_OAUTH_TOKEN;
  if (token && oauth) throw failure('CONFIG_MISMATCH', '目录查询只需配置一种 REST 认证方式。');
  if (!token && !oauth) throw failure('DIRECTORY_AUTH_REQUIRED', '完整目录需要配置 Figma REST 只读授权。也可以直接用设计文件链接绑定团队。');
  const headers = token ? {'X-Figma-Token':token} : {Authorization:'Bearer '+oauth};
  let response;
  try {
    response = await fetch(base + route, { method:'GET', headers:{...headers, accept:'application/json'},
      redirect:'error', cache:'no-store', credentials:'omit', signal:AbortSignal.timeout(15000) });
  } catch { throw failure('DIRECTORY_UNAVAILABLE','无法连接 Figma 官方只读接口。请检查网络，未提交生图。'); }
  if (response.status !== 200) {
    await response.body?.cancel().catch(()=>{});
    const status = response.status;
    if (status === 429) throw failure('RATE_LIMITED','Figma 限制了目录或用量请求，请稍后重试。',{status});
    if ([401,403].includes(status)) throw failure('DIRECTORY_ACCESS_DENIED', plan ?
      '请检查计划令牌的 org:ai_metering_usage_read 权限。' : '请检查 Figma 令牌的 folders:read、current_user:read 及文件夹访问权限。',{status});
    throw failure('DIRECTORY_UNAVAILABLE','无法读取所选团队的目录或用量。',{status});
  }
  const chunks = [];
  let size = 0;
  try {
    for await (const bytes of response.body) {
      size += bytes.length;
      if (size > 8*1024*1024) invalid();
      chunks.push(bytes);
    }
    const json = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (!json || json.error || Array.isArray(json)) invalid();
    return json;
  } catch { invalid(); }
}

export async function checkDirectoryAccount(userId) {
  if (!userId) return;
  const me = await get('/v1/me');
  if (!validId(userId) || me.id !== userId) throw failure('ACCOUNT_MISMATCH','目录令牌与 Web 登录账号不一致。');
}

export async function folders(teamId, parent) {
  const data = await get(parent ? '/v2/folders/'+id(parent)+'/folders' : '/v2/teams/'+id(teamId)+'/folders');
  if (!Array.isArray(data.folders)) invalid();
  return {name:label(data.name), projects:data.folders.map(item=>{
    if (!item || item.parent_folder_id !== (parent ?? null)) invalid();
    return {id:id(item.id), name:label(item.name), parentId:item.parent_folder_id};
  })};
}

// Descend from the chosen team rather than trusting an unrelated folder ID.
export async function directoryPage(teamId, parents, fileListing) {
  const top = await folders(teamId);
  let listing = top;
  for (const [index, folderId] of parents.entries()) {
    if (!listing.projects.some(item=>item.id === folderId)) {
      throw failure('PROJECT_MISMATCH','该文件夹不在所选团队或指定的上级目录中。请先列出项目并使用返回的路径。');
    }
    if (fileListing && index === parents.length-1) {
      const data = await get('/v2/folders/'+id(folderId)+'/files');
      if (!Array.isArray(data.files)) invalid();
      const files = data.files.map(file=>{
        if (typeof file?.key !== 'string' || !/^[A-Za-z0-9]{10,128}$/.test(file.key)) invalid();
        return {fileKey:file.key, name:label(file.name)};
      });
      return {teamName:top.name, projectName:label(data.name),files};
    }
    listing = await folders(teamId,folderId);
  }
  return {teamName:top.name, projects:listing.projects.map(folder=>({...folder, projectPath:[...parents,folder.id]}))};
}

// The public usage endpoint returns consumption, not a plan's live balance.
// Restrict the request to one explicitly configured email, then recheck user and plan IDs.
export async function dailyUsage(snapshot, days) {
  const email = process.env.FIGMA_WEB_IMAGE_USAGE_EMAIL?.trim();
  const {planId, userId} = snapshot.api;
  if (!process.env.FIGMA_WEB_IMAGE_PLAN_TOKEN || !email || !planId || !validId(userId)) {
    throw failure('USAGE_UNAVAILABLE','需要已验证的文件计划、计划用量令牌及本人的用量邮箱，才能查询每日消耗。');
  }
  if (!Number.isInteger(days) || days<1 || days>31) throw failure('INVALID_ARGUMENTS','查询天数应在 1 至 31 之间。');
  const today = Date.now();
  const date = t => new Date(t).toISOString().slice(0,10);
  const start = date(today-(days-1)*DAY), end = date(today);
  const query = new URLSearchParams({start_date:start,end_date:end,user_email:email,limit:'1000'});
  const cursors = new Set();
  let seatUsed = 0, sharedUsed = 0, count = 0;
  let teamSeatUsed = 0, teamSharedUsed = 0, teamRows = 0;
  for (;;) {
    const result = await get('/v1/ai_usage/daily?'+query,true);
    if (!Array.isArray(result.rows) || typeof result.has_next_page !== 'boolean') invalid();
    for (const row of result.rows) {
      if (row?.plan_id !== planId || row.user_id !== userId) {
        throw failure('USAGE_SCOPE_MISMATCH','用量记录不属于当前文件计划或登录账号，未返回用量。');
      }
      if (typeof row.day !== 'string' || row.day<start || row.day>end ||
          ![row.seat_credits_sum,row.plan_credits_sum].every(n=>Number.isSafeInteger(n)&&n>=0)) invalid();
      seatUsed += row.seat_credits_sum; sharedUsed += row.plan_credits_sum; count++;
      if (snapshot.api.teamId && row.team_id === snapshot.api.teamId) {
        teamSeatUsed += row.seat_credits_sum; teamSharedUsed += row.plan_credits_sum; teamRows++;
      }
    }
    if (!result.has_next_page) break;
    const cursor = result.next_cursor;
    if (!cursor || typeof cursor !== 'string' || cursor.length>2048 || cursors.has(cursor) || cursors.size>=9) invalid();
    cursors.add(cursor); query.set('cursor',cursor);
  }
  return {fromUTC:start, throughUTC:end, scope:'user_in_plan', rows:count,
    team:{rows:teamRows,seatUsed:teamRows ? teamSeatUsed : null,sharedUsed:teamRows ? teamSharedUsed : null},
    seatUsed:count ? seatUsed : null, sharedUsed:count ? sharedUsed : null};
}
