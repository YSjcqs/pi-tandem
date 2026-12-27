/** WorkBuddy 连接器：国内版与国际版各一个（区域由凭据的 `domain` 决定）。 */
import { hostAllowed } from "../../core/http.js";
import { checkinAccount, fetchCredits, refreshToken } from "./billing.js";
import { fetchCatalog } from "./catalog.js";
import { discoverDesktop } from "./discover.js";
import { HOSTS, regionOf, str } from "./facts.js";
import { forgetLogin, isAllowedLoginUrl, pollLogin, startLogin } from "./oauth.js";
import { workbuddyWire } from "./wire.js";
const POLL_INTERVAL_MS = 2000;
async function login(region, ctx) {
    const started = await startLogin(region, ctx.signal);
    if (!started.ok)
        return { ok: false, reason: started.reason };
    try {
        // 上游给的 authUrl 不可信：先过白名单，再决定要不要展示/打开
        if (!isAllowedLoginUrl(started.url))
            return { ok: false, reason: "登录链接不在允许的域名内，已阻止" };
        ctx.onUrl(started.url, "在浏览器中打开链接并登录，完成后此处会自动继续");
        ctx.onProgress("等待登录…");
        const deadline = Date.now() + started.expiresIn * 1000;
        while (Date.now() < deadline) {
            if (ctx.signal.aborted)
                return { ok: false, reason: "登录已取消" };
            await new Promise((resolve) => {
                const timer = setTimeout(resolve, POLL_INTERVAL_MS);
                ctx.signal.addEventListener("abort", () => { clearTimeout(timer); resolve(undefined); }, { once: true });
            });
            if (ctx.signal.aborted)
                return { ok: false, reason: "登录已取消" };
            const polled = await pollLogin(started.loginId, ctx.signal);
            if (!polled.done)
                continue;
            if ("reason" in polled)
                return { ok: false, reason: polled.reason };
            const domain = polled.credential.extra["domain"];
            if (regionOf(typeof domain === "string" ? domain : "") !== region) {
                return { ok: false, reason: "该账号属于另一区域，请用对应入口登录" };
            }
            return { ok: true, value: polled.credential };
        }
        return { ok: false, reason: "登录超时，请重试" };
    }
    finally {
        forgetLogin(started.loginId);
    }
}
export function createWorkbuddyConnector(region) {
    return {
        id: region === "cn" ? "workbuddy" : "workbuddy-global",
        name: region === "cn" ? "WorkBuddy (CN)" : "WorkBuddy AI (Global)",
        hosts: HOSTS,
        // P0：只读镜像（桌面端只读 + 自有 vault 续期），不写外部客户端文件
        credentialMode: "mirror",
        capabilities: { discover: true, login: true, refresh: true, checkin: true, usage: true, multiAccount: true },
        discover: async () => discoverDesktop(region),
        login: (ctx) => login(region, ctx),
        refresh: (credential, signal) => refreshToken(credential, signal),
        catalog: (credential, signal) => fetchCatalog(credential, signal),
        checkin: (credential, signal) => checkinAccount(credential, signal),
        // 企业账号无个人成长体系：不发起签到，也不计入签到数量
        checkinEligible: (credential) => str(credential, "enterpriseId") === "",
        usage: (credential, signal) => fetchCredits(credential, signal),
        wire: workbuddyWire,
    };
}
/** 导出给 UI 复用：判断一个链接是否允许展示/打开。 */
export function loginUrlAllowed(url) {
    return hostAllowed(url, HOSTS);
}
