import { createHash } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { DATA_NAMESPACE } from './platform.mjs';
import { getDataDir } from './config.mjs';

// All backends release the lock on process exit, including a crash.
async function acquire(dir) {
  if (process.platform === 'darwin') {
    // Darwin <sys/fcntl.h>. Node exposes O_NONBLOCK but not O_EXLOCK.
    // Keep the inode in place. Unlinking it would let another process lock a new file.
    const O_EXLOCK = 0x20;
    const { O_RDWR, O_CREAT, O_NONBLOCK, O_NOFOLLOW } = fs.constants;
    const fd = fs.openSync(path.join(dir, 'operation.lock'),
      O_RDWR | O_CREAT | O_NONBLOCK | O_NOFOLLOW | O_EXLOCK, 0o600);
    return () => fs.closeSync(fd);
  }
  // Preserve the existing Windows pipe name for compatibility with older processes.
  const key = createHash('sha256').update(process.platform === 'win32' ? dir.toLowerCase() : dir)
    .digest('hex').slice(0, 32);
  const name = DATA_NAMESPACE + '-' + key;
  const pipe = process.platform === 'win32' ? '\\\\.\\pipe\\' + name : '\0' + name;
  const server = net.createServer(socket => socket.destroy());
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen({ path: pipe, exclusive: true }, resolve);
  });
  return () => new Promise(resolve => server.close(resolve));
}

export async function withOperationLock(operation, work) {
  const dataDir = getDataDir();
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  let release;
  try {
    release = await acquire(fs.realpathSync.native(dataDir));
  } catch (error) {
    if (!['EADDRINUSE', 'EAGAIN', 'EWOULDBLOCK'].includes(error.code)) throw error;
    throw Object.assign(new Error('登录、退出或生成操作正在执行，本次未提交请求。'), {
      code: operation === 'generate' ? 'GENERATION_IN_PROGRESS' : 'SESSION_BUSY',
    });
  }
  try { return await work(); } finally { await release(); }
}
