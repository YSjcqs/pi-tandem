/**
 * 内核契约：平台无关类型。
 *
 * 约定：connector 的所有方法都不抛异常，失败返回带 `reason` 的结果，
 * 「读不了」永远是一种明确结论，不伪装成「未登录」或「0」。
 */
export function isCustomWire(wire) {
    return wire.kind === "custom";
}
