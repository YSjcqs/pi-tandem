/**
 * 会话适配（委托档，Anthropic Messages）。
 *
 * MiniMax 要 `Authorization: Bearer`，不是 Anthropic 的 `x-api-key` ——
 * 把 token 走 `apiKey` 会被 pi-ai 放进 `x-api-key`，实测 401 "token is required"。
 * 所以 `apiKey()` 返回 undefined，token 只走 header。
 */

import type { Credential, DelegateWire } from "../../core/types.ts";
import { LLM_BASE } from "./facts.ts";

export const minimaxWire: DelegateWire = {
  kind: "delegate",
  api: "anthropic-messages",
  // pi-ai 的 Anthropic SDK 自己补 `/v1/messages`
  baseUrl: () => LLM_BASE,
  apiKey: () => undefined,
  authHeaders: (credential: Credential) => ({ Authorization: `Bearer ${credential.accessToken}` }),
};
