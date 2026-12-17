import fs from 'node:fs';
import path from 'node:path';
import { createHash, createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { atomicWrite } from './atomic-write.mjs';
import { DATA_NAMESPACE } from './platform.mjs';
import * as dpapi from './dpapi.mjs';

const mac = process.platform === 'darwin';
const windows = process.platform === 'win32';
export const protection = windows ? 'Windows DPAPI CurrentUser' :
  'AES-256-GCM + ' + (mac ? 'macOS Keychain' : 'Linux Secret Service');
const magic = Buffer.from('FWI1');

function vaultError() {
  const message = mac ? '无法访问 macOS 钥匙串。请解锁登录钥匙串并允许访问，再继续。' :
    '无法访问 Linux 密钥库。请安装 secret-tool 并在已解锁 Secret Service 的桌面会话中重试。';
  return Object.assign(new Error(message), { code: 'KEYSTORE_UNAVAILABLE' });
}

// The data directory selects a key, but its path never leaves this process.
// Put only a 32-byte random key in the vault. No session data or key in argv.
function vault(file, action, key) {
  const dir = fs.realpathSync.native(path.dirname(file));
  const account = createHash('sha256').update(dir).digest('hex');
  const attrs = mac ? ['-s', DATA_NAMESPACE, '-a', account] : ['application', DATA_NAMESPACE, 'profile', account];
  let args, input;
  if (action === 'store') {
    const hex = key.toString('hex');
    // security -i reads its commands on stdin. Interpolate fixed names and hex only.
    args = mac ? ['-i'] : ['store', '--label=Figma Web Image MCP', ...attrs];
    input = Buffer.from(mac ? 'add-generic-password -U ' + attrs.join(' ') + ' -w ' + hex + '\n' : hex);
  } else if (action === 'remove') {
    args = mac ? ['delete-generic-password', ...attrs] : ['clear', ...attrs];
  } else {
    args = mac ? ['find-generic-password', ...attrs, '-w'] : ['lookup', ...attrs];
  }
  const result = spawnSync(mac ? '/usr/bin/security' : 'secret-tool', args,
    { input, timeout: 20000, maxBuffer: 8192 });
  input?.fill(0);
  try {
    if (result.error) throw vaultError();
    const missing = mac ? result.status === 44 : result.status === 1 && !result.stderr?.length;
    if (action !== 'store' && missing) return null;
    if (result.status !== 0) throw vaultError();
    if (action !== 'get') return;
    const hex = result.stdout.toString('ascii').trim();
    if (!/^[a-f0-9]{64}$/.test(hex)) throw vaultError();
    return Buffer.from(hex, 'hex');
  } finally {
    result.stdout?.fill(0);
    result.stderr?.fill(0);
  }
}

function writeKey(file) {
  const key = randomBytes(32);
  let saved;
  try {
    vault(file, 'store', key);
    // Interactive security can report success even if a subcommand failed.
    saved = vault(file, 'get');
    if (!saved?.equals(key)) throw vaultError();
    return key;
  } catch (error) {
    key.fill(0);
    throw error;
  } finally { saved?.fill(0); }
}

export function protectJson(value, file) {
  if (windows) return dpapi.protectJson(value, file);
  const existing = vault(file, 'get');
  const key = existing ?? writeKey(file);
  let plaintext;
  try {
    plaintext = Buffer.from(JSON.stringify(value));
    const nonce = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', key, nonce);
    cipher.setAAD(magic);
    const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    atomicWrite(file, Buffer.concat([magic, nonce, cipher.getAuthTag(), encrypted]));
  } catch (error) {
    // Do not strand a newly created key if the disk write fails. Never
    // delete the key protecting an existing session on a failed refresh.
    if (!existing) removeKey(file);
    throw error;
  } finally { key.fill(0); plaintext?.fill(0); }
}

export function unprotectJson(file) {
  if (windows) return dpapi.unprotectJson(file);
  const data = fs.readFileSync(file);
  if (data.length <= 32 || !data.subarray(0, 4).equals(magic)) throw new Error('Invalid session');
  const key = vault(file, 'get');
  if (!key) throw new Error('Missing session key');
  let plaintext;
  try {
    const cipher = createDecipheriv('aes-256-gcm', key, data.subarray(4, 16), { authTagLength: 16 });
    cipher.setAAD(magic);
    cipher.setAuthTag(data.subarray(16, 32));
    plaintext = cipher.update(data.subarray(32));
    cipher.final(); // Authenticate before parsing.
    return JSON.parse(plaintext.toString('utf8'));
  } finally { key.fill(0); plaintext?.fill(0); }
}

export function removeKey(file) {
  if (!windows) vault(file, 'remove');
}
