/**
 * token 续期（Q1/Q9 已实测确认：密钥对可只读导出）。
 *
 * 现契约：`POST {host}/trae/api/v3/oauth/ExchangeToken` + DeviceProof。
 * 旧契约：`POST {host}/cloudide/api/v3/trae/oauth/ExchangeToken`，无 proof（回落）。
 *
 * DeviceProof：ECDSA P-256 / SHA-256，签名消息用 **换行** 连接
 * `['POST', path, ClientID, RefreshToken, String(timestamp), nonce]`；写成空格会被
 * 服务端判成 `20403 Token device not match`，与「密钥不对」表现一致。
 */
import { createSign, randomBytes } from "node:crypto";
import { isPlainObject, messageOf } from "../../core/fields.js";
import { requestJson } from "../../core/http.js";
import { toCredential } from "./decrypt.js";
import { CLIENT_ID, HOSTS, JSON_TIMEOUT_MS, PLATFORM_CODE, REFRESH_LEGACY_PATH, REFRESH_PATH, ACCOUNT_BASE, } from "./facts.js";
function extraString(credential, key) {
    const value = credential.extra[key];
    return typeof value === "string" ? value : "";
}
function hostOf(credential) {
    const host = extraString(credential, "host");
    return host === "" ? ACCOUNT_BASE : host;
}
/** 生成 DeviceProof。密钥对缺失时返回 undefined（调用方走旧契约）。 */
export function makeDeviceProof(privateKeyPEM, refreshToken, path) {
    if (privateKeyPEM === "")
        return undefined;
    const timestamp = Math.floor(Date.now() / 1000);
    const nonce = randomBytes(16).toString("hex");
    const message = ["POST", path, CLIENT_ID, refreshToken, String(timestamp), nonce].join("\n");
    try {
        const signature = createSign("SHA256").update(message, "utf8").sign(privateKeyPEM).toString("base64");
        return { Signature: signature, Timestamp: timestamp, Nonce: nonce };
    }
    catch {
        return undefined;
    }
}
function parseTime(value) {
    if (typeof value === "string") {
        const parsed = Date.parse(value);
        if (Number.isFinite(parsed))
            return parsed;
    }
    if (typeof value === "number" && Number.isFinite(value))
        return value > 1e12 ? value : value * 1000;
    return undefined;
}
/** 用刷新响应更新 TraeRecord 的 token 字段。 */
function applyGrant(record, doc) {
    const result = isPlainObject(doc["Result"]) ? doc["Result"] : doc;
    const token = result["Token"] ?? result["token"] ?? doc["token"];
    const refresh = result["RefreshToken"] ?? result["refreshToken"];
    const expiresAt = parseTime(result["TokenExpireAt"] ?? doc["TokenExpireAt"]);
    const refreshExpireAt = parseTime(result["RefreshExpireAt"] ?? doc["RefreshExpireAt"]);
    return {
        ...record,
        ...(typeof token === "string" && token !== "" ? { accessToken: token } : {}),
        ...(typeof refresh === "string" && refresh !== "" ? { refreshToken: refresh } : {}),
        ...(expiresAt === undefined ? {} : { expiresAtMs: expiresAt }),
        ...(refreshExpireAt === undefined ? {} : { refreshExpiredAtMs: refreshExpireAt }),
    };
}
async function post(path, host, body, signal) {
    return requestJson({
        url: `${host}${path}`,
        hosts: HOSTS,
        headers: { "Content-Type": "application/json" },
        body,
        timeoutMs: JSON_TIMEOUT_MS,
        ...(signal === undefined ? {} : { signal }),
    });
}
/** 续期一次；成功返回更新后的 Credential（写回自有 vault，绝不写客户端文件）。 */
export async function refreshTraeToken(credential, signal) {
    const refreshToken = credential.refreshToken ?? "";
    if (refreshToken === "")
        return { ok: false, reason: "凭据里没有 refreshToken，需要在 Trae CN 重新登录", fatal: true };
    const host = hostOf(credential);
    // 基础记录（用于把响应套回去）
    const record = {
        accessToken: credential.accessToken,
        refreshToken,
        ...(credential.expiresAtMs === undefined ? {} : { expiresAtMs: credential.expiresAtMs }),
        userId: extraString(credential, "userId"),
        host,
        region: extraString(credential, "region") || "CN",
        username: credential.label,
        tenantId: extraString(credential, "tenantId"),
        deviceId: extraString(credential, "deviceId"),
        ...(extraString(credential, "devicePrivateKey") === "" ? {} : { devicePrivateKey: extraString(credential, "devicePrivateKey") }),
        ...(extraString(credential, "devicePublicKey") === "" ? {} : { devicePublicKey: extraString(credential, "devicePublicKey") }),
    };
    const deviceId = record.deviceId;
    const proof = makeDeviceProof(record.devicePrivateKey ?? "", refreshToken, REFRESH_PATH);
    const attempts = [];
    if (proof !== undefined && deviceId !== "") {
        attempts.push({
            path: REFRESH_PATH,
            body: {
                ClientID: CLIENT_ID,
                ClientSecret: "",
                RefreshToken: refreshToken,
                DeviceInfo: {
                    DeviceID: deviceId,
                    PlatformCode: PLATFORM_CODE,
                    DeviceType: "PC",
                    ...(record.devicePublicKey === undefined ? {} : { DevicePublicKey: record.devicePublicKey }),
                },
                DeviceProof: proof,
            },
        });
    }
    // 旧契约：无 keypair 时直接走它，不发注定 20405 的请求；现契约失败后再试
    attempts.push({
        path: REFRESH_LEGACY_PATH,
        body: { ClientID: CLIENT_ID, ClientSecret: "-", RefreshToken: refreshToken, UserID: record.userId },
    });
    const errors = [];
    for (const attempt of attempts) {
        try {
            const answer = await post(attempt.path, host, attempt.body, signal);
            if (!answer.ok) {
                errors.push(answer.reason);
                continue;
            }
            if (!answer.json || answer.status >= 400) {
                const brief = answer.text.replace(/\s+/gu, " ").slice(0, 160);
                errors.push(`http ${answer.status}：${brief}`);
                continue;
            }
            const code = typeof answer.body["code"] === "number" ? answer.body["code"] : undefined;
            if (code !== undefined && code !== 0 && code !== 200) {
                errors.push(`业务码 ${code}：${typeof answer.body["message"] === "string" ? answer.body["message"] : ""}`);
                continue;
            }
            const updated = applyGrant(record, answer.body);
            if (updated.accessToken === credential.accessToken) {
                errors.push("续期响应里没有新 token");
                continue;
            }
            return { ok: true, value: toCredential(updated) };
        }
        catch (error) {
            errors.push(messageOf(error));
        }
    }
    const fatal = errors.some((error) => /20403|10101|20101|invalid_grant|重新登录/u.test(error));
    return {
        ok: false,
        reason: `Trae 续期失败：${errors.join(" ／ ") || "未知原因"}`,
        ...(fatal ? { fatal: true } : { retryable: true }),
    };
}
