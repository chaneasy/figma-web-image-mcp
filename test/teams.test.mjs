import test, {afterEach,beforeEach} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {callTool} from '../server/tools.mjs';
import {activeSession, defaultSetup, generationSession, prepareLoginBindings, teamTools} from '../server/teams.mjs';
import {startSelection,confirmTeam} from '../server/generation-selection.mjs';
import {beginLogin, pendingLogin, saveSession, loadSession,clearSessionFiles} from '../server/session-store.mjs';
import {getPaths, DEFAULTS} from '../server/config.mjs';
import {removeKey} from '../server/session-crypto.mjs';
import {probeSession,inspectCompatibility} from '../server/figma-api.mjs';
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
async function choose(team, project_id='300') {
  const {selection_id}=await run('list_teams',{for_generation:true});
  const result=await run('list_projects',{team,selection_id});
  assert(result.projects.some(item=>item.id===project_id));
  return {team,selection_id,project_id,project_confirmed:true};
}
async function login({pending=false}={}) {
  hasKey=true;
  const source=snapshot();
  fetch.mock.mockImplementation(()=>page(A));
  assert((await probeSession(source)).valid);
  beginLogin();prepareLoginBindings(source);saveSession(source,pendingLogin());
  if (!pending) {
    const result=await run('select_team',{confirm_default:source.pendingDefault.id});
    assert.equal(result.code,'DEFAULT_CONFIRMED');
  }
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
  assert.deepEqual(list.find(t=>t.name==='figma_generate_image').inputSchema.required,['prompt']);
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

test('a new login proposes a named file and guards automatic and manual requests until confirmed',async()=>{
  const source=snapshot();
  fetch.mock.mockImplementation(()=>page(A));
  assert((await probeSession(source)).valid);
  assert.equal(prepareLoginBindings(source).bound,false);
  const setup=defaultSetup(source);
  assert.deepEqual([setup.team,setup.project,setup.file],['Studio','Project','test file']);
  assert.match(setup.message,/不会自动插入 Figma 画板/);
  assert.match(setup.message,/其他团队或文件/);
  assert.match(setup.message,/不扣费/);
  for(const args of [{},{team:A},{team:B,allow_repeat:true},{selection_id:'invalid',file_key:keyB}]) {
    assert.throws(()=>generationSession(source,args),{code:'DEFAULT_CONFIRMATION_REQUIRED'});
  }
  assert.equal(fetch.mock.callCount(),1);
});

test('missing team cannot be confirmed and incomplete labels are never invented',()=>{
  const source={...snapshot(),api:{userId:'125'}};
  prepareLoginBindings(source);
  const setup=defaultSetup(source);
  assert.equal(setup.canConfirm,false);assert.equal(setup.confirmationId,undefined);
  assert.equal(setup.team,'未识别');assert.equal(setup.project,'未识别');assert.equal(setup.file,keyA);
  assert.throws(()=>generationSession(source,{}),{code:'DEFAULT_CONFIRMATION_REQUIRED'});
});

test('restart preserves the pending setup, reselecting only binds the final confirmed file',vault,async()=>{
  await login({pending:true});
  const initial=restart('get_current_team');
  assert.equal(initial.generationTeam,null);assert.equal(initial.defaultTeam,null);
  const old=initial.setup.confirmationId;
  assert(old);assert.equal(initial.setup.project,'Project');
  const early=restart('generate_image',{prompt:'test',team:A,allow_repeat:true});
  assert.equal(early.code,'DEFAULT_CONFIRMATION_REQUIRED');assert.equal(early.details.generationSubmitted,false);
  assert.equal(early.details.setup.confirmationId,old);
  assert.equal((await run('generation_history')).count,0);
  assert.equal((await run('select_team',{team:A,set_default:true})).code,'DEFAULT_CONFIRMATION_REQUIRED');
  assert.equal((await run('select_team',{team:A,confirm_default:old})).code,'INVALID_ARGUMENTS');
  fetch.mock.mockImplementation(()=>page(B));
  const choice=await run('select_team',{file_key:keyB});
  assert.equal(choice.ready,false);assert.equal(choice.setup.team,'Beta');
  const next=choice.setup.confirmationId;assert.notEqual(next,old);
  assert.equal((await run('select_team',{confirm_default:old})).code,'DEFAULT_CONFIRMATION_EXPIRED');
  assert.equal(restart('get_current_team').defaultTeam,null);
  fetch.mock.mockImplementation(()=>page(B,{editing_file:{key:keyB,team_id:B,folder_id:'999'}}));
  assert.equal((await run('select_team',{confirm_default:next})).code,'PROJECT_MISMATCH');
  assert.equal((await run('get_current_team')).generationTeam,null);
  fetch.mock.mockImplementation(()=>page(B));
  assert.equal((await run('select_team',{confirm_default:next})).code,'DEFAULT_CONFIRMED');
  assert.equal((await run('select_team',{confirm_default:next})).code,'DEFAULT_CONFIRMATION_EXPIRED');
  const state=restart('get_current_team');
  assert.equal(state.setup,undefined);assert.equal(state.defaultTeam.id,B);
  assert.equal(state.generationTeam.fileKey,keyB);assert.equal(state.generationTeam.projectName,'Project');
  assert.equal(generationSession(loadSession(),{}).fileKey,keyB);
  assert.throws(()=>generationSession(loadSession(),{team:A}),{code:'TEAM_FILE_REQUIRED'});
  assert(fetch.mock.calls.every(c=>c.arguments[1].method==='GET'));
  const text=fs.readFileSync(path.join(dir,'team-directory.json'),'utf8');
  for(const value of [next,old,keyA,keyB,'Project','test file']) assert(!text.includes(value));
});

test('logging in again invalidates an unanswered proposal and retains an existing user’s confirmed file',vault,async()=>{
  await login({pending:true});
  const old=(await run('get_current_team')).setup.confirmationId;
  await login({pending:true});
  assert.equal((await run('select_team',{confirm_default:old})).code,'DEFAULT_CONFIRMATION_EXPIRED');
  const next=(await run('get_current_team')).setup.confirmationId;
  await run('select_team',{confirm_default:next});
  const other={...snapshot(),fileKey:'SameTeamOtherDesign',view:{projectId:'400'}};
  beginLogin();prepareLoginBindings(other);saveSession(other,pendingLogin());
  const reloaded=loadSession();
  assert.equal(defaultSetup(reloaded),undefined);
  assert.equal(generationSession(reloaded,{}).fileKey,keyA);
  assert.equal((await run('get_current_team')).defaultTeam.projectId,'300');
});

test('direct generation uses only the default or sole binding, never an arbitrary bookmark or login',async()=>{
  const source={...snapshot(),view:{teamName:'Studio',projectId:'300',known:[{id:B,name:'Beta'}]}};
  const one=generationSession(source,{});
  assert.equal(one.fileKey,keyA);assert.equal(one.expectedTeamId,A);
  assert.equal(one.expectedPlanId,planA);assert.equal(one.expectedProjectId,'300');
  assert.throws(()=>generationSession(source,{team:B}),{code:'TEAM_FILE_REQUIRED'});
  assert.throws(()=>generationSession({api:{userId:'125'}},{}),{code:'TEAM_FILE_REQUIRED'});
  source.bindings=[{id:B,fileKey:keyB,projectId:'301',planId:planB}];
  assert.throws(()=>generationSession(source,{}),{code:'TEAM_REQUIRED'});
  assert.equal(generationSession(source,{team:'Beta'}).fileKey,keyB);
  await run('select_team',{team:B,set_default:true});
  const selected=generationSession(source,{});
  assert.equal(selected.fileKey,keyB);assert.equal(selected.expectedProjectId,'301');
  assert.equal(generationSession(source,{team:'Studio'}).fileKey,keyA);
  source.bindings=[];
  assert.throws(()=>generationSession(source,{}),{code:'TEAM_FILE_REQUIRED'});
  assert.equal(fetch.mock.callCount(),0);
});

test('manual project routing still requires the two choices and cannot fall back to automatic routing',()=>{
  const source={...snapshot(),view:{projectId:'300'}};
  const selection_id=startSelection(source,[{id:A}]);
  const args={selection_id,team:A,project_id:'300',project_confirmed:true};
  const attempt=overrides=>()=>generationSession(source,{...args,...overrides});
  for (const partial of [{project_id:'300'},{project_confirmed:false},{file_key:keyB},{selection_id:null}]) {
    assert.throws(()=>generationSession(source,partial),{code:'TEAM_CONFIRMATION_REQUIRED'});
  }
  assert.throws(attempt({selection_id:undefined}),{code:'TEAM_CONFIRMATION_REQUIRED'});
  assert.throws(attempt({}),{code:'TEAM_CONFIRMATION_REQUIRED'});
  assert.throws(()=>confirmTeam(source,selection_id,B),{code:'TEAM_MISMATCH'});
  confirmTeam(source,selection_id,A)([{id:'300'}]);
  for (const project_confirmed of [false,undefined,'true']) {
    assert.throws(attempt({project_confirmed}),{code:'PROJECT_CONFIRMATION_REQUIRED'});
  }
  assert.throws(attempt({team:B}),{code:'TEAM_MISMATCH'});
  assert.throws(attempt({project_id:'301'}),{code:'PROJECT_MISMATCH'});
  assert.equal(attempt({})().expectedProjectId,'300');
  assert.throws(attempt({allow_repeat:true}),{code:'SELECTION_EXPIRED'});
  assert.equal(fetch.mock.callCount(),0);
});

test('changed, missing or conflicting project evidence blocks the live preflight',async()=>{
  for (const [fields,code] of [[{folder_id:'301'},'PROJECT_MISMATCH'],[{},'PROJECT_UNCONFIRMED'],
    [{folder:{id:'300'},folder_id:'301'},'PROJECT_UNCONFIRMED']]) {
    fetch.mock.mockImplementation(()=>page(A,{editing_file:{key:keyA,team_id:A,...fields}}));
    const report=await inspectCompatibility({...snapshot(),expectedProjectId:'300'});
    assert.equal(report.code,code);assert.equal(report.textReady,false);assert.equal(report.referencesReady,false);
  }
  assert(fetch.mock.calls.every(c=>c.arguments[1].method==='GET'));
});

test('selection expires on timeout and cannot cross accounts or logins',t=>{
  const source={...snapshot(),createdAt:'login-one'};
  const now=Date.now();
  const clock=t.mock.method(Date,'now',()=>now);
  for(const replacement of [{createdAt:'login-two'},{api:{userId:'999'}}]) {
    const id=startSelection(source,[{id:A}]);
    assert.throws(()=>confirmTeam({...source,...replacement},id,A),{code:'SELECTION_EXPIRED'});
  }
  const id=startSelection(source,[{id:A}]);
  clock.mock.mockImplementation(()=>now+30*60_000);
  assert.throws(()=>confirmTeam(source,id,A),{code:'SELECTION_EXPIRED'});
});

test('an unbound team can show the project of a user-supplied file without changing the binding',vault,async()=>{
  await login();
  const {selection_id}=await run('list_teams',{for_generation:true});
  const args={team:B,selection_id};
  assert.deepEqual((await run('list_projects',args)).projects,[]);
  const file_key='https://www.figma.com/design/'+keyB+'/test';
  fetch.mock.mockImplementation(()=>page(B));
  const report=await run('list_projects',{...args,file_key});
  assert.equal(report.source,'verified_design_page');
  assert.equal(report.projects[0].id,'300');assert.equal(report.projects[0].fileKey,keyB);
  assert.equal((await run('get_current_team')).current.id,A);
  assert.equal((await run('list_teams')).teams.find(t=>t.id===B).bound,false);
  assert(fetch.mock.calls.every(c=>c.arguments[1].method==='GET'));
  fetch.mock.mockImplementation((_url,opts)=>opts.method==='GET'?page(B):Response.json({base64_image:png}));
  const result=await run('generate_image',{...args,project_id:'300',project_confirmed:true,file_key,
    prompt:'one-time file',project_dir:dir});
  assert.equal(result.teamId,B);assert.equal(result.projectId,'300');
  assert.equal((await run('get_current_team')).current.id,A);
});

test('a different project uses its own design for one request and rechecks its live folder before upload',vault,async()=>{
  await login();
  process.env.FIGMA_WEB_IMAGE_REST_TOKEN='directory-only';
  const key='TemporaryDesignKey';
  const posts=[];
  let liveFolder='300';
  fetch.mock.mockImplementation((url,opts)=>{
    if (url.endsWith('/v1/me')) return Response.json({id:'125'});
    if (url.endsWith('/teams/'+A+'/folders')) return Response.json({name:'Studio',folders:[
      {id:'300',name:'Project',parent_folder_id:null},{id:'301',name:'Other',parent_folder_id:null}]});
    if (opts.method==='GET') {
      assert(url.includes('/design/'+key+'/'));
      return page(A,{file_key:key,editing_file:{key,team_id:A,folder:{id:liveFolder}}});
    }
    posts.push([url,opts.headers['x-figma-file-key']]);
    return Response.json({base64_image:png});
  });
  const args={prompt:'one-time project',project_dir:dir};
  const missing=await run('generate_image',{...args,...await choose(A,'301')});
  assert.equal(missing.code,'PROJECT_FILE_REQUIRED');
  const file=path.join(dir,'sample.png');fs.writeFileSync(file,Buffer.from(png,'base64'));
  const moved=await run('generate_image',{...args,...await choose(A,'301'),file_key:key,reference_images:[file]});
  assert.equal(moved.code,'PROJECT_MISMATCH');assert.equal(moved.details.generationSubmitted,false);
  assert.deepEqual(posts,[]);
  liveFolder='301';
  const result=await run('generate_image',{...args,...await choose(A,'301'),file_key:key});
  assert.equal(result.projectId,'301');assert.equal(result.teamId,A);
  assert.deepEqual(posts,[[DEFAULTS.endpoint,key]]);
  const {current}=await run('get_current_team');
  assert.equal(current.projectId,'300');assert.equal(current.fileKey,keyA);
});

test('switches and default are persistent, one-shot routing uses only the selected team and does not change settings',vault,async()=>{
  await login();
  const teams=await run('list_teams');assert.equal(teams.total,2);
  assert.equal((await run('select_team',{team:'Studio',set_default:true})).ready,true);
  fetch.mock.mockImplementation(()=>page(B));
  assert.equal((await run('select_team',{team:'Beta',file_key:'https://www.figma.com/design/'+keyB+'/test'})).ready,true);
  const state=restart('get_current_team');assert.equal(state.current.id,B);assert.equal(state.defaultTeam.id,A);
  assert.equal(state.generationTeam.id,A);
  assert.equal((await run('list_projects')).projects[0].id,'300');
  assert.equal((await run('list_files',{project_id:'300'})).files[0].fileKey,keyB);
  const posts=[];
  fetch.mock.mockImplementation((url,opts)=>{
    if(opts.method==='GET')return page(url.includes(keyA)?A:B);
    assert.equal(url,DEFAULTS.endpoint);posts.push(opts.headers);return Response.json({base64_image:png});
  });
  assert.equal((await run('generation_history')).count,0);
  const first={...await choose(A),prompt:'one',project_dir:dir};
  assert.equal((await run('generate_image',{...first,project_confirmed:false})).code,'PROJECT_CONFIRMATION_REQUIRED');
  assert.equal((await run('generate_image',{...first,team:B})).code,'TEAM_MISMATCH');
  const one=await run('generate_image',first);
  assert.equal(one.projectId,'300');
  assert.equal((await run('generate_image',{...first,allow_repeat:true})).code,'SELECTION_EXPIRED');
  assert.equal(one.teamId,A);assert.equal((await run('get_current_team')).current.id,B);
  const next=await run('generate_image',{team:'Beta',prompt:'two',project_dir:dir});assert.equal(next.teamId,B);
  const automatic=await run('generate_image',{prompt:'three',project_dir:dir});assert.equal(automatic.teamId,A);
  assert.equal((await run('get_current_team')).current.id,B);
  assert.deepEqual(posts.map(h=>[h['x-figma-team-id'],h['x-figma-file-key']]),[[A,keyA],[B,keyB],[A,keyA]]);
  assert.equal((await run('select_team',{use_default:true})).team.id,A);
  const data=fs.readFileSync(path.join(dir,'team-directory.json'),'utf8');assert(!data.includes(keyB)&&!data.includes(planA));
  const logs=fs.readFileSync((await callTool('figma_export_logs')).structuredContent.output_path,'utf8');
  assert(!logs.includes(A)&&!logs.includes(B)&&!logs.includes(keyA)&&!logs.includes('Studio'));
});

test('multiple bindings without a default ask only for a team before history, upload or submission',vault,async()=>{
  await login();
  await run('select_team',{team:A,set_default:false});
  fetch.mock.mockImplementation(()=>page(B));
  await run('select_team',{team:B,file_key:keyB});
  const before=fetch.mock.callCount();
  const result=await run('generate_image',{prompt:'test',project_dir:dir});
  assert.equal(result.code,'TEAM_REQUIRED');assert.equal(result.details.generationSubmitted,false);
  assert.equal((await run('get_current_team')).generationTeam,null);
  assert.equal(fetch.mock.callCount(),before);assert.equal((await run('generation_history')).count,0);
});

test('verified zero balance stops before upload, an explicit credit error never retries on another team',vault,async()=>{
  await login();
  const meter={team_id:A,user_id:'125',plan_id:planA,remaining:0};
  const file=path.join(dir,'sample.png');fs.writeFileSync(file,Buffer.from(png,'base64'));
  fetch.mock.mockImplementation(()=>page(A,{ai_credits:meter}));
  const first=await run('generate_image',{prompt:'preview',reference_images:[file],project_dir:dir});
  assert.equal(first.code,'INSUFFICIENT_CREDITS');assert.equal(first.details.generationSubmitted,false);
  assert(fetch.mock.calls.every(c=>c.arguments[1].method==='GET'));
  fetch.mock.mockImplementation((_url,opts)=>opts.method==='GET'?page(A,{ai_credits:{...meter,team_id:B}}):
    Response.json({error:{code:'insufficient_credits'}},{status:403}));
  const second=await run('generate_image',{prompt:'test',project_dir:dir});
  assert.equal(second.code,'INSUFFICIENT_CREDITS');assert.equal(second.details.doNotRetry,true);
  assert.equal(fetch.mock.calls.filter(c=>c.arguments[1].method==='POST').length,1);
});

test('an unbound, moved, conflicted or reassigned file never silently falls back to another team',vault,async()=>{
  await login();
  const args={prompt:'no charge',project_dir:dir};
  const {selection_id}=await run('list_teams',{for_generation:true});
  assert.deepEqual((await run('list_projects',{team:B,selection_id})).projects,[]);
  assert.equal((await run('generate_image',{...args,team:B,selection_id,project_id:'300',project_confirmed:true})).code,'PROJECT_MISMATCH');
  assert.equal((await run('select_team',{team:B,file_key:keyA})).code,'TEAM_MISMATCH');
  assert.equal((await run('get_current_team')).current.id,A);
  fetch.mock.mockImplementation(()=>new Response('',{status:404}));
  const unavailable=await run('generate_image',args);
  assert.equal(unavailable.code,'TEAM_FILE_UNAVAILABLE');assert.match(unavailable.message,/重新绑定/);
  for(const [extra,code] of [[{editing_file:{key:keyA,team_id:B}},'TEAM_MISMATCH'],[{editing_file:{key:keyA}},'TEAM_UNCONFIRMED'],
    [{editing_file:{key:keyA,team_id:A,folder_id:'301'}},'PROJECT_MISMATCH'],
    [{team_id:B},'TEAM_CONTEXT_CONFLICT'],[{plan_id:planB},'TEAM_PLAN_CHANGED'],[{user_data:{id:'999'}},'REAUTH_REQUIRED']]) {
    fetch.mock.mockImplementation(()=>page(A,extra));
    const result=await run('generate_image',args);assert.equal(result.code,code);assert.equal(result.details.generationSubmitted,false);
  }
  assert(fetch.mock.calls.every(c=>c.arguments[1].method==='GET'));
});

test('supplying the same file cannot bypass plan checks but explicit rebinding can update the plan',vault,async()=>{
  await login();
  fetch.mock.mockImplementation(()=>page(A,{plan_id:planB}));
  const result=await run('generate_image',{...await choose(A),prompt:'test',project_dir:dir,file_key:keyA});
  assert.equal(result.code,'TEAM_PLAN_CHANGED');
  assert.equal((await run('select_team',{team:A,file_key:keyA})).ready,true);
  assert.equal(activeSession(loadSession(),A).expectedPlanId,planB);
  assert(fetch.mock.calls.every(c=>c.arguments[1].method==='GET'));
});

test('re-login keeps same-account bindings, isolates accounts and discards bindings on logout',vault,async()=>{
  await login();fetch.mock.mockImplementation(()=>page(B));await run('select_team',{team:B,file_key:keyB});
  const reauth=snapshot();reauth.fileKey=keyB;reauth.api.teamId=B;
  await probeSession(reauth);beginLogin();prepareLoginBindings(reauth);assert.equal(reauth.bindings.length,2);
  saveSession(reauth,pendingLogin());
  const other={...reauth,api:{...reauth.api,userId:'987'}};
  beginLogin();prepareLoginBindings(other);assert.equal(other.bindings.length,0);assert(other.pendingDefault);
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
