/**
 * 套餐倍率：只从 `commerce/get_membership_info` 的应答里读，接口不返回就绝不编。
 *
 * 客户端包里没有套餐目录接口，营销页的 Go / Explore / Build 与 3× / 12× 是静态文案，
 * 服务端不发布。参考实现也用递归找数值型 `*multiplier*|*multiple*|*times*` 字段的策略：
 * 找到才显示，找不到就不标。
 *
 * 目录刷新（启动 / `refreshModels` / `/tandem models` / `use` 后 syncCatalog）会多次调用
 * `catalog()`，所以按账号缓存 5 分钟，失败与「接口没返回」同样缓存，避免每次都等一次超时。
 */

import { requestJson } from "../../core/http.ts";
import type { Credential } from "../../core/types.ts";
import { CLOUD_BASE, HOSTS, JSON_TIMEOUT_MS } from "./facts.ts";

/** 与 minimax-cloud 同基址的 matrix 面。 */
const MATRIX_BASE = CLOUD_BASE.replace("/minimax-cloud/api/v1", "/matrix/api/v1");
export const MEMBERSHIP_PATH = `${MATRIX_BASE}/commerce/get_membership_info`;

const CACHE_TTL_MS = 5 * 60_000;
const MULTIPLIER_TIMEOUT_MS = Math.min(JSON_TIMEOUT_MS, 5_000);
const cache = new Map<string, { at: number; value: number | undefined }>();
const inflight = new Map<string, Promise<number | undefined>>();

/** 递归最多三层找倍率字段；未知 ≠ 1，没有就不给 label。 */
export function multiplierOf(payload: unknown, depth: number = 0): number | undefined {
  if (typeof payload !== "object" || payload === null || Array.isArray(payload) || depth > 3) return undefined;
  for (const [key, value] of Object.entries(payload)) {
    if (typeof value === "number" && Number.isFinite(value) && value > 0 && /multiplier|multiple|times/iu.test(key)) return value;
  }
  for (const value of Object.values(payload)) {
    const found = multiplierOf(value, depth + 1);
    if (found !== undefined) return found;
  }
  return undefined;
}

/** 只读查询；失败/无凭据返回 undefined，目录不受影响。 */
export async function fetchMultiplier(credential: Credential, signal?: AbortSignal): Promise<number | undefined> {
  const key = credential.accountId;
  const hit = cache.get(key);
  if (hit !== undefined && Date.now() - hit.at < CACHE_TTL_MS) return hit.value;
  const running = inflight.get(key);
  if (running !== undefined) return running;

  const task = (async (): Promise<number | undefined> => {
    const answer = await requestJson({
      url: MEMBERSHIP_PATH,
      hosts: HOSTS,
      method: "POST",
      headers: {
        Authorization: `Bearer ${credential.accessToken}`,
        accept: "application/json",
        "content-type": "application/json",
      },
      body: {},
      timeoutMs: MULTIPLIER_TIMEOUT_MS,
      ...(signal === undefined ? {} : { signal }),
    });
    const ok = answer.ok && answer.status === 200 && answer.json && businessOk(answer.body);
    const value = !ok ? undefined : multiplierOf(answer.body);
    // 失败也短暂缓存，避免目录反复刷新时每次都等超时；成功含「接口没返回」同样缓存
    cache.set(key, { at: Date.now(), value });
    return value;
  })();
  inflight.set(key, task);
  try {
    return await task;
  } finally {
    inflight.delete(key);
  }
}

/** 与账号面统一：HTTP 200 还要 base_resp.status_code === 0 才算业务成功。 */
function businessOk(body: Record<string, unknown>): boolean {
  const base = body["base_resp"];
  return typeof base === "object" && base !== null && !Array.isArray(base)
    && (base as Record<string, unknown>)["status_code"] === 0;
}
