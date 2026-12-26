/**
 * 跨进程文件锁：mkdir 抢占用法（与其他客户端的锁约定兼容）。
 *
 * 只在「与客户端共享 token 轮换」或「多 Pi 进程同时续期」时需要；
 * 进程内另有 promise 去重，两者叠加避免重复 grant。
 */
import { mkdirSync, rmSync, statSync } from "node:fs";
import { dirname } from "node:path";
function codeOf(error) {
    return typeof error === "object" && error !== null && "code" in error ? String(error.code) : "";
}
function ageOf(path) {
    try {
        return Date.now() - statSync(path).mtimeMs;
    }
    catch {
        return 0;
    }
}
function delay(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}
export async function withFileLock(path, fn, options = {}) {
    const acquired = await acquireLock(path, options);
    try {
        return await fn();
    }
    finally {
        releaseLock(acquired);
    }
}
/** 同步版：供 state.ts 的读改写使用（调用方是同步路径，不能 await）。 */
export function withFileLockSync(path, fn, options = {}) {
    const acquired = acquireLockSync(path, options);
    try {
        return fn();
    }
    finally {
        releaseLock(acquired);
    }
}
function releaseLock(path) {
    rmSync(path, { recursive: true, force: true });
}
async function acquireLock(path, options) {
    const staleMs = options.staleMs ?? 30_000;
    const deadline = Date.now() + (options.waitMs ?? 20_000);
    mkdirSync(dirname(path), { recursive: true });
    for (;;) {
        try {
            mkdirSync(path, { recursive: false });
            return path;
        }
        catch (error) {
            if (codeOf(error) !== "EEXIST")
                throw error;
            if (ageOf(path) > staleMs) {
                rmSync(path, { recursive: true, force: true });
                continue;
            }
            if (Date.now() >= deadline)
                throw new Error(`等待文件锁超时：${path}`);
            await delay(60);
        }
    }
}
function acquireLockSync(path, options) {
    const staleMs = options.staleMs ?? 30_000;
    const deadline = Date.now() + (options.waitMs ?? 20_000);
    mkdirSync(dirname(path), { recursive: true });
    for (;;) {
        try {
            mkdirSync(path, { recursive: false });
            return path;
        }
        catch (error) {
            if (codeOf(error) !== "EEXIST")
                throw error;
            if (ageOf(path) > staleMs) {
                rmSync(path, { recursive: true, force: true });
                continue;
            }
            if (Date.now() >= deadline)
                throw new Error(`等待文件锁超时：${path}`);
            // 同步自旋：状态写极短，持锁者通常在毫秒级释放
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
        }
    }
}
