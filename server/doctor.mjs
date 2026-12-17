import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { getBrowserExecutable, getDataDir, PLUGIN_VERSION } from './config.mjs';
import { readSettings } from './diagnostics.mjs';
import { withOperationLock } from './operation-lock.mjs';
import { protection } from './session-crypto.mjs';
import { convert, prepareReferenceImages } from './reference-images.mjs';
import { validatePngBytes } from './png.mjs';

const sample = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');

function checkStorage() {
  const file = path.join(getDataDir(), '.write-test-' + randomUUID());
  fs.writeFileSync(file, '', { flag: 'wx', mode: 0o600 });
  fs.unlinkSync(file);
  return '可写，进程锁正常';
}

function checkVault() {
  // Do not request access to a real key during an offline health check.
  if (process.platform === 'darwin') fs.accessSync('/usr/bin/security', fs.constants.X_OK);
  else if (process.platform === 'linux') {
    const result = spawnSync('secret-tool', ['--help'], { timeout: 3000, stdio: 'ignore' });
    if (result.error) throw new Error();
  } else {
    const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      'Add-Type -AssemblyName System.Security; [void][System.Security.Cryptography.ProtectedData]'],
      { windowsHide: true, timeout: 8000, stdio: 'ignore' });
    if (result.status !== 0) throw new Error();
  }
  return protection + '，仅检查组件，未验证密钥访问权限';
}

export async function checkEnvironment({ reference_images: paths } = {}) {
  const checks = [];
  async function check(name, fn, hint) {
    try { checks.push({ name, ok: true, message: await fn() }); }
    catch (error) {
      const known = ['BROWSER_NOT_FOUND', 'INVALID_BROWSER_PATH', 'SESSION_BUSY', 'INVALID_REFERENCE',
        'REFERENCE_LIMIT', 'REFERENCE_DECODE_FAILED'].includes(error.code);
      checks.push({ name, ok: false, message: known ? error.message : hint,
        ...(known && { code: error.code, referenceIndex: error.details?.referenceIndex }) });
    }
  }
  const linux = process.platform === 'linux';
  await check('Node.js', () => process.version + (process.env.FIGMA_WEB_IMAGE_REEXEC ? '（自动切换到 nvm）' : ''));
  await check('登录浏览器', () => path.basename(getBrowserExecutable()), '请安装 Chrome、Chromium 或 Edge。');
  if (linux) await check('图形桌面', () => {
    if (!process.env.DISPLAY && !process.env.WAYLAND_DISPLAY) throw new Error();
    return '已检测到桌面环境变量';
  }, '请从 Linux 图形桌面启动客户端，首次登录需要浏览器窗口。');
  await check('本地存储', () => withOperationLock('doctor', checkStorage), '请检查数据目录权限和可用空间。');
  await check('系统加密', checkVault, linux ? '请安装 libsecret-tools，解锁桌面密钥库。' :
    process.platform === 'darwin' ? '请检查系统钥匙串组件。' : '请检查 Windows PowerShell 和 DPAPI。');
  await check('图像处理', () => {
    const {data, thumbnail} = convert(sample, false);
    for (const bytes of [data, thumbnail]) validatePngBytes(bytes);
    return 'PNG 转码和缩略图测试通过';
  }, linux ? '请安装 Python 3 和 Pillow 9.1+（例如 python3-pil）。' :
    process.platform === 'darwin' ? '请检查系统 osascript 和 ImageIO。' : '请检查 Windows PowerShell 和系统图像组件。');
  await check('默认模型', () => readSettings().defaultModel, '请检查插件设置文件的格式和权限。');
  let references;
  if (paths !== undefined) await check('参考图', async () => {
    references = (await prepareReferenceImages(paths)).map(({data, mime}, i) => ({ index: i + 1, mime, bytes: data.length }));
    return references.length + ' 张参考图通过本地检查，未上传';
  }, '请检查本地参考图。');
  return {
    ok: checks.every(check => check.ok), platform: process.platform, version: PLUGIN_VERSION, checks, references,
    message: '仅检查本机环境，未读取登录凭据、联网、上传或生图。模型权限与积分需另行确认。',
  };
}
