/** Trae CN 连接器（P3）。 */
import { fetchQuota, checkin } from "./billing.js";
import { fetchCatalog } from "./catalog.js";
import { discoverTrae } from "./decrypt.js";
import { HOSTS } from "./facts.js";
import { refreshTraeToken } from "./refresh.js";
import { traeWire } from "./wire.js";
export function createTraeConnector() {
    return {
        id: "trae",
        name: "Trae CN",
        hosts: HOSTS,
        // 只读客户端登录态；续期结果只写自有 vault（Q1 的密钥对只读导出已确认）
        credentialMode: "mirror",
        capabilities: { discover: true, refresh: true, checkin: true, usage: true, multiAccount: true },
        discover: async () => discoverTrae(),
        refresh: (credential, signal) => refreshTraeToken(credential, signal),
        catalog: async (credential) => fetchCatalog(typeof credential.extra["userId"] === "string" ? credential.extra["userId"] : ""),
        checkin: (credential, signal) => checkin(credential, signal),
        usage: (credential, signal) => fetchQuota(credential, signal),
        wire: traeWire,
    };
}
