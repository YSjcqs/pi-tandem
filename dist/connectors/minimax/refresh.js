/**
 * 共享轮换续期（`shared-rotation` 模式）。
 *
 * refresh_token **单次使用、每次轮换**：两个并发 grant 会被服务端判为 replay 并吊销整个
 * token family（实测，代价是用户重新登录）。所以读、grant、写必须都在客户端自己的锁里：
 *
 *   1. 用客户端同款目录锁（`<auth.lock>.lock`，陈旧 30s 回收）；
 *   2. 锁内**重读**：客户端或我们的另一个进程可能已经续期 —— 采纳更新的那一对，不覆盖；
 *   3. grant 成功后原子写回 `auth.json`，并同步 `auth-state.json` 的 generation
 *      （客户端要求两个文件的 generation 一致，否则把账号判成「未登录」）；
 *   4. 失败退避**绑定当前 refresh token**：磁盘 token 一变（用户重新登录）立即解除。
 *
 * `mirror` 模式下内核不会调用本模块（绝不自行续期）。
 */
import { readFileSync } from "node:fs";
import { isPlainObject, messageOf } from "../../core/fields.js";
import { requestJson } from "../../core/http.js";
import { writeJsonAtomic } from "../../core/jsonfile.js";
import { withFileLock } from "../../core/lock.js";
import { credentialOf, readClientRecord } from "./discover.js";
import { HOSTS, JSON_TIMEOUT_MS, LOCK_RETRY_MS, LOCK_STALE_MS, LOCK_WAIT_MS, OAUTH_AUDIENCE, OAUTH_CLIENT_ID, OAUTH_SCOPE, RENEW_BACKOFF_MS, RENEW_MARGIN_MS, TOKEN_ENDPOINT, authLockPath, authStateFile, } from "./facts.js";
let parkedUntil = 0;
let parkedToken;
function park(ms, token) {
    parkedUntil = Date.now() + ms;
    parkedToken = token;
}
function unpark() {
    parkedUntil = 0;
    parkedToken = undefined;
}
/** 退避是否仍然有效；磁盘上的 token 变了就立即解除。 */
function isParked(token) {
    if (parkedUntil === 0)
        return false;
    if (Date.now() >= parkedUntil || token !== parkedToken) {
        unpark();
        return false;
    }
    return true;
}
function expiresWithin(record, marginMs) {
    const expiresAtMs = record["expiresAtMs"];
    // 没有到期时间的记录按长期有效处理：拒绝尝试会无谓地打断老格式凭据
    if (typeof expiresAtMs !== "number")
        return false;
    return expiresAtMs - Date.now() <= marginMs;
}
function readStateGeneration() {
    try {
        const state = JSON.parse(readFileSync(authStateFile(), "utf8"));
        if (!isPlainObject(state))
            return 0;
        const generation = state["generation"];
        return typeof generation === "number" && Number.isSafeInteger(generation) && generation >= 0 ? generation : 0;
    }
    catch {
        return 0;
    }
}
/** 客户端算法：`max(state.generation, record.generation) + 1`。 */
export function nextGeneration(record) {
    const fromRecord = typeof record["generation"] === "number" && Number.isSafeInteger(record["generation"])
        ? record["generation"]
        : 0;
    return Math.max(readStateGeneration(), fromRecord) + 1;
}
/** 同步 `auth-state.json`：两个文件的 generation 必须一致，否则客户端判「未登录」。 */
function mirrorAuthState(record) {
    try {
        const state = JSON.parse(readFileSync(authStateFile(), "utf8"));
        if (!isPlainObject(state))
            return false;
        writeJsonAtomic(authStateFile(), {
            ...state,
            status: "authenticated",
            generation: record["generation"],
            expiresAtMs: record["expiresAtMs"],
        });
        return true;
    }
    catch {
        return false;
    }
}
/** 用 refresh token 换新的一对，并写回客户端文件。 */
export async function refreshClientCredential(signal) {
    const initial = readClientRecord();
    if (initial === undefined)
        return { ok: false, reason: "客户端凭据文件读不了或没有记录" };
    const initialRefresh = initial.record["refreshToken"];
    if (typeof initialRefresh !== "string" || initialRefresh === "") {
        return { ok: false, reason: "记录里没有 refreshToken，需要在 MiniMax Code 重新登录", fatal: true };
    }
    if (isParked(initialRefresh)) {
        return { ok: false, reason: "上次续期失败后的退避中，稍后自动重试", retryable: true };
    }
    try {
        return await withFileLock(`${authLockPath()}.lock`, async () => {
            const current = readClientRecord();
            if (current === undefined)
                return { ok: false, reason: "等锁期间凭据记录消失了" };
            const before = current.record;
            // 别人已经续期：采纳，不覆盖（否则会把单次使用的 refresh token 浪费掉）
            if (!expiresWithin(before, RENEW_MARGIN_MS)) {
                const adopted = credentialOf(current);
                return adopted === undefined
                    ? { ok: false, reason: "记录里没有 accessToken" }
                    : { ok: true, value: adopted };
            }
            const refreshToken = before["refreshToken"];
            if (typeof refreshToken !== "string" || refreshToken === "") {
                return { ok: false, reason: "记录里没有 refreshToken，需要在 MiniMax Code 重新登录", fatal: true };
            }
            const answer = await requestJson({
                url: TOKEN_ENDPOINT,
                hosts: HOSTS,
                method: "POST",
                headers: { accept: "application/json", "content-type": "application/x-www-form-urlencoded" },
                form: {
                    grant_type: "refresh_token",
                    refresh_token: refreshToken,
                    client_id: OAUTH_CLIENT_ID,
                    scope: OAUTH_SCOPE,
                    audience: OAUTH_AUDIENCE,
                },
                timeoutMs: JSON_TIMEOUT_MS,
                ...(signal === undefined ? {} : { signal }),
            });
            if (!answer.ok) {
                park(RENEW_BACKOFF_MS, refreshToken);
                return { ok: false, reason: `token 端点不可达：${answer.reason}`, retryable: true };
            }
            const grant = answer.body;
            const accessToken = grant["access_token"];
            if (answer.status >= 400 || typeof accessToken !== "string") {
                const fatal = grant["error"] === "invalid_grant";
                park(RENEW_BACKOFF_MS, refreshToken);
                return {
                    ok: false,
                    reason: `续期被拒（http ${answer.status}）：${typeof grant["error"] === "string" ? grant["error"] : "上游未说明"}`,
                    ...(fatal ? { fatal: true } : { retryable: true }),
                };
            }
            const expiresIn = Number(grant["expires_in"]);
            const record = {
                ...before,
                accessToken,
                refreshToken: typeof grant["refresh_token"] === "string" ? grant["refresh_token"] : refreshToken,
                tokenType: "Bearer",
                clientId: OAUTH_CLIENT_ID,
                scopes: [OAUTH_SCOPE],
                audience: OAUTH_AUDIENCE,
                expiresAtMs: Date.now() + (Number.isFinite(expiresIn) && expiresIn > 0 ? expiresIn : 3600) * 1000,
                generation: nextGeneration(before),
            };
            const records = isPlainObject(current.parsed["records"]) ? current.parsed["records"] : {};
            try {
                writeJsonAtomic(current.file, { ...current.parsed, records: { ...records, [current.key]: record } });
            }
            catch (error) {
                return { ok: false, reason: `续期成功但写不回客户端文件：${messageOf(error)}`, fatal: true };
            }
            if (!mirrorAuthState(record)) {
                return { ok: false, reason: "token 已轮换，但写不回客户端 auth-state.json；请在 MiniMax Code 重新登录", fatal: true };
            }
            unpark();
            const credential = credentialOf({ ...current, record });
            return credential === undefined
                ? { ok: false, reason: "续期后记录里没有 accessToken" }
                : { ok: true, value: credential };
        }, { staleMs: LOCK_STALE_MS, waitMs: LOCK_WAIT_MS });
    }
    catch (error) {
        park(LOCK_RETRY_MS, initialRefresh);
        return { ok: false, reason: `拿不到客户端凭据锁：${messageOf(error)}`, retryable: true };
    }
}
