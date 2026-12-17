// Some GUI launchers see an older system Node before the user's nvm installation.
// Re-exec only if needed. Never source a shell profile or change the global default.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

function findNode() {
  if (process.platform === 'win32' || process.env.FIGMA_WEB_IMAGE_REEXEC) return;
  const root = path.join(process.env.NVM_DIR || path.join(os.homedir(), '.nvm'), 'versions', 'node');
  if (!path.isAbsolute(root)) return;
  try {
    const installed = fs.readdirSync(root).filter(v => /^v\d+\.\d+\.\d+$/.test(v) && parseInt(v.slice(1), 10) >= 22);
    const versions = installed.sort((a, b) => b.localeCompare(a, 'en', { numeric: true }));
    try {
      const preferred = fs.readFileSync(path.join(root, '..', '..', 'alias', 'default'), 'utf8').trim();
      const name = 'v' + preferred.replace(/^v/, '');
      const index = versions.indexOf(name);
      if (index > 0) versions.unshift(...versions.splice(index, 1));
    } catch { /* An explicit default is optional. */ }
    for (const version of versions) {
      const file = path.join(root, version, 'bin', 'node');
      try {
        const stat = fs.lstatSync(file);
        if (stat.isFile() && stat.uid === process.getuid() && !(stat.mode & 0o022) && (stat.mode & 0o100)) return file;
      } catch { /* Ignore incomplete installations. */ }
    }
  } catch { /* No nvm installation. */ }
}

if (parseInt(process.versions.node, 10) < 22 || typeof WebSocket !== 'function') {
  const binary = findNode();
  if (!binary) {
    console.error('Figma 网页生图需要 Node.js 22 或更高版本并启用内置 WebSocket。当前为 ' + process.version + '。请更新 PATH 后重启客户端。');
    process.exit(1);
  }
  const child = spawn(binary, process.argv.slice(1), {
    stdio: 'inherit', env: { ...process.env, FIGMA_WEB_IMAGE_REEXEC: '1' },
  });
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => child.kill(signal));
  child.on('error', () => { console.error('无法启动 nvm 中的 Node.js，请检查 PATH。'); process.exit(1); });
  child.on('exit', code => process.exit(code ?? 1));
  // Do not start a second reader on the MCP pipe in the launcher.
  await new Promise(() => {});
}
