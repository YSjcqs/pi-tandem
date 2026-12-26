/**
 * 向 WorkBuddy 桌面端主程序要 at-rest 密钥。
 *
 * 以 `ELECTRON_RUN_AS_NODE=1` 跑一次 App 可执行文件，让它把 key payload 打到 stdout：
 *   `process._linkedBinding('electron_browser_workbuddy_storage').loggerGet()`
 * payload 是 `{ atRestSecretKey: "<base64>" }`（可能被再包一层字符串）。
 *
 * 只作为**显式命令**（`/tandem key`）或导入时的可选兜底，不在扩展启动时自动 spawn。
 * 拿不到就报「已加密、缺密钥」，绝不把外壳当明文。
 */
import { execFile } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { messageOf } from "../../core/fields.js";
import { AT_REST_ENV, atRestKey } from "./at-rest.js";
export const APP_EXECUTABLE_ENV = "WORKBUDDY_APP_EXECUTABLE";
const FETCH_TIMEOUT_MS = 10_000;
const LEGACY_NAMES = ["WorkBuddy.exe", "WorkBuddyAI.exe"];
const VERSIONED_NAMES = ["WorkBuddy-app.exe", "WorkBuddyAI-app.exe"];
const WINDOWS_SUBDIRS = [
    ["Programs", "WorkBuddy"],
    ["WorkBuddy"],
    ["Programs", "WorkBuddyAI"],
    ["WorkBuddyAI"],
];
const LINUX_CANDIDATES = ["/opt/WorkBuddy/workbuddy", "/opt/WorkBuddyAI/workbuddy", "/opt/workbuddy/workbuddy"];
const MACOS_BUNDLES = ["WorkBuddy.app", "WorkBuddy AI.app"];
function nonEmpty(value) {
    return value !== undefined && value.trim() !== "" ? value.trim() : undefined;
}
function dirs(directory) {
    try {
        return readdirSync(directory, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name);
    }
    catch {
        return [];
    }
}
/** Electron 特征文件：排除 Windows 上那个 .NET 启动器（对它跑 `ELECTRON_RUN_AS_NODE` 只会拿到 activation 日志）。 */
function isElectron(directory) {
    return existsSync(join(directory, "resources", "app.asar")) || existsSync(join(directory, "icudtl.dat"));
}
/** `activation.record` 里的当前版本号，用来把当前版本排到候选最前。 */
function currentVersion(root) {
    try {
        return /\b(\d+\.\d+\.\d+(?:\.\d+)?)\b/u.exec(readFileSync(join(root, "activation.record"), "utf8"))?.[1];
    }
    catch {
        return undefined;
    }
}
function versionedExecutables(root) {
    const versionsDir = join(root, "versions");
    const versions = dirs(versionsDir);
    if (versions.length === 0)
        return [];
    const current = currentVersion(root);
    const ordered = [...versions].sort((a, b) => {
        if (a === current)
            return -1;
        if (b === current)
            return 1;
        return b.localeCompare(a, undefined, { numeric: true, sensitivity: "base" });
    });
    const out = [];
    for (const version of ordered) {
        for (const name of VERSIONED_NAMES) {
            const executable = join(versionsDir, version, name);
            if (existsSync(executable))
                out.push(executable);
        }
    }
    return out;
}
function macosExecutable(bundle) {
    try {
        const plist = readFileSync(join(bundle, "Contents", "Info.plist"), "utf8");
        const name = /<key>CFBundleExecutable<\/key>\s*<string>([^<]+)<\/string>/u.exec(plist)?.[1]?.trim();
        if (name === undefined || name === "")
            return undefined;
        const executable = join(bundle, "Contents", "MacOS", name);
        return existsSync(executable) ? executable : undefined;
    }
    catch {
        return undefined;
    }
}
/** 候选路径，按探测顺序。显式环境变量 > 版本化主程序 > legacy 主程序 > 平台常规位置。 */
export function appExecutableCandidates(platform = process.platform, home = homedir(), env = process.env) {
    const explicit = nonEmpty(env[APP_EXECUTABLE_ENV]);
    const versioned = [];
    const legacy = [];
    const others = [];
    if (platform === "win32") {
        const bases = ["LOCALAPPDATA", "ProgramFiles", "ProgramFiles(x86)", "ProgramW6432"]
            .map((name) => nonEmpty(env[name]))
            .filter((base) => base !== undefined);
        const roots = new Set();
        for (const base of bases) {
            for (const subdir of WINDOWS_SUBDIRS) {
                const root = join(base, ...subdir);
                if (roots.has(root))
                    continue;
                roots.add(root);
                versioned.push(...versionedExecutables(root));
                for (const name of LEGACY_NAMES) {
                    const executable = join(root, name);
                    if (existsSync(executable) && isElectron(root))
                        legacy.push(executable);
                }
            }
        }
    }
    else if (platform === "darwin") {
        for (const name of MACOS_BUNDLES) {
            for (const base of ["/Applications", join(home, "Applications")]) {
                const found = macosExecutable(join(base, name));
                if (found !== undefined)
                    others.push(found);
            }
        }
    }
    else if (platform === "linux") {
        others.push(...LINUX_CANDIDATES, join(home, ".local", "bin", "workbuddy"));
    }
    return [...new Set([explicit, ...versioned, ...legacy, ...others].filter((value) => value !== undefined && value !== ""))];
}
function fetchPayload(executable) {
    return new Promise((resolve, reject) => {
        const source = "try{process.stdout.write(process._linkedBinding('electron_browser_workbuddy_storage').loggerGet())}"
            + "catch(e){process.exitCode=3;process.stderr.write(String(e&&e.message||e))}";
        execFile(executable, ["-e", source], {
            env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
            timeout: FETCH_TIMEOUT_MS,
            windowsHide: true,
            maxBuffer: 1024 * 1024,
        }, (error, stdout, stderr) => {
            if (error !== null) {
                const why = stderr.trim() !== "" ? stderr.trim().slice(0, 160) : error.message;
                reject(new Error(`执行 ${executable} 失败：${why}`));
                return;
            }
            const payload = stdout.trim();
            if (payload === "")
                reject(new Error(`桌面端返回了空的密钥 payload：${executable}`));
            else
                resolve(payload);
        });
    });
}
function secretFromPayload(text) {
    let parsed;
    try {
        parsed = JSON.parse(text);
    }
    catch {
        throw new Error("桌面端的输出不是 JSON（可能探到的是 .NET 启动器，不是 Electron 主程序）");
    }
    if (typeof parsed === "string")
        parsed = JSON.parse(parsed);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))
        throw new Error("密钥 payload 不是对象");
    const secret = parsed["atRestSecretKey"];
    if (typeof secret !== "string" || secret === "")
        throw new Error("密钥 payload 里没有 atRestSecretKey");
    return secret;
}
/** 已有密钥就直接返回，不 spawn；否则探测一次桌面端并把 secret 写到 tandem 数据目录。 */
export async function probeAtRestKey() {
    const existing = atRestKey();
    if (existing !== undefined) {
        // 已有密钥：读回原始 secret 供展示来源（不展示内容）
        const fromEnv = nonEmpty(process.env[AT_REST_ENV]);
        return { ok: true, origin: fromEnv !== undefined ? "env" : "file" };
    }
    const candidates = appExecutableCandidates();
    if (candidates.length === 0) {
        return { ok: false, origin: "none", candidates, reason: "没有找到 WorkBuddy 桌面端可执行文件" };
    }
    let lastReason = "";
    for (const executable of candidates) {
        try {
            const secret = secretFromPayload(await fetchPayload(executable));
            return { ok: true, origin: "app", secret, candidates, selected: executable };
        }
        catch (error) {
            lastReason = messageOf(error);
        }
    }
    return { ok: false, origin: "none", candidates, reason: lastReason === "" ? "没有候选能给出密钥" : lastReason };
}
