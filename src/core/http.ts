/**
 * 出站请求的唯一出口：域名白名单 + 超时 + 不抛异常。
 *
 * 凭据与配置来自外部文件与用户输入，域名白名单把「配置被篡改 → token 外发」
 * 变成不可能。所有业务请求都带超时 —— 上游挂起不能把 Pi 的会话挂住。
 */

import { isPlainObject, messageOf } from "./fields.ts";

const ERROR_TEXT_LIMIT = 4096;

export interface HttpRequest {
  url: string;
  /** 允许的 host（不含端口与协议）。 */
  hosts: readonly string[];
  method?: string;
  headers?: Record<string, string>;
  body?: unknown;
  /** 表单编码的请求体（OAuth token 端点用）；与 `body` 互斥。 */
  form?: Record<string, string>;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export type HttpAnswer =
  | { ok: true; status: number; json: boolean; body: Record<string, unknown>; text: string }
  | { ok: false; reason: string; timeout: boolean };

export function hostOf(url: string): string {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return url;
  }
}

export function hostAllowed(url: string, hosts: readonly string[]): boolean {
  const host = hostOf(url);
  return hosts.some((allowed) => allowed.toLowerCase() === host);
}

/** 发一次 JSON 请求并解析信封。非 JSON 的正文原样截断保留，绝不按业务成功解释。 */
export async function requestJson(request: HttpRequest): Promise<HttpAnswer> {
  if (!hostAllowed(request.url, request.hosts)) {
    return { ok: false, reason: `域名不在白名单内：${hostOf(request.url)}`, timeout: false };
  }
  const timeoutMs = request.timeoutMs ?? 20_000;
  const timeout = AbortSignal.timeout(timeoutMs);
  const signal = request.signal === undefined ? timeout : AbortSignal.any([request.signal, timeout]);
  let response: Response;
  try {
    const form = request.form;
    response = await fetch(request.url, {
      method: request.method ?? "POST",
      ...(request.headers === undefined ? {} : { headers: request.headers }),
      ...(form === undefined
        ? request.body === undefined ? {} : { body: JSON.stringify(request.body) }
        : { body: new URLSearchParams(form) }),
      // 白名单必须覆盖重定向后的目标：默认 fetch 会跟随 302 并带上自定义 token 头
      redirect: "manual",
      signal,
    });
  } catch (error) {
    const timedOut = timeout.aborted;
    return {
      ok: false,
      reason: timedOut ? `请求超时（${timeoutMs}ms）` : `网络错误：${messageOf(error)}`,
      timeout: timedOut,
    };
  }
  if (response.status >= 300 && response.status < 400) {
    const location = response.headers.get("location");
    // 不跟随重定向：外域重定向会把自定义 token 头带过去
    return { ok: false, reason: `上游要求重定向${location === null ? "" : `到 ${hostOf(location)}`}，已拒绝跟随`, timeout: false };
  }
  const text = await response.text();
  let body: Record<string, unknown> = {};
  let json = false;
  try {
    const parsed: unknown = JSON.parse(text);
    if (isPlainObject(parsed)) {
      body = parsed;
      json = true;
    }
  } catch {
    // 非 JSON（WAF 挑战页等）：json 保持 false，调用方必须按网关异常处理
  }
  return { ok: true, status: response.status, json, body, text: text.slice(0, ERROR_TEXT_LIMIT) };
}
