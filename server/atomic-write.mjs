import fs from "node:fs";
import { randomUUID } from "node:crypto";

export function atomicWrite(targetFile, bytes) {
  const temp = targetFile + ".tmp-" + randomUUID();
  const fd = fs.openSync(temp, "wx", 0o600);
  try {
    try {
      fs.writeFileSync(fd, bytes);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(temp, targetFile);
  } catch (error) {
    fs.rmSync(temp, { force: true });
    throw error;
  }
}
