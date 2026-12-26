/** Trae CN 连接器（P3）。 */

import type { Connector } from "../../core/types.ts";
import { fetchQuota, checkin } from "./billing.ts";
import { fetchCatalog } from "./catalog.ts";
import { discoverTrae } from "./decrypt.ts";
import { HOSTS } from "./facts.ts";
import { refreshTraeToken } from "./refresh.ts";
import { traeWire } from "./wire.ts";

export function createTraeConnector(): Connector {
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
