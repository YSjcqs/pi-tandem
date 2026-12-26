/** 路径约定：所有自有状态都在 `<agent-dir>/tandem/` 下。 */
import { homedir } from "node:os";
import { join } from "node:path";
export function agentDir() {
    const configured = process.env["PI_CODING_AGENT_DIR"];
    return configured !== undefined && configured.trim() !== "" ? configured : join(homedir(), ".pi", "agent");
}
export function dataDir() {
    return join(agentDir(), "tandem");
}
export function vaultPath() {
    return join(dataDir(), "credentials.json");
}
export function statePath() {
    return join(dataDir(), "state.json");
}
export function lockPath(name) {
    return join(dataDir(), "locks", `${name}.lock`);
}
