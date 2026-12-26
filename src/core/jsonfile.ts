/** 原子 JSON 读写：tmp + rename，0600，写前可选备份。 */

import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { basename, dirname, join } from "node:path";

export function readJsonFile(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as unknown;
  } catch {
    return undefined;
  }
}

/** 读一个 JSON 对象；不存在/坏掉都返回空对象（调用方按「没有这段配置」处理）。 */
export function readJsonObject(path: string): Record<string, unknown> {
  const parsed = readJsonFile(path);
  return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
    ? (parsed as Record<string, unknown>)
    : {};
}

/** 原子写：同目录 tmp + rename。坏掉的半份文档不会被当成有效配置。 */
export function writeJsonAtomic(path: string, value: unknown, options: { backup?: boolean } = {}): void {
  const dir = dirname(path);
  mkdirSync(dir, { recursive: true });
  if (options.backup === true && existsSync(path)) {
    // 备份里是明文 token，必须与主文件一样 0600（copyFileSync 会按 umask 建 0644）
    const backup = `${path}.bak`;
    writeFileSync(backup, readFileSync(path), { mode: 0o600 });
    chmodSync(backup, 0o600);
  }
  // 唯一 tmp 名：并发写互不覆盖/互不 rename 掉对方的字节
  const tmp = join(dir, `.${basename(path)}.${process.pid}-${randomUUID()}.tmp`);
  try {
    writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameWithRetry(tmp, path);
  } finally {
    rmSync(tmp, { force: true });
  }
}

/** Windows 上杀软/索引器会短暂占用刚写的文件，rename 伷发 EPERM/EBUSY，重试几次即可。 */
function renameWithRetry(from: string, to: string): void {
  for (let attempt = 0; ; attempt += 1) {
    try {
      renameSync(from, to);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (attempt >= 4 || (code !== "EPERM" && code !== "EBUSY" && code !== "EACCES")) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
    }
  }
}
