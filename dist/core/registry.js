/** 连接器注册表：新增平台只需在这里加一行。 */
import { createMinimaxConnector } from "../connectors/minimax/index.js";
import { createTraeConnector } from "../connectors/trae/index.js";
import { createWorkbuddyConnector } from "../connectors/workbuddy/index.js";
export const CONNECTORS = [
    createWorkbuddyConnector("cn"),
    createWorkbuddyConnector("global"),
    createMinimaxConnector(),
    createTraeConnector(),
];
/** 精确匹配优先；否则接受唯一的前缀匹配（歧义时返回 undefined）。 */
export function findConnector(id) {
    const wanted = id.trim().toLowerCase();
    if (wanted === "")
        return undefined;
    const exact = CONNECTORS.find((connector) => connector.id === wanted);
    if (exact !== undefined)
        return exact;
    const prefixed = CONNECTORS.filter((connector) => connector.id.startsWith(`${wanted}-`));
    return prefixed.length === 1 ? prefixed[0] : undefined;
}
export function connectorIds() {
    return CONNECTORS.map((connector) => connector.id);
}
