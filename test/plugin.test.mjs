import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { DATA_NAMESPACE, browserCandidates, dataDirectory, getBrowserExecutable } from '../server/platform.mjs';
import { DEFAULTS, MODELS, PLUGIN_NAME, PLUGIN_VERSION, getPaths, validateFileKey } from '../server/config.mjs';
import { callTool } from '../server/tools.mjs';
import { withOperationLock } from '../server/operation-lock.mjs';
import { beginLogin, clearSessionFiles, loadSession, pendingLogin, saveSession } from '../server/session-store.mjs';
import { removeKey } from '../server/session-crypto.mjs';
import { generateImage, validateGeneration } from '../server/figma-api.mjs';
import { discardOutput, prepareOutput, saveImage } from '../server/output.mjs';
import { prepareReferenceImages } from '../server/reference-images.mjs';
import { validatePngBytes } from '../server/png.mjs';
import { closeManagedBrowser } from '../server/browser.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
const key = 'TestDesign12345';
const link = 'https://www.figma.com/design/' + key + '/test?node-id=12-34#test';
const payload = response => JSON.parse(response.content[0].text);
const sample = { fileKey: key, cookies: [{ name: 'test', value: 'unit-test-only' }] };
let dir;

beforeEach(t => {
  for (const key of Object.keys(process.env)) if (key.startsWith('FIGMA_WEB_IMAGE_')) delete process.env[key];
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'figma-plugin-'));
  process.env.FIGMA_WEB_IMAGE_DATA_DIR = dir;
  t.mock.method(globalThis, 'fetch', () => { throw Error('Unexpected network call'); });
});
let cleanupVault = false;
afterEach(() => {
  if (cleanupVault) { removeKey(getPaths().sessionFile); cleanupVault = false; }
  fs.rmSync(dir, { recursive: true, force: true });
});

test('data roots preserve Windows and respect absolute XDG overrides', () => {
  assert.equal(dataDirectory('win32', { LOCALAPPDATA: 'D:\\Local' }, 'C:\\Users\\user'), 'D:\\Local\\' + DATA_NAMESPACE);
  assert.equal(dataDirectory('darwin', {}, '/Users/u'), '/Users/u/Library/Application Support/' + DATA_NAMESPACE);
  assert.equal(dataDirectory('linux', { XDG_DATA_HOME: 'relative' }, '/home/u'), '/home/u/.local/share/' + DATA_NAMESPACE);
  assert.equal(dataDirectory('linux', { XDG_DATA_HOME: '/mnt/data' }, '/home/u'), '/mnt/data/' + DATA_NAMESPACE);
  assert.equal(getPaths().sessionFile, path.join(dir, process.platform === 'win32' ? 'session.dpapi' : 'session.enc'));
});

test('browser search covers each OS and rejects invalid explicit overrides', () => {
  assert(browserCandidates('win32', { ProgramFiles: 'D:\\Programs' }).includes('D:\\Programs\\Google\\Chrome\\Application\\chrome.exe'));
  assert(browserCandidates('darwin', {}, '/Users/u').includes('/Users/u/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge'));
  assert(browserCandidates('linux', { PATH: '.:/tools' }).includes('/tools/chromium'));
  process.env.FIGMA_WEB_IMAGE_BROWSER = dir;
  assert.throws(getBrowserExecutable, { code: 'INVALID_BROWSER_PATH' });
  process.env.FIGMA_WEB_IMAGE_BROWSER = process.execPath;
  assert.equal(getBrowserExecutable(), process.execPath);
});

test('accepts a canonical design link, rejects lookalike or credential-bearing URLs', () => {
  assert.equal(validateFileKey(key), key);
  assert.equal(validateFileKey(link), key);
  for (const url of [link.replace('www.', 'user@www.'), link.replace('.com', '.com.example.org'),
    link.replace('https:', 'http:'), link.replace('design', 'proto'), 'x']) {
    assert.throws(() => validateFileKey(url), { code: 'INVALID_FILE_KEY' });
  }
});

test('another process cannot acquire a generation lock, release also works on failure', async () => {
  const script = "import {withOperationLock} from './server/operation-lock.mjs';" +
    "try { await withOperationLock('generate', () => console.log('free')); } catch(e) { console.log(e.code); }";
  const tryLock = () => spawnSync(process.execPath, ['--input-type=module', '-e', script],
    { cwd: root, timeout: 5000, encoding: 'utf8' }).stdout.trim();
  await withOperationLock('login', async () => {
    assert.equal(tryLock(), 'GENERATION_IN_PROGRESS');
    await assert.rejects(withOperationLock('forget', () => {}), { code: 'SESSION_BUSY' });
  });
  await assert.rejects(withOperationLock('generate', () => { throw Error('stop'); }), /stop/);
  assert.equal(tryLock(), 'free');
});

test('interrupted process releases the lock without deleting another process’s lock', async () => {
  const script = "import {withOperationLock} from './server/operation-lock.mjs';" +
    "await withOperationLock('login', () => process.exit(13));";
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', script], { cwd: root, timeout: 5000 });
  assert.equal(result.status, 13);
  assert.equal(await withOperationLock('login', () => 'free'), 'free');
});

test('a foreign browser profile is never removed', async () => {
  const paths = getPaths();
  fs.mkdirSync(paths.browserProfileDir);
  fs.writeFileSync(paths.runtimeFile, JSON.stringify({pid: process.pid, profileId: 'not-owned'}));
  assert.equal((await closeManagedBrowser()).closed, false);
  assert(fs.existsSync(paths.browserProfileDir));
});

test('first login reports pending even before there is a session, logout cancels it', async () => {
  const fake = { launchLoginBrowser: async fileKey => {
    assert.equal(fileKey, key);
    return { targetReady: false, status: 'LOGIN_TARGET_PENDING' };
  }};
  const start = payload(await callTool('figma_login', {file_key: link}, fake));
  assert.equal(start.status, 'LOGIN_TARGET_PENDING');
  const id = pendingLogin();
  const pending = payload(await callTool('figma_auth_status'));
  assert.equal(pending.has_saved_session, false);
  assert.equal(pending.code, 'LOGIN_PENDING');
  clearSessionFiles();
  assert.throws(() => saveSession(sample, id), { code: 'LOGIN_CANCELLED' });
  assert.equal(payload(await callTool('figma_auth_status')).ok, true);
  assert.equal(fetch.mock.callCount(), 0);
});

test('real OS vault protects synthetic data and rejects tampering', {skip: process.env.TEST_SYSTEM_VAULT !== '1'}, () => {
  const {sessionFile} = getPaths();
  try {
    beginLogin();
    saveSession(sample, pendingLogin());
    assert.deepEqual(loadSession(), sample);
    const data = fs.readFileSync(sessionFile);
    assert(!data.includes(sample.cookies[0].value));
    if (process.platform !== 'win32') assert.equal(fs.statSync(sessionFile).mode & 0o777, 0o600);
    data[Math.floor(data.length / 2)] ^= 1;
    fs.writeFileSync(sessionFile, data);
    assert.throws(loadSession, { code: 'SESSION_DECRYPT_FAILED' });
    clearSessionFiles();
    assert(!fs.existsSync(sessionFile));
    assert.throws(loadSession, { code: 'FIGMA_LOGIN_REQUIRED' });
  } finally { removeKey(sessionFile); }
});

test('existing output and a race after preflight never overwrite a user file', () => {
  const file = path.join(dir, '已有文件.png');
  const reservation = prepareOutput(file);
  try {
    fs.writeFileSync(file, 'original');
    assert.throws(() => prepareOutput(file), {code: 'OUTPUT_EXISTS'});
    const saved = saveImage(reservation, Buffer.from(png, 'base64'));
    assert.equal(saved.code, 'SAVED_TO_FALLBACK');
    assert.equal(fs.readFileSync(saved.output_path, 'base64'), png);
    assert.equal(fs.readFileSync(file, 'utf8'), 'original');
  } finally { discardOutput(reservation); }
  assert(!fs.readdirSync(dir).some(f => f.endsWith('.tmp')));
});

test('dimensions suggest a valid alternative without silently changing the size', () => {
  assert.throws(() => validateGeneration({prompt: 'local', width: 1025}),
    e => e.code === 'INVALID_SIZE' && e.details.suggested === 1024 && !e.details.generationSubmitted);
  assert.equal(validateGeneration({prompt: 'ok'}).model, DEFAULTS.model);
});

test('offline preflight decodes a real sample without sending data or exposing filenames', async () => {
  process.env.FIGMA_WEB_IMAGE_BROWSER = process.execPath;
  const file = path.join(dir, 'private-image.png');
  fs.writeFileSync(file, Buffer.from(png, 'base64'));
  const result = payload(await callTool('figma_check_environment', {reference_images: [file]}));
  assert.equal(result.references?.[0].mime, 'image/png');
  assert(!JSON.stringify(result).includes('private-image'));
  const [prepared] = await prepareReferenceImages([file]);
  assert.equal(validatePngBytes(prepared.thumbnail).width, 1);
  assert.equal(fetch.mock.callCount(), 0);
  assert(!fs.existsSync(getPaths().stateFile));
});

test('a broken reference stops before upload and reports its index', async () => {
  const file = path.join(dir, 'broken.png');
  fs.writeFileSync(file, 'not a png');
  await assert.rejects(generateImage(sample, {prompt:'test', reference_images:[file]}),
    e => e.code === 'REFERENCE_DECODE_FAILED' && e.details.referenceIndex === 1 && !e.details.generationSubmitted);
  assert.equal(fetch.mock.callCount(), 0);
});

test('202 and rate limiting never cause a second POST', async () => {
  for (const [status, body, code] of [[202, {}, 'GENERATION_UNCONFIRMED'],
    [202, {task_id:'pending'}, 'GENERATION_PENDING'], [429, {}, 'RATE_LIMITED']]) {
    fetch.mock.mockImplementation(() => Response.json(body, {status}));
    const before = fetch.mock.callCount();
    await assert.rejects(generateImage(sample, {prompt: 'simulate'}), e => e.code === code && e.details.doNotRetry);
    assert.equal(fetch.mock.callCount(), before + 1);
  }
});

test('a completed mock response returns validated pixels and selected model', async () => {
  fetch.mock.mockImplementation(() => Response.json({image: {base64: png}}, {status:202}));
  const model = Object.keys(MODELS)[1];
  const result = await generateImage(sample, {prompt:'fake', model});
  assert.equal(result.width, 1);
  assert.equal(result.model, model);
  assert.equal(fetch.mock.callCount(), 1);
});

test('MCP handshake, installation manifests and settings expose the same plugin', () => {
  const json = file => JSON.parse(fs.readFileSync(path.join(root, file), 'utf8'));
  const legacy = json('.codex-plugin/plugin.json'), manifest = json('plugin.json');
  assert.equal(PLUGIN_NAME, "figma-web-image-mcp");
  assert.equal(DATA_NAMESPACE, "codex-figma-web-image");
  assert.equal(legacy.version, PLUGIN_VERSION);
  assert.equal(manifest.version, PLUGIN_VERSION);
  assert.deepEqual(legacy.interface, manifest.extensions['com.openai'].interface);
  const messages = ['initialize', 'tools/list', 'tools/call'].map((method, id) => JSON.stringify({jsonrpc:'2.0', id, method,
    params: {name: 'figma_get_settings', arguments: {}}}));
  const proc = spawnSync(process.execPath, ['server/index.mjs'], {cwd: root, encoding:'utf8',
    timeout: 10000, input: messages.join('\n') + '\n'});
  assert.equal(proc.status, 0, proc.stderr);
  const results = proc.stdout.trim().split('\n').map(line => JSON.parse(line)).sort((a,b) => a.id - b.id);
  assert.equal(results[0].result.serverInfo.version, PLUGIN_VERSION);
  assert(results[1].result.tools.some(t => t.name === 'figma_check_environment'));
  assert.equal(results[2].result.structuredContent.values.defaultModel, MODELS[DEFAULTS.model]);
});

test('mock login, one generation, sanitized export and logout with a temporary vault entry',
  { skip: process.env.TEST_SYSTEM_VAULT !== '1' }, async () => {
    const browser = {
      launchLoginBrowser: async () => ({status: 'LOGIN_BROWSER_OPEN', targetReady: true}),
      captureLoginSession: async () => ({fileKey: key, userAgent: 'synthetic',
        cookies: ['figma.session', '__Host-figma.authn', 'figma.mst'].map(name => ({name, value:'synthetic-only'}))}),
      closeManagedBrowser: async () => ({closed:true, profileRemoved:true}),
    };
    const prompt = 'private-prompt-for-unit-test';
    const target = path.join(dir, '我的生成图.png');
    fetch.mock.mockImplementation((_url, options) => options.method === 'GET' ?
      page() :
      Response.json({base64_image:png}));
    try {
      await callTool('figma_login', {file_key:link}, browser);
      const saved = payload(await callTool('figma_complete_login', {file_key:key}, browser));
      assert.equal(saved.status, 'SESSION_SAVED');
      assert.match(saved.prompt,/保存到本地/);
      assert.match(saved.prompt,/不会自动插入 Figma 画板，也不会修改原设计/);
      assert.equal(saved.setup.canConfirm,true);
      const confirmed=payload(await callTool('figma_select_team',{confirm_default:saved.setup.confirmationId}));
      assert.equal(confirmed.code,'DEFAULT_CONFIRMED');
      const result = await callTool('figma_generate_image',{prompt, output_path:target});
      assert.equal(payload(result).code, 'SUCCESS');
      assert.equal(result.content[1].data, png);
      assert.equal(fs.readFileSync(target, 'base64'), png);
      assert.equal(payload(await callTool('figma_generate_image',{prompt, output_path:target})).code, 'OUTPUT_EXISTS');
      assert.deepEqual(fetch.mock.calls.map(c => c.arguments[1].method), ['GET','GET','GET','POST']);
      const cleared = payload(await callTool('figma_forget_session', {}, browser));
      assert.equal(cleared.status, 'SESSION_CLEARED');
      const report = (await callTool('figma_export_logs')).structuredContent;
      assert.equal(report.count, 5);
      const text = fs.readFileSync(report.output_path, 'utf8');
      for (const secret of [dir, key, prompt, saved.setup.confirmationId, 'synthetic-only', png, '我的生成图.png']) assert(!text.includes(secret));
    } finally { removeKey(getPaths().sessionFile); }
  });

test('a missing or corrupt login context never saves a new session', async () => {
  const browser = {captureLoginSession: async () => ({fileKey: key,
    cookies: ['figma.session', '__Host-figma.authn', 'figma.mst'].map(name => ({name, value:'synthetic-only'}))})};
  beginLogin();
  fetch.mock.mockImplementation(() => Response.json({INITIAL_OPTIONS:{file_key:'OtherDesign123',
    existing_session:true, user_data:{id:'123456'}}}));
  const answer = payload(await callTool('figma_complete_login', {}, browser));
  assert.equal(answer.code, 'LOGIN_VERIFICATION_INCONCLUSIVE');
  assert.equal(answer.details.probe.issue, 'FILE_MISMATCH');
  assert.match(answer.message, /设计文件与指定文件不一致/);
  assert(!fs.existsSync(getPaths().sessionFile));
  assert.equal(fetch.mock.callCount(), 1);
});

test('settings survive updates and a corrupt file cannot silently enable logging', async () => {
  const changes = { enabled: false, defaultModel: Object.values(MODELS)[1] };
  const result = await callTool('figma_update_settings', { set: changes });
  assert.equal(result.structuredContent.values.enabled, false);
  assert.equal(validateGeneration({prompt:'demo'}).model, Object.keys(MODELS)[1]);
  await callTool('figma_auth_status');
  assert.equal((await callTool('figma_export_logs')).structuredContent.count, 0);
  fs.writeFileSync(path.join(dir, 'diagnostic-settings.json'), 'invalid');
  assert.throws(() => validateGeneration({prompt:'demo'}), {code:'SETTINGS_UNAVAILABLE'});
  assert.equal(fetch.mock.callCount(), 0);
});

import { ASPECT_RATIOS } from '../server/config.mjs';
import { withProgress } from '../server/progress.mjs';
import { inspectCompatibility } from '../server/figma-api.mjs';
import { listHistory, startHistory, clearHistory, recoverImage } from '../server/history.mjs';
import { createHash } from 'node:crypto';

const page = (extra = {}) => Response.json({INITIAL_OPTIONS:{file_key:key, existing_session:true, user_data:{id:'123456'},
  editing_file:{key,team_id:'100',folder:{id:'300'}},...extra}});
const generated = Buffer.from(png,'base64');
const imageResult = {png:generated, sha256:createHash('sha256').update(generated).digest('hex'), width:1, height:1};
const vaultOnly = {skip:process.env.TEST_SYSTEM_VAULT !== '1'};
function temporaryLogin(t) {
  cleanupVault = true;
  beginLogin();
  saveSession({...sample, version:2, api:{userId:'123456',teamId:'100'},view:{projectId:'300'}}, pendingLogin());
}

test('all presets have exact ratios, explicit pixels and one-shot presets preserve saved preferences', async () => {
  assert.equal(Object.keys(ASPECT_RATIOS).length,9);
  for (const aspect_ratio of Object.keys(ASPECT_RATIOS)) {
    const [x,y] = aspect_ratio.split(':').map(Number);
    const {width,height} = validateGeneration({prompt:'test', aspect_ratio});
    assert.equal(width*y,height*x);
    assert.equal((width%8)+(height%8),0);
  }
  await callTool('figma_update_settings',{set:{defaultAspectRatio:'9:16'}});
  assert.equal(validateGeneration({prompt:'test'}).width,864);
  assert.equal(validateGeneration({prompt:'test',aspect_ratio:'16:9'}).width,1536);
  assert.equal(validateGeneration({prompt:'test',width:640,height:320}).height,320);
  for (const config of [{aspect_ratio:'4:1'}, {width:256,aspect_ratio:'1:1'}]) {
    assert.throws(() => validateGeneration({prompt:'test', ...config}), {code:'INVALID_ASPECT_RATIO'});
  }
  assert.equal((await callTool('figma_get_settings')).structuredContent.values.defaultAspectRatio,'9:16');
});

test('bad output directories never replace a good preference and a blank string resets it', async () => {
  const outputDirectory = path.join(dir,'我的 图片');
  assert.equal((await callTool('figma_update_settings',{set:{outputDirectory}})).structuredContent.values.outputDirectory, outputDirectory);
  assert.deepEqual(fs.readdirSync(outputDirectory),[]);
  const obstacle = path.join(dir,'file');fs.writeFileSync(obstacle,'x');
  for (const bad of ['relative',obstacle,'https://example.org/dir']) {
    assert((await callTool('figma_update_settings',{set:{outputDirectory:bad}})).isError);
    assert.equal((await callTool('figma_get_settings')).structuredContent.values.outputDirectory,outputDirectory);
  }
  assert.equal((await callTool('figma_update_settings',{set:{outputDirectory:''}})).structuredContent.values.outputDirectory,'');
});

test('history recovery validates both original and cache, never overwrites, clear preserves user images', async () => {
  const journal = startHistory(validateGeneration({prompt:'private text'}),true,true);
  const file = path.join(dir,'first.png');fs.writeFileSync(file, generated);
  journal.submit();journal.finish(imageResult,{code:'SUCCESS',output_path:file});
  const id=journal.id;
  assert.equal(recoverImage({id}).structuredContent.source,'original');
  fs.writeFileSync(file,'replaced');
  const target=path.join(dir,'new.png');
  const restored=await callTool('figma_recover_image',{id,output_path:target});
  assert.equal(restored.structuredContent.source,'cache');
  assert.equal(restored.content[1].data,png);
  assert.equal(fs.readFileSync(target,'base64'),png);
  assert.throws(()=>recoverImage({id,output_path:target}),{code:'OUTPUT_EXISTS'});
  assert.throws(()=>recoverImage({id:'../../escape'}),{code:'INVALID_HISTORY_ID'});
  fs.writeFileSync(path.join(dir,'generation-history',id+'.png.cache'),'corrupted');
  assert.throws(()=>recoverImage({id}),{code:'RESULT_UNAVAILABLE'});
  assert.throws(()=>clearHistory({}),{code:'CONFIRM_REQUIRED'});
  assert.equal(payload(await callTool('figma_clear_history',{confirm:true})).records,1);
  assert.equal(fs.readFileSync(file,'utf8'),'replaced');
  assert.equal(fs.readFileSync(target,'base64'),png);
  assert.equal(listHistory().count,0);
  assert.equal(fetch.mock.callCount(),0);
});

test('history bounded cache, no plaintext prompts, cache opt-out and unavailable results', () => {
  const config = validateGeneration({prompt:'do-not-store-this'});
  assert.equal(startHistory(config,false,true),null);
  for (let i=0;i<12;i++) {
    const entry=startHistory(config,true,true);
    entry.findDuplicate(sample,[]);entry.submit();entry.finish(imageResult,{code:'IMAGE_SAVE_FAILED',output_path:null});
  }
  const records=listHistory({limit:100}).entries;
  assert.equal(records.filter(x=>x.cached).length,10);
  assert.equal(records[0].state,'unsaved');
  assert.equal(recoverImage({id:records[0].id}).structuredContent.source,'cache');
  for (const row of records) {
    const data=fs.readFileSync(path.join(dir,'generation-history',row.id+'.json'),'utf8');
    assert(!data.includes('do-not-store-this') && !data.includes(key));
  }
  const uncached=startHistory(config,true,false);uncached.submit();uncached.finish(imageResult,{code:'IMAGE_SAVE_FAILED'});
  assert.throws(()=>recoverImage({id:uncached.id}),{code:'RESULT_UNAVAILABLE'});
});

test('after process interruption a submitted job is unknown and a preflight is not submitted', () => {
  for (const submit of [true,false]) {
    const entry=startHistory(validateGeneration({prompt:'interrupted'}),true,true);
    if (submit) entry.submit();
    const file=path.join(dir,'generation-history',entry.id+'.json');
    const row=JSON.parse(fs.readFileSync(file));row.updated=0;fs.writeFileSync(file,JSON.stringify(row));
    const [info]=listHistory({id:entry.id}).entries;
    assert.equal(info.state,submit?'unknown':'not_submitted');
    assert.equal(info.doNotRetry,submit);
  }
});

test('compatibility check differentiates schema changes, auth failures, limits and missing reference context without POST',async()=>{
  for (const [response,code] of [[new Response('<html>new page</html>'),'WEB_SCHEMA_CHANGED'],
    [new Response('',{status:401}),'REAUTH_REQUIRED'],[new Response('',{status:429}),'RATE_LIMITED'],
    [page(),'REFERENCE_CONTEXT_MISSING'],[page({plan_id:'00000000-1234-1234-1234-123456789012'}),'PAGE_COMPATIBLE']]) {
    fetch.mock.mockImplementation(()=>response);
    const check=await inspectCompatibility({...sample});
    assert.equal(check.code,code);
    assert.equal(check.generationEndpoint,'untested');
    assert(!JSON.stringify(check).includes('123456'));
  }
  assert(fetch.mock.calls.every(c=>c.arguments[1].method==='GET'));
});

test('preview returns thumbnails in the specified order and refuses modified files or permutations', async () => {
  const files=['one.png','two.png'].map(name=>path.join(dir,name));
  fs.writeFileSync(files[0],generated);
  const [frame]=await prepareReferenceImages([files[0]]);fs.writeFileSync(files[1],frame.thumbnail);
  const result=await callTool('figma_preview_references',{reference_images:files,reference_order:[2,1]});
  assert.deepEqual(result.structuredContent.reference_order,[2,1]);
  assert.equal(result.content.filter(c=>c.type==='image').length,2);
  assert(!JSON.stringify(result).includes(files[0]));
  const {preview_id}=result.structuredContent;
  await prepareReferenceImages(files,[2,1],preview_id);
  for (const order of [[1,1],[1,3],[1],[]]) {
    await assert.rejects(prepareReferenceImages(files,order),{code:'INVALID_REFERENCE_ORDER'});
  }
  fs.writeFileSync(files[1],generated);
  await assert.rejects(prepareReferenceImages(files,[2,1],preview_id),{code:'PREVIEW_CHANGED'});
  assert.equal(fetch.mock.callCount(),0);
});

test('MCP progress uses the supplied token including zero and stops at the response', () => {
  const file=path.join(dir,'preview.png');fs.writeFileSync(file,generated);
  for (const token of [0,'task',undefined]) {
    const msg={jsonrpc:'2.0',id:12,method:'tools/call',params:{name:'figma_preview_references',
      arguments:{reference_images:[file]},_meta:{progressToken:token}}};
    const result=spawnSync(process.execPath,['server/index.mjs'],{cwd:root,encoding:'utf8',input:JSON.stringify(msg)+'\n',timeout:15000});
    const lines=result.stdout.trim().split('\n').map(line=>JSON.parse(line));
    assert.equal(lines.pop().id,12);
    assert.equal(lines.length,token===undefined?0:2);
    lines.forEach((l,i)=>{assert.equal(l.method,'notifications/progress');assert.equal(l.params.progressToken,token);assert.equal(l.params.progress,i+1);});
  }
});

test('actual generation stages are queryable while pending and completion is deduplicated before the next GET',vaultOnly,async t=>{
  temporaryLogin(t);
  const outputDirectory=path.join(dir,'自定义');
  await callTool('figma_update_settings',{set:{enabled:false,outputDirectory,defaultAspectRatio:'16:9'}});
  let resolveWaiting, unblock;
  const waiting=new Promise(resolve=>{resolveWaiting=resolve;});
  const paused=new Promise(resolve=>{unblock=resolve;});
  fetch.mock.mockImplementation(async (_url,options)=>{
    if(options.method==='GET')return page();
    resolveWaiting(JSON.parse(options.body));
    await paused;
    return Response.json({base64_image:png});
  });
  const messages=[];
  const input={prompt:'test-prompt-unique',project_dir:dir};
  const running=withProgress(0,m=>messages.push(m.params),()=>callTool('figma_generate_image',input));
  const request=await Promise.race([waiting,running.then(r=>{throw Error(r.content[0].text);})]);
  try {
    assert.deepEqual(request.size,{x:1536,y:864});
    const status=payload(await callTool('figma_generation_history'));
    assert.equal(status.entries[0].state,'submitted');
    assert.equal(status.entries[0].progress.stage,'waiting');
    assert.equal(payload(await callTool('figma_generate_image',input)).code,'GENERATION_IN_PROGRESS');
  } finally { unblock(); }
  const result=payload(await running);
  assert.equal(result.code,'SUCCESS');
  assert.equal(path.dirname(result.output_path),outputDirectory);
  assert.equal(messages.length,6);
  assert(messages.every((m,i)=>m.progress===i+1 && m.progressToken===0));
  assert(!JSON.stringify(messages).includes(input.prompt));
  const duplicate=payload(await callTool('figma_generate_image',input));
  assert.equal(duplicate.code,'DUPLICATE_GENERATION');
  assert.equal(duplicate.details.previous.id,result.historyId);
  assert.equal(listHistory().entries[0].id,result.historyId);
  assert.equal(recoverImage().structuredContent.id,result.historyId);
  assert.equal(duplicate.details.generationSubmitted,false);
  assert.equal(fetch.mock.callCount(),2);
  const another=payload(await callTool('figma_generate_image',{...input,allow_repeat:true,output_path:path.join(dir,'second.png')}));
  assert.equal(another.output_path,path.join(dir,'second.png'));
  assert.equal(fetch.mock.callCount(),4);
  await callTool('figma_update_settings',{set:{outputDirectory:'',historyEnabled:false}});
  const next=payload(await callTool('figma_generate_image',{prompt:'new prompt',project_dir:dir}));
  assert.equal(path.dirname(next.output_path),path.join(dir,'generated'));
  assert.equal(next.historyId,undefined);
});

test('timeout leaves a durable unknown status and the repeated intent never reaches Figma', vaultOnly,async t=>{
  temporaryLogin(t);
  fetch.mock.mockImplementation((_url,options)=>{
    if (options.method==='GET') return page();
    throw new Error('connection lost');
  });
  const args={prompt:'simulated timeout', project_dir:dir};
  const first=payload(await callTool('figma_generate_image',args));
  assert.equal(first.code,'NETWORK_ERROR_OR_TIMEOUT');
  assert.equal(first.details.doNotRetry,true);
  const record=listHistory({id:first.details.historyId}).entries[0];
  assert.equal(record.state,'unknown');
  assert.equal(payload(await callTool('figma_generate_image',args)).code,'DUPLICATE_GENERATION');
  assert.equal(fetch.mock.callCount(),2);
  assert.equal(payload(await callTool('figma_recover_image',{id:record.id})).code,'RESULT_UNAVAILABLE');
  assert.equal(fetch.mock.callCount(),2);
});

test('detected design-page incompatibility blocks submission and the manual compatibility tool is GET-only',vaultOnly,async t=>{
  temporaryLogin(t);
  fetch.mock.mockImplementation(()=>new Response('<html>unknown</html>'));
  assert.equal(payload(await callTool('figma_check_compatibility')).code,'WEB_SCHEMA_CHANGED');
  const failure=payload(await callTool('figma_generate_image',{prompt:'test',project_dir:dir}));
  assert.equal(failure.code,'WEB_SCHEMA_CHANGED');
  assert.equal(failure.details.generationSubmitted,false);
  assert.equal(listHistory().entries[0].state,'not_submitted');
  assert(fetch.mock.calls.every(c=>c.arguments[1].method==='GET'));
  assert.deepEqual(fs.readdirSync(path.join(dir,'generated')),[]);
});

test('preview order is the upload and generation order; cleanup cannot lose a result',vaultOnly,async t=>{
  temporaryLogin(t);
  const reference_images=['a.png','b.png'].map(name=>path.join(dir,name));
  fs.writeFileSync(reference_images[0],generated);
  // Build a second synthetic one-pixel fixture, changing gray while keeping alpha opaque.
  const {deflateSync}=await import('node:zlib');
  const bytes=deflateSync(Buffer.from([0,180,255]));
  const length=Buffer.alloc(4);length.writeUInt32BE(bytes.length);
  const chunk=Buffer.concat([Buffer.from('IDAT'),bytes]);
  let crc=0xffffffff;
  for(const b of chunk){crc^=b;for(let j=0;j<8;j++)crc=(crc>>>1)^(crc&1?0xedb88320:0);}
  const checksum=Buffer.alloc(4);checksum.writeUInt32BE((crc^0xffffffff)>>>0);
  fs.writeFileSync(reference_images[1],Buffer.concat([generated.subarray(0,33),length,chunk,checksum,generated.subarray(-12)]));
  const reference_order=[2,1];
  const preview=await callTool('figma_preview_references',{reference_images,reference_order});
  const {preview_id}=preview.structuredContent;
  const images=await prepareReferenceImages(reference_images,reference_order,preview_id);
  const expected=images.map(i=>createHash('sha1').update(i.data).digest('hex'));
  assert.notEqual(expected[0],expected[1]);
  const guid='00000000-1234-1234-1234-123456789012';
  const messages=[],actual=[],attached=[];
  let persistedBeforeCleanup=false;
  fetch.mock.mockImplementation((url,options)=>{
    if (options.method==='GET') return page({plan_id:guid});
    if (options.method==='DELETE') {
      persistedBeforeCleanup=listHistory().entries[0].state==='saved';
      return new Response('',{status:500});
    }
    const body=JSON.parse(options.body);
    if (url.endsWith('/threads')) return Response.json({meta:{thread_id:guid}});
    if (url.endsWith('/init_uploads')) {
      const digest=body.content_sha1s[0];
      return Response.json({meta:{upload_packages:{[digest]:{content_key:digest,error_message:'already exists'}}}});
    }
    if (url.endsWith('/attachments')) {
      attached.push(body.blobstore_content_key);
      return Response.json({meta:{attachment:{id:guid}}});
    }
    if(url===DEFAULTS.endpoint){actual.push(...body.references.map(r=>r.contentKey));return Response.json({base64_image:png});}
    throw Error('unexpected mock request');
  });
  const args={prompt:'ordered test',reference_images,reference_order,preview_id,project_dir:dir};
  const changed=payload(await callTool('figma_generate_image',{...args,reference_order:[1,2]}));
  assert.equal(changed.code,'PREVIEW_CHANGED');assert.equal(fetch.mock.callCount(),0);
  const result=payload(await withProgress('multi',m=>messages.push(m.params.message),()=>callTool('figma_generate_image',args)));
  assert.equal(result.code,'SUCCESS');
  assert.deepEqual(actual,expected);assert.deepEqual(attached,expected);
  assert.equal(result.referenceCleanupFailed,true);assert(persistedBeforeCleanup);
  assert(messages.some(s=>s.includes('上传参考图 2/2')));
});

test('explicit server compatibility errors stay distinct from web verification, never retried',async()=>{
  for(const [response,code] of [[Response.json({error:{code:'model_not_found'}},{status:400}),'MODEL_UNAVAILABLE'],
    [new Response('',{status:410}),'WEB_SCHEMA_CHANGED'],[new Response('html',{headers:{'x-amzn-waf-action':'challenge'}}),'WAF_CHALLENGE']]) {
    fetch.mock.mockImplementation(()=>response);
    await assert.rejects(generateImage(sample,{prompt:'mock'}),e=>e.code===code && e.details.doNotRetry);
  }
  assert.equal(fetch.mock.callCount(),3);
});
