import test, {afterEach,beforeEach} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {callTool} from '../server/tools.mjs';
import {activeSession, prepareLoginBindings, teamTools} from '../server/teams.mjs';
import {beginLogin, pendingLogin, saveSession, loadSession,clearSessionFiles} from '../server/session-store.mjs';
import {getPaths, DEFAULTS} from '../server/config.mjs';
import {removeKey} from '../server/session-crypto.mjs';
import {probeSession} from '../server/figma-api.mjs';
import {dailyUsage} from '../server/team-api.mjs';

const root=fileURLToPath(new URL('../',import.meta.url));
const vault={skip:process.env.TEST_SYSTEM_VAULT!=='1'};
const A='1111111111111111111', B='2222222222222222222';
const keyA='TestDesignAlpha', keyB='TestDesignBeta';
const planA='11111111-1234-4321-1234-123456789012',planB='22222222-1234-4321-1234-123456789012';
const png='iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
const snapshot=()=>({version:2,cookies:[{name:'test',value:'synthetic-web-only'}],fileKey:keyA,
  api:{userId:'125',teamId:A,planId:planA}});
function page(id,overrides={}) {
  const key=id===A?keyA:keyB;
  return Response.json({INITIAL_OPTIONS:{existing_session:true,user_data:{id:'125'},file_key:key,
    editing_file:{key,team_id:id,name:'test file',team_name:id===A?'Studio':'Beta',folder:{id:'300',name:'Project'}},
    plan_id:id===A?planA:planB,teams:[{id:A,name:'Studio'},{id:B,name:'Beta'}],...overrides}});
}
let dir,hasKey;
beforeEach(t=>{
  dir=fs.mkdtempSync(path.join(os.tmpdir(),'figma-team-test-'));
  hasKey=false;
  for(const key of Object.keys(process.env)) if(key.startsWith('FIGMA_WEB_IMAGE_')) delete process.env[key];
  process.env.FIGMA_WEB_IMAGE_DATA_DIR=dir;
  t.mock.method(globalThis,'fetch',()=>{throw Error('unexpected network request');});
});
afterEach(()=>{
  if(hasKey) removeKey(getPaths().sessionFile);
  fs.rmSync(dir,{recursive:true,force:true});
});
async function run(name,args={}) {return JSON.parse((await callTool('figma_'+name,args)).content[0].text);}
async function login() {
  hasKey=true;
  const source=snapshot();
  fetch.mock.mockImplementation(()=>page(A));
  assert((await probeSession(source)).valid);
  beginLogin();prepareLoginBindings(source);saveSession(source,pendingLogin());
}
function restart(name,args={}) {
  const message={jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'figma_'+name,arguments:args}};
  const r=spawnSync(process.execPath,['server/index.mjs'],{cwd:root,input:JSON.stringify(message)+'\n',encoding:'utf8',timeout:15000});
  assert.equal(r.status,0,r.stderr);return JSON.parse(JSON.parse(r.stdout).result.content[0].text);
}

test('six team tools are registered, listed and usable before Web login',async()=>{
  assert.equal(teamTools.length,6);
  const msg={jsonrpc:'2.0',id:1,method:'tools/list'};
  const out=spawnSync(process.execPath,['server/index.mjs'],{cwd:root,input:JSON.stringify(msg)+'\n',encoding:'utf8'});
  const list=JSON.parse(out.stdout).result.tools;
  assert.equal(list.length,20);
  for(const tool of teamTools)assert(list.some(t=>t.name===tool.name));
  assert.equal((await run('list_teams')).total,0);
  for (const [url,name] of [['https://www.figma.com/files/team/'+A+'/all-folders?fuid=99','Studio'],['https://www.figma.com/files/125/team/'+B+'/recent','Beta']]) {
    assert.equal((await run('select_team',{team:url,name,register_only:true})).code,'TEAM_REGISTERED');
  }
  const list1=await run('list_teams',{limit:1});assert.equal(list1.total,2);assert.equal(list1.nextOffset,1);
  assert.equal((await run('get_current_team')).current,null);
  const entered=await run('select_team',{team:'studio',set_default:true});
  assert.equal(entered.ready,false);assert.equal(entered.code,'TEAM_FILE_REQUIRED');
  await run('select_team',{team:B});
  const current=restart('get_current_team');assert.equal(current.current.id,B);assert.equal(current.defaultTeam.id,A);
  assert.equal((await run('select_team',{use_default:true})).team.id,A);
  assert.equal((await run('get_credits')).remaining,null);
  assert.equal((await run('list_projects')).partial,true);
  assert.equal(fetch.mock.callCount(),0);
  assert(!fs.readFileSync(path.join(dir,'team-directory.json'),'utf8').includes('fuid'));
});

test('ambiguous names, malformed links, pinned teams and extra arguments fail closed',async()=>{
  for(const team of [A,B])await run('select_team',{team,name:'同名',register_only:true});
  assert.equal((await run('select_team',{team:'同名'})).code,'AMBIGUOUS_TEAM');
  for(const team of ['https://example.org/files/team/12','https://me@www.figma.com/files/team/12','http://www.figma.com/files/team/12',123,'']) {
    assert.equal((await run('select_team',{team})).ok,false);
  }
  process.env.FIGMA_WEB_IMAGE_TEAM_ID=A;
  assert.equal((await run('select_team',{team:B})).code,'TEAM_MISMATCH');
  assert.equal((await run('select_team',{team:A,token:'forbidden'})).code,'INVALID_ARGUMENTS');
  assert.equal((await run('get_current_team')).current,null);
  assert.equal(fetch.mock.callCount(),0);
});

test('REST traverses the selected team folder path, bounds results, never sends cookies or returns signed URLs',async()=>{
  process.env.FIGMA_WEB_IMAGE_REST_TOKEN='directory-only';
  const prefix='https://api.figma.com/v2/';
  const replies={
    ['teams/'+A+'/folders']:{name:'Studio',folders:[{id:'51',name:'Widgets',parent_folder_id:null}]},
    'folders/51/folders':{name:'Widgets',folders:[{id:'52',name:'Icons',parent_folder_id:'51'}]},
    'folders/52/files':{name:'Icons',files:[{key:keyA,name:'Icon',thumbnail_url:'private-signed-url'},{key:keyB,name:'File 2'}]},
  };
  fetch.mock.mockImplementation((url,opts)=>{
    assert.equal(opts.method,'GET'); assert.equal(opts.redirect,'error');assert(!opts.headers.cookie);
    assert.equal(opts.headers['X-Figma-Token'],'directory-only');assert(url.startsWith(prefix));
    return Response.json(replies[url.slice(prefix.length)]);
  });
  const top=await run('list_projects',{team:A});assert.deepEqual(top.projects[0].projectPath,['51']);
  const sub=await run('list_projects',{team:A,project_id:'51'});assert.deepEqual(sub.projects[0].projectPath,['51','52']);
  const files=await run('list_files',{team:A,project_path:['51','52'],limit:1});
  assert.deepEqual(files.files,[{fileKey:keyA,name:'Icon'}]);assert.equal(files.nextOffset,1);
  assert(!JSON.stringify(files).includes('private-signed-url'));
  assert.equal((await run('list_files',{team:A,project_id:'52'})).code,'PROJECT_MISMATCH');
  assert.equal((await run('list_files',{team:A,project_id:'../x'})).code,'INVALID_ARGUMENTS');
  assert.equal((await run('list_files',{team:A,project_path:['51','51']})).code,'INVALID_ARGUMENTS');
});

test('optional directory access handles denial, rate limiting and non-JSON without leaking credentials',async()=>{
  assert.equal((await run('list_projects',{team:A,source:'rest'})).code,'DIRECTORY_AUTH_REQUIRED');
  process.env.FIGMA_WEB_IMAGE_OAUTH_TOKEN='secret-test';
  for(const [status,code] of [[403,'DIRECTORY_ACCESS_DENIED'],[429,'RATE_LIMITED'],[200,'DIRECTORY_RESPONSE_INVALID']]) {
    fetch.mock.mockImplementation((_url,options)=>{
      assert.equal(options.headers.Authorization,'Bearer secret-test');return new Response('secret-test',{status});
    });
    const result=await run('list_projects',{team:A});assert.equal(result.code,code);assert(!JSON.stringify(result).includes('secret-test'));
  }
});

test('switches and default are persistent, one-shot routing uses only the selected team and does not change settings',vault,async()=>{
  await login();
  const teams=await run('list_teams');assert.equal(teams.total,2);
  assert.equal((await run('select_team',{team:'Studio',set_default:true})).ready,true);
  fetch.mock.mockImplementation(()=>page(B));
  assert.equal((await run('select_team',{team:'Beta',file_key:'https://www.figma.com/design/'+keyB+'/test'})).ready,true);
  const state=restart('get_current_team');assert.equal(state.current.id,B);assert.equal(state.defaultTeam.id,A);
  assert.equal((await run('list_projects')).projects[0].id,'300');
  assert.equal((await run('list_files',{project_id:'300'})).files[0].fileKey,keyB);
  const posts=[];
  fetch.mock.mockImplementation((url,opts)=>{
    if(opts.method==='GET')return page(url.includes(keyA)?A:B);
    assert.equal(url,DEFAULTS.endpoint);posts.push(opts.headers);return Response.json({base64_image:png});
  });
  const one=await run('generate_image',{team:'Studio',prompt:'one',project_dir:dir});
  assert.equal(one.teamId,A);assert.equal((await run('get_current_team')).current.id,B);
  const next=await run('generate_image',{prompt:'two',project_dir:dir});assert.equal(next.teamId,B);
  assert.deepEqual(posts.map(h=>[h['x-figma-team-id'],h['x-figma-file-key']]),[[A,keyA],[B,keyB]]);
  assert.equal((await run('select_team',{use_default:true})).team.id,A);
  const data=fs.readFileSync(path.join(dir,'team-directory.json'),'utf8');assert(!data.includes(keyB)&&!data.includes(planA));
  const logs=fs.readFileSync((await callTool('figma_export_logs')).structuredContent.output_path,'utf8');
  assert(!logs.includes(A)&&!logs.includes(B)&&!logs.includes(keyA)&&!logs.includes('Studio'));
});

test('an unbound, moved, conflicted or reassigned file never silently falls back to another team',vault,async()=>{
  await login();
  const args={prompt:'no charge',project_dir:dir};
  assert.equal((await run('generate_image',{...args,team:B})).code,'TEAM_FILE_REQUIRED');
  assert.equal((await run('select_team',{team:B,file_key:keyA})).code,'TEAM_MISMATCH');
  assert.equal((await run('get_current_team')).current.id,A);
  for(const [extra,code] of [[{editing_file:{key:keyA,team_id:B}},'TEAM_MISMATCH'],[{editing_file:{key:keyA}},'TEAM_UNCONFIRMED'],
    [{team_id:B},'TEAM_CONTEXT_CONFLICT'],[{plan_id:planB},'TEAM_PLAN_CHANGED'],[{user_data:{id:'999'}},'REAUTH_REQUIRED']]) {
    fetch.mock.mockImplementation(()=>page(A,extra));
    const result=await run('generate_image',args);assert.equal(result.code,code);assert.equal(result.details.generationSubmitted,false);
  }
  assert(fetch.mock.calls.every(c=>c.arguments[1].method==='GET'));
});

test('re-login keeps same-account bindings, isolates accounts and discards bindings on logout',vault,async()=>{
  await login();fetch.mock.mockImplementation(()=>page(B));await run('select_team',{team:B,file_key:keyB});
  const reauth=snapshot();reauth.fileKey=keyB;reauth.api.teamId=B;
  await probeSession(reauth);beginLogin();prepareLoginBindings(reauth);assert.equal(reauth.bindings.length,2);
  saveSession(reauth,pendingLogin());
  const other={...reauth,api:{...reauth.api,userId:'987'}};
  beginLogin();prepareLoginBindings(other);assert.equal(other.bindings.length,1);
  saveSession(other,pendingLogin());assert.throws(()=>activeSession(loadSession(),A),{code:'TEAM_FILE_REQUIRED'});
  clearSessionFiles();assert.equal((await run('get_current_team')).current.bound,false);
});

test('a mismatched REST identity is rejected before listing a folder',vault,async()=>{
  await login();process.env.FIGMA_WEB_IMAGE_REST_TOKEN='synthetic-only';
  fetch.mock.mockImplementation((url,opts)=>{assert.equal(url,'https://api.figma.com/v1/me');assert(!opts.headers.cookie);return Response.json({id:'333'});});
  assert.equal((await run('list_projects')).code,'ACCOUNT_MISMATCH');
});

test('unknown balance is null, verified zero stays zero and mismatched scopes are ignored',vault,async()=>{
  await login();assert.equal((await run('get_credits')).remaining,null);
  const meter={team_id:A,user_id:'125',plan_id:planA,remaining:0};
  for(const [item,remaining] of [[meter,0],[{...meter,team_id:B},null],[{...meter,user_id:'999'},null],[{...meter,plan_id:planB},null]]) {
    fetch.mock.mockImplementation(()=>page(A,{ai_credits:item}));const result=await run('get_credits');
    assert.equal(result.remaining,remaining);assert.equal(result.available,remaining!==null);
  }
  assert(fetch.mock.calls.every(c=>c.arguments[1].method==='GET'));
});

test('plan usage follows cursors and checks plan and user without reporting consumption as balance',async()=>{
  process.env.FIGMA_WEB_IMAGE_PLAN_TOKEN='plan-only';process.env.FIGMA_WEB_IMAGE_USAGE_EMAIL='synthetic@example.test';
  const row={plan_id:planA,team_id:A,user_id:'125',day:new Date().toISOString().slice(0,10),seat_credits_sum:6,plan_credits_sum:2};
  fetch.mock.mockImplementation((url,opts)=>{
    const q=new URL(url);assert.equal(q.origin,'https://api.figma.com');assert.equal(q.pathname,'/v1/ai_usage/daily');assert.equal(q.searchParams.get('user_email'),'synthetic@example.test');
    assert.equal(opts.headers['X-Figma-Token'],'plan-only');assert(!opts.headers.cookie);
    return Response.json({rows:[q.searchParams.has('cursor') ? {...row,team_id:B} : row],has_next_page:!q.searchParams.has('cursor'),next_cursor:'next'});
  });
  const result=await dailyUsage(snapshot(),7);assert.equal(result.team.seatUsed,6);assert.equal(result.seatUsed,12);assert.equal(result.sharedUsed,4);assert(!('remaining' in result));
  fetch.mock.mockImplementation(()=>Response.json({rows:[{...row,plan_id:planB}],has_next_page:false}));
  await assert.rejects(dailyUsage(snapshot(),7),{code:'USAGE_SCOPE_MISMATCH'});
});

test('browser snapshots stay private and cannot be used as verified bindings',vault,async()=>{
  const observed_at=new Date().toISOString();
  const browser_snapshot={project_url:'https://www.figma.com/files/team/'+A+'/folder/55',project_name:'Local project',
    file_url:'https://www.figma.com/design/'+keyA+'/Design?node-id=1-2',file_name:'Design',remaining:42,monthly:100,observed_at};
  const args={team:A,name:'Studio',register_only:true,browser_snapshot};
  assert.equal((await run('select_team',{...args,team:B})).code,'INVALID_TEAM_SNAPSHOT');
  assert.equal((await run('select_team',{...args,browser_snapshot:{...browser_snapshot,secret:'not allowed'}})).code,'INVALID_TEAM_SNAPSHOT');
  try {
    const added=await run('select_team',args);assert.equal(added.code,'TEAM_REGISTERED');
    assert.equal((await run('get_current_team')).current,null);
    const credit=restart('get_credits',{team:A});assert.equal(credit.live,false);assert.equal(credit.remaining,42);
    assert.equal(credit.source,'browser_snapshot');assert.equal(credit.observedAt,observed_at);
    const project=await run('list_projects',{team:A});assert.equal(project.projects[0].id,'55');
    const file=await run('list_files',{team:A,project_id:'55'});assert.equal(file.files[0].fileKey,keyA);
    assert.equal((await run('select_team',{team:A})).ready,false);
    assert.equal((await run('generate_image',{team:A,prompt:'test'})).code,'FIGMA_LOGIN_REQUIRED');
    assert.equal(fetch.mock.callCount(),0);
    const encrypted=fs.readFileSync(path.join(dir,'team-snapshots','observations.enc'));
    assert(!encrypted.includes(keyA));assert(!encrypted.includes('Local project'));
    assert(!fs.readFileSync(path.join(dir,'team-directory.json'),'utf8').includes(keyA));
  } finally {
    const cleanup=await run('forget_session');assert.equal(cleanup.status,'SESSION_CLEARED');
  }
  assert.equal((await run('get_credits',{team:A})).remaining,null);
});

test('the selected team is supplied to login, a design link alone can bind a new team',vault,async()=>{
  await login();fetch.mock.mockImplementation(()=>page(B));
  const target=await run('select_team',{file_key:'https://www.figma.com/design/'+keyB+'/test',set_default:true});
  assert.equal(target.team.id,B);assert.equal(target.ready,true);
  let launch;
  const browser={launchLoginBrowser:async(fileKey,teamId)=>{launch={fileKey,teamId};return {targetReady:false};}};
  await callTool('figma_login',{},browser);assert.deepEqual(launch,{fileKey:null,teamId:B});
  const source=snapshot();assert.throws(()=>prepareLoginBindings(source),{code:'TEAM_MISMATCH'});
});
