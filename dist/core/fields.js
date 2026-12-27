/** 宽松字段读取：上游同一字段常在 snake_case / camelCase / PascalCase 之间换着写。 */
export function isPlainObject(value) {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}
function firstValue(source, keys) {
    for (const key of keys) {
        if (key in source)
            return source[key];
    }
    return undefined;
}
export function strOf(source, ...keys) {
    const value = firstValue(source, keys);
    return typeof value === "string" && value !== "" ? value : undefined;
}
export function intOf(source, ...keys) {
    const value = firstValue(source, keys);
    if (typeof value === "number" && Number.isFinite(value))
        return value;
    if (typeof value === "string" && value.trim() !== "" && Number.isFinite(Number(value)))
        return Number(value);
    return undefined;
}
export function boolOf(source, ...keys) {
    const value = firstValue(source, keys);
    if (typeof value === "boolean")
        return value;
    if (typeof value === "number")
        return value !== 0;
    if (typeof value === "string")
        return value === "true" || value === "1";
    return false;
}
/** 倍率固定两位小数：`×1.38`。平台无关的纯数值格式，UI 与 connector 共用。 */
export function formatMultiplier(value) {
    return `×${value.toFixed(2)}`;
}
/** 时间戳统一成毫秒：秒级与毫秒级历史上都出现过。 */
export function expiryToMs(value) {
    const raw = typeof value === "string" ? Number(value) : value;
    if (typeof raw !== "number" || !Number.isFinite(raw) || raw <= 0)
        return 0;
    return raw > 1e12 ? raw : raw * 1000;
}
/** 只带出有值的可选字段，避免 `{ foo: undefined }` 这样的半成品对象。 */
export function optional(key, value) {
    return (value === undefined ? {} : { [key]: value });
}
export function envelopeData(document) {
    const data = document["data"];
    return isPlainObject(data) ? data : {};
}
export function envelopeMessage(document) {
    return strOf(document, "msg", "message");
}
/** 业务码：只认数字形态，别的当 0（= 成功/未声明）。 */
export function envelopeCode(document) {
    const code = document["code"];
    return typeof code === "number" ? code : 0;
}
export function messageOf(error) {
    return error instanceof Error ? error.message : String(error);
}
/** 配置布尔：环境变量/JSON 里的 "1"/"true"/"on"/"yes" 与 "0"/"false"/"off"/"no"，未知回落。 */
export function configBool(value, fallback) {
    if (typeof value === "boolean")
        return value;
    if (typeof value === "string") {
        const lowered = value.trim().toLowerCase();
        if (["1", "true", "on", "yes"].includes(lowered))
            return true;
        if (["0", "false", "off", "no"].includes(lowered))
            return false;
    }
    return fallback;
}
