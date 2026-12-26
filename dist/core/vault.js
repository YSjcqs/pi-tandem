/**
 * 自有凭据库：单一真源。
 *
 * 不写 Pi 的 auth.json（那里是「每 provider 一条」，装不下多账号），
 * 也不写其他客户端的凭据文件 —— 外部文件永远只读。
 */
import { readJsonObject, writeJsonAtomic } from "./jsonfile.js";
import { vaultPath } from "./paths.js";
function readVault() {
    const raw = readJsonObject(vaultPath());
    const platforms = raw["platforms"];
    return {
        version: 1,
        platforms: typeof platforms === "object" && platforms !== null && !Array.isArray(platforms)
            ? platforms
            : {},
    };
}
function writeVault(data) {
    writeJsonAtomic(vaultPath(), data, { backup: true });
}
function platformOf(data, connectorId) {
    const existing = data.platforms[connectorId];
    if (existing !== undefined)
        return existing;
    const created = { accounts: {} };
    data.platforms[connectorId] = created;
    return created;
}
export function listAccounts(connectorId) {
    const platform = readVault().platforms[connectorId];
    return platform === undefined ? [] : Object.values(platform.accounts);
}
export function findAccount(connectorId, accountId) {
    return readVault().platforms[connectorId]?.accounts[accountId];
}
export function activeAccountId(connectorId) {
    return readVault().platforms[connectorId]?.active;
}
export function activeAccount(connectorId) {
    const platform = readVault().platforms[connectorId];
    if (platform === undefined)
        return undefined;
    const id = platform.active;
    if (id !== undefined) {
        const active = platform.accounts[id];
        if (active !== undefined)
            return active;
    }
    // 没有活跃指针时取第一个（按 id 稳定排序），避免「有账号但没一个生效」
    const first = Object.keys(platform.accounts).sort()[0];
    return first === undefined ? undefined : platform.accounts[first];
}
export function saveAccount(connectorId, credential, options = {}) {
    const data = readVault();
    const platform = platformOf(data, connectorId);
    platform.accounts[credential.accountId] = credential;
    if (options.activate !== false)
        platform.active = credential.accountId;
    writeVault(data);
}
export function setActive(connectorId, accountId) {
    const data = readVault();
    const platform = data.platforms[connectorId];
    if (platform === undefined || platform.accounts[accountId] === undefined)
        return false;
    platform.active = accountId;
    writeVault(data);
    return true;
}
export function removeAccount(connectorId, accountId) {
    const data = readVault();
    const platform = data.platforms[connectorId];
    if (platform === undefined || platform.accounts[accountId] === undefined)
        return false;
    delete platform.accounts[accountId];
    if (platform.active === accountId) {
        delete platform.active;
    }
    writeVault(data);
    return true;
}
