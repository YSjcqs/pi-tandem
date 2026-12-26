/**
 * MiniMax Code 连接器。
 *
 * 凭据模式：
 *   · `mirror`（默认，含未决定）：只读客户端凭据，**绝不自行续期** —— 客户端没运行时 token 过期就用不了；
 *   · `shared-rotation`（用户明确同意后）：与客户端共享轮换，Pi 独立可用（自动签到不依赖客户端）。
 *
 * 两种模式都**不会**在 mirror 下自行续期：那会轮换掉客户端手里的单次 refresh token。
 */
import { getPref, setPref } from "../../core/state.js";
import { formatMultiplier } from "../../core/fields.js";
import { checkin, fetchCredits } from "./billing.js";
import { fetchCatalog } from "./catalog.js";
import { discoverClient } from "./discover.js";
import { HOSTS, SHARE_ENV, SHARE_PREF } from "./facts.js";
import { fetchMultiplier } from "./multiplier.js";
import { refreshClientCredential } from "./refresh.js";
import { minimaxWire } from "./wire.js";
/** 共享轮换状态：环境变量 > 偏好设置；都没设 = 未决定（按 mirror 处理）。 */
export function shareState() {
    const env = process.env[SHARE_ENV]?.trim().toLowerCase();
    if (env === "1" || env === "true" || env === "on")
        return "on";
    if (env === "0" || env === "false" || env === "off")
        return "off";
    const pref = getPref(SHARE_PREF);
    if (pref === true)
        return "on";
    if (pref === false)
        return "off";
    return "undecided";
}
export function createMinimaxConnector() {
    return {
        id: "minimax-code",
        name: "MiniMax Code",
        hosts: HOSTS,
        // 动态：模式随用户同意状态变化，内核每次按当前值判断
        get credentialMode() {
            return shareState() === "on" ? "shared-rotation" : "mirror";
        },
        capabilities: {
            discover: true,
            refresh: true,
            checkin: true,
            usage: true,
            // 记录键在重新登录后会变，所以按单账号平台处理（导入时替换旧账号）
            multiAccount: false,
            shareRotation: true,
        },
        setShareRotation(enabled) {
            setPref(SHARE_PREF, enabled);
        },
        shareRotationState: () => shareState(),
        discover: async () => discoverClient(),
        refresh: (_credential, signal) => refreshClientCredential(signal),
        // 目录来自本机 config.yaml；倍率来自只读套餐接口，读不到就不标（目录不受影响）
        catalog: async (credential, signal) => {
            const result = fetchCatalog();
            if (!result.ok)
                return result;
            const multiplier = await fetchMultiplier(credential, signal);
            if (multiplier === undefined)
                return result;
            return {
                ok: true,
                value: result.value.map((entry) => ({ ...entry, label: formatMultiplier(multiplier) })),
            };
        },
        checkin: (credential, signal) => checkin(credential, signal),
        usage: (credential, signal) => fetchCredits(credential, signal),
        wire: minimaxWire,
    };
}
