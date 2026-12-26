/**
 * 跨进程文件锁：mkdir 抢占用法（与其他客户端的锁约定兼容）。
 *
 * 只在「与客户端共享 token 轮换」或「多 Pi 进程同时续期」时需要；
 * 进程内另有 promise 去重，两者叠加避免重复 grant。
 */

import { mkdirSync, rmSync, statSync } from "node:fs";
import { dirname } from "node:path";

export interface LockOptions {
  /** 锁目录超过这个年龄视为陈旧（持有者崩了），可回收。 */
  staleMs?: number;
  /** 等锁的最长时间。 */
  waitMs?: number;
}

function codeOf(error: unknown): string {
  return typeof error === "object" && error !== null && "code" in error ? String((error as { code?: unknown }).code) : "";
}

function ageOf(path: string): number {
  try {
    return Date.now() - statSync(path).mtimeMs;
  } catch {
    return 0;
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function withFileLock<T>(path: string, fn: () => Promise<T>, options: LockOptions = {}): Promise<T> {
  const acquired = await acquireLock(path, options);
  try {
    return await fn();
  } finally {
    releaseLock(acquired);
  }
}

/** 同步版：供 state.ts 的读改写使用（调用方是同步路径，不能 await）。 */
export function withFileLockSync<T>(path: string, fn: () => T, options: LockOptions = {}): T {
  const acquired = acquireLockSync(path, options);
  try {
    return fn();
  } finally {
    releaseLock(acquired);
  }
}

function releaseLock(path: string): void {
  rmSync(path, { recursive: true, force: true });
}

async function acquireLock(path: string, options: LockOptions): Promise<string> {
  const staleMs = options.staleMs ?? 30_000;
  const deadline = Date.now() + (options.waitMs ?? 20_000);
  mkdirSync(dirname(path), { recursive: true });
  for (;;) {
    try {
      mkdirSync(path, { recursive: false });
      return path;
    } catch (error) {
      if (codeOf(error) !== "EEXIST") throw error;
      if (ageOf(path) > staleMs) { rmSync(path, { recursive: true, force: true }); continue; }
      if (Date.now() >= deadline) throw new Error(`等待文件锁超时：${path}`);
      await delay(60);
    }
  }
}

function acquireLockSync(path: string, options: LockOptions): string {
  const staleMs = options.staleMs ?? 30_000;
  const deadline = Date.now() + (options.waitMs ?? 20_000);
  mkdirSync(dirname(path), { recursive: true });
  for (;;) {
    try {
      mkdirSync(path, { recursive: false });
      return path;
    } catch (error) {
      if (codeOf(error) !== "EEXIST") throw error;
      if (ageOf(path) > staleMs) { rmSync(path, { recursive: true, force: true }); continue; }
      if (Date.now() >= deadline) throw new Error(`等待文件锁超时：${path}`);
      // 同步自旋：状态写极短，持锁者通常在毫秒级释放
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
    }
  }
}
