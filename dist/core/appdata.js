/** 各 OS 的应用数据目录（只读探测其他客户端的登录态用）。 */
import { homedir } from "node:os";
import { join } from "node:path";
function nonEmpty(value) {
    return value !== undefined && value.trim() !== "" ? value.trim() : undefined;
}
/** 一个应用在当前平台的候选数据根目录，按探测顺序。 */
export function appDataDirs(appName, platform = process.platform, home = homedir(), env = process.env) {
    if (platform === "darwin")
        return [join(home, "Library", "Application Support", appName)];
    if (platform === "win32") {
        const local = nonEmpty(env["LOCALAPPDATA"]) ?? join(home, "AppData", "Local");
        const roaming = nonEmpty(env["APPDATA"]) ?? join(home, "AppData", "Roaming");
        return [join(local, appName), join(roaming, appName)];
    }
    if (platform === "linux") {
        const config = nonEmpty(env["XDG_CONFIG_HOME"]) ?? join(home, ".config");
        const data = nonEmpty(env["XDG_DATA_HOME"]) ?? join(home, ".local", "share");
        return [...new Set([join(config, appName), join(data, appName)])];
    }
    return [];
}
