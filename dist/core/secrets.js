/** 脱敏：通知、日志、错误体统一过一遍，避免 token 泄漏到终端与会话记录。 */
const REDACTED = "«redacted»";
/** 抹掉常见的 token 形态；宁可多抹，不可漏抹。 */
export function scrub(text) {
    return text
        // Bearer / Cloud-IDE-JWT 等前缀 + 一段凭据
        .replace(/\b(Bearer|Cloud-IDE-JWT)(\s+)[A-Za-z0-9._~+/=-]{8,}/giu, `$1$2${REDACTED}`)
        .replace(/\b(?:dt|pt|sk|pk)-[A-Za-z0-9._-]{8,}/gu, REDACTED)
        .replace(/\bmmoat_[A-Za-z0-9._-]{8,}/gu, REDACTED)
        .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/gu, REDACTED)
        // 键名规则：允许 JSON 引号/冒号/等号/空白等 1-8 个分隔符
        .replace(/((?:access|refresh|id|api|x_ide)?_?token|x-api-key|x-ide-token|x-refresh-token|authorization)(["'\s:=]{1,8}["']?)[A-Za-z0-9._~+/=-]{16,}/giu, `$1$2${REDACTED}`)
        // 兜底：已知前缀 + base64url 长串
        .replace(/\b[A-Za-z0-9_-]{8,}_[A-Za-z0-9_-]{24,}/gu, REDACTED);
}
/** 账号展示名：保留首尾，中间掩码。 */
export function maskLabel(label) {
    const trimmed = label.trim();
    if (trimmed === "")
        return "(未命名)";
    if (trimmed.length <= 2)
        return `${trimmed.slice(0, 1)}*`;
    return `${trimmed.slice(0, 1)}${"*".repeat(Math.min(4, trimmed.length - 2))}${trimmed.slice(-1)}`;
}
/** 给 UI 的账号名：脱敏后的展示名。 */
export function displayLabel(label, accountId) {
    return `${maskLabel(label)} · ${accountId.slice(0, 6)}`;
}
