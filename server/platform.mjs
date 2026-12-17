import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Preserve pre-npm profiles, OS keychain identities and concurrent access across editions.
export const DATA_NAMESPACE = 'codex-figma-web-image';

export function dataDirectory(platform = process.platform, env = process.env, home = os.homedir()) {
  const p = platform === 'win32' ? path.win32 : path.posix;
  if (env.FIGMA_WEB_IMAGE_DATA_DIR) return p.resolve(env.FIGMA_WEB_IMAGE_DATA_DIR);
  switch (platform) {
    case 'win32': return p.join(env.LOCALAPPDATA || p.join(home, 'AppData', 'Local'), DATA_NAMESPACE);
    case 'darwin': return p.join(home, 'Library', 'Application Support', DATA_NAMESPACE);
    case 'linux': return p.join(p.isAbsolute(env.XDG_DATA_HOME || '') ? env.XDG_DATA_HOME :
      p.join(home, '.local', 'share'), DATA_NAMESPACE);
    default: throw new Error('仅支持 macOS、Windows 和 Linux 桌面系统。');
  }
}

export function browserCandidates(platform = process.platform, env = process.env, home = os.homedir()) {
  if (platform === 'win32') {
    const roots = [env.ProgramFiles, env['ProgramFiles(x86)'], env.LOCALAPPDATA].filter(Boolean);
    return ['Google/Chrome Dev/Application/chrome.exe', 'Google/Chrome/Application/chrome.exe',
      'Microsoft/Edge/Application/msedge.exe', 'Chromium/Application/chrome.exe']
      .flatMap(file => roots.map(root => path.win32.join(root, file)));
  }
  if (platform === 'darwin') {
    return ['Google Chrome', 'Google Chrome Dev', 'Microsoft Edge', 'Chromium', 'Google Chrome Canary']
      .flatMap(name => ['/Applications', path.posix.join(home, 'Applications')].map(root =>
        path.posix.join(root, name + '.app', 'Contents', 'MacOS', name)));
  }
  const dirs = [...new Set(['/usr/bin', '/usr/local/bin', '/snap/bin',
    ...(env.PATH || '').split(':').filter(p => path.posix.isAbsolute(p))])];
  return ['google-chrome-stable', 'google-chrome', 'chromium', 'chromium-browser',
    'microsoft-edge-stable', 'microsoft-edge'].flatMap(name => dirs.map(dir => path.posix.join(dir, name)));
}

export function executable(file) {
  try {
    if (!path.isAbsolute(file) || !fs.statSync(file).isFile()) return false;
    fs.accessSync(file, fs.constants.X_OK);
    return true;
  } catch { return false; }
}

export function getBrowserExecutable() {
  const custom = process.env.FIGMA_WEB_IMAGE_BROWSER;
  if (custom) {
    if (executable(custom)) return custom;
    throw Object.assign(new Error('FIGMA_WEB_IMAGE_BROWSER 必须指向可执行文件的绝对路径。macOS 请指定 .app/Contents/MacOS/ 内的程序。'),
      { code: 'INVALID_BROWSER_PATH' });
  }
  const file = browserCandidates().find(executable);
  if (file) return file;
  throw Object.assign(new Error('未找到 Chrome、Chromium 或 Edge。请安装浏览器或设置 FIGMA_WEB_IMAGE_BROWSER。'),
    { code: 'BROWSER_NOT_FOUND' });
}
