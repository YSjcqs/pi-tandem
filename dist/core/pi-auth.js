/**
 * 清理 Pi `auth.json` 里属于我们 provider id 的遗留 OAuth 凭据。
 *
 * 背景：pi-ai 的 `resolveProviderAuth` 规则是「存了凭据就由它独占」—— 如果 auth.json 里存的是
 * `type: "oauth"`，而我们的 provider 只声明了 `apiKey` 认证（凭据单一真源是自有 vault），
 * 它会直接返回 undefined，不再调用我们的 `resolve()`，该 provider 的模型就从 `/model` 消失。
 *
 * 这种条目只可能来自别的同 id 实现（例如参考实现 pi-workbuddy 曾把 `workbuddy` 的 OAuth 写进
 * auth.json）。遇到时备份到 `auth.json.tandem.bak` 再删掉它，凭据仍以 tandem vault 为准。
 */
import { copyFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { readJsonObject, writeJsonAtomic } from "./jsonfile.js";
import { agentDir } from "./paths.js";
import { messageOf } from "./fields.js";
/** 删除属于 `ids` 的 legacy oauth 条目，返回被清理的 provider id。 */
export function dropStaleOAuthCredentials(ids) {
    const file = join(agentDir(), "auth.json");
    if (!existsSync(file))
        return { removed: [] };
    try {
        const doc = readJsonObject(file);
        const removed = [];
        for (const id of ids) {
            const entry = doc[id];
            if (typeof entry === "object" && entry !== null && entry.type === "oauth") {
                delete doc[id];
                removed.push(id);
            }
        }
        if (removed.length === 0)
            return { removed };
        copyFileSync(file, `${file}.tandem.bak`);
        writeJsonAtomic(file, doc);
        return { removed };
    }
    catch (error) {
        return { removed: [], error: messageOf(error) };
    }
}
