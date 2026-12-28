/**
 * 签到调度：session_start 驱动 + 跨日补签，不阻塞启动、不弹交互。
 *
 * 纪律：并发 3、整批 60s 上限；session_shutdown / ctx.signal 取消并清 timer；
 * 世代号保证 /reload 或连续 session_start 后旧批不会改新批的状态。
 */
import { checkinAccount, outcomeMessage, runPool } from "./checkin.js";
import { freshCredential } from "./credentials.js";
import { beijingDay, getPref, getRecord, nextBeijingMidnight, recordKey, setPref } from "./state.js";
import { listAccounts } from "./vault.js";
import { autoCheckinFailureLine, autoCheckinNothing, autoCheckinReport, statusCountText, statusText } from "../ui/format.js";
const BATCH_TIMEOUT_MS = 60_000;
const RECHECK_OFFSET_MS = 5 * 60_000;
const CONCURRENCY = 3;
const NOTIFIED_FAILURES_PREF = "checkin.notifiedFailures";
/** 已通知过的失败键（按北京日 + 账号 + 原因去重，只保留当天有效部分）。 */
function notifiedFailures() {
    const value = getPref(NOTIFIED_FAILURES_PREF);
    if (!Array.isArray(value))
        return [];
    const day = beijingDay();
    return value.filter((key) => typeof key === "string" && key.startsWith(`${day}:`));
}
export class CheckinScheduler {
    options;
    timer;
    controller;
    generation = 0;
    /** 所有在途批次（含被 stop 取消的旧世代），whenIdle 等它们全部结束。 */
    runs = new Set();
    /** 当前会话模型（非 tandem 模型为 undefined）；由 session_start / model_select 设置。 */
    model;
    /** 状态栏右侧的账号/积分段，异步查积分后回填。 */
    info;
    infoKey = "";
    infoGeneration = 0;
    state = { running: false, lastSummary: "", lastDay: "", pending: 0, failures: 0 };
    constructor(options) {
        this.options = options;
    }
    /** session_start：立即异步跑一次，并挂跨日补签 timer。 */
    start(signal) {
        if (!this.options.auto)
            return;
        // 只回收签到批次，不清 model/info：session_start 刚用 setModel 设过模型
        this.cancelBatch();
        this.generation += 1;
        const generation = this.generation;
        this.controller = new AbortController();
        const controller = this.controller;
        if (signal !== undefined) {
            // 绑当次局部 controller：/reload 旧 signal abort 不能取消新世代批次
            signal.addEventListener("abort", () => controller.abort(), { once: true });
        }
        const run = this.runOnce(controller.signal, generation);
        this.trackRun(run);
        this.scheduleRecheck(generation);
    }
    trackRun(run) {
        this.runs.add(run);
        void run.finally(() => this.runs.delete(run));
    }
    /** 回收在途批次与 timer（不含状态栏信息态）。 */
    cancelBatch() {
        this.controller?.abort();
        this.controller = undefined;
        this.state.running = false;
        if (this.timer !== undefined)
            clearTimeout(this.timer);
        this.timer = undefined;
    }
    /** session_shutdown：取消在途请求与 timer，不留后台资源。 */
    stop() {
        this.generation += 1;
        // 让在途积分查询失效：世代号 + 清空模型/账号段
        this.infoGeneration += 1;
        this.model = undefined;
        this.info = undefined;
        this.infoKey = "";
        this.cancelBatch();
        this.options.setStatus?.("tandem", this.summary());
    }
    whenIdle() {
        return this.runs.size === 0 ? Promise.resolve() : Promise.allSettled([...this.runs]).then(() => undefined);
    }
    scheduleRecheck(generation) {
        if (!this.options.recheck)
            return;
        if (this.timer !== undefined)
            clearTimeout(this.timer);
        const delay = Math.max(1000, nextBeijingMidnight() + RECHECK_OFFSET_MS - Date.now());
        this.timer = setTimeout(() => {
            if (generation !== this.generation)
                return;
            const run = this.runOnce(this.controller?.signal, generation);
            this.trackRun(run);
            this.scheduleRecheck(generation);
        }, delay);
        this.timer.unref?.();
    }
    /** 只挑今天还没有结论的账号；全部已签时零网络请求。 */
    pendingTasks() {
        const day = beijingDay();
        const tasks = [];
        for (const connector of this.options.connectors) {
            if (connector.checkin === undefined)
                continue;
            for (const credential of listAccounts(connector.id)) {
                // 企业账号不参与签到（也不计入数量）
                if (connector.checkinEligible !== undefined && !connector.checkinEligible(credential))
                    continue;
                const record = getRecord(recordKey(connector.id, credential.accountId));
                if (record !== undefined && record.day === day && (record.state !== "failed" || record.terminal === true))
                    continue;
                tasks.push({ connector, credential });
            }
        }
        return tasks;
    }
    async runOnce(signal, generation = this.generation) {
        if (generation !== this.generation || this.state.running)
            return;
        const tasks = this.pendingTasks();
        const day = beijingDay();
        this.state.pending = tasks.length;
        if (tasks.length === 0) {
            this.state.lastDay = day;
            this.state.lastSummary = autoCheckinNothing(this.countTerminalFailures());
            this.options.setStatus?.("tandem", this.summary());
            return;
        }
        this.state.running = true;
        // 批次开始就更新状态栏，避免停在上一批的「进行中」
        this.options.setStatus?.("tandem", this.summary());
        const batch = AbortSignal.timeout(BATCH_TIMEOUT_MS);
        const combined = signal === undefined ? batch : AbortSignal.any([signal, batch]);
        try {
            const outcomes = await runPool(tasks, async (task) => {
                try {
                    const credential = await freshCredential(task.connector, task.credential, combined);
                    return await checkinAccount(task.connector, credential, combined);
                }
                catch (error) {
                    return { state: "failed", reason: error instanceof Error ? error.message : String(error), retryable: true };
                }
            }, CONCURRENCY);
            if (generation !== this.generation)
                return;
            this.report(tasks, outcomes);
        }
        finally {
            if (generation === this.generation) {
                this.state.running = false;
                this.state.lastDay = day;
                this.state.pending = 0;
            }
            // 无论 report 是否执行（取消/异常/旧世代），都必须把状态栏从「进行中」收回
            this.options.setStatus?.("tandem", this.summary());
        }
    }
    report(tasks, outcomes) {
        const claimed = outcomes.filter((outcome) => outcome.state === "claimed");
        const failures = outcomes
            .map((outcome, index) => ({ outcome, task: tasks[index] }))
            .filter((entry) => entry.outcome.state === "failed");
        const gained = claimed.reduce((sum, outcome) => sum + (outcome.state === "claimed" ? outcome.gained ?? 0 : 0), 0);
        // 同一天同一账号同一失败原因只报一次：反复开 Pi 不该刷同一条警告
        const alreadyNotified = notifiedFailures();
        const freshFailures = failures.filter((entry) => {
            const key = `${beijingDay()}:${entry.task?.connector.id ?? ""}:${entry.task?.credential.accountId ?? ""}:${outcomeMessage(entry.outcome)}`;
            return !alreadyNotified.includes(key);
        });
        if (freshFailures.length > 0) {
            setPref(NOTIFIED_FAILURES_PREF, [...alreadyNotified, ...freshFailures.map((entry) => `${beijingDay()}:${entry.task?.connector.id ?? ""}:${entry.task?.credential.accountId ?? ""}:${outcomeMessage(entry.outcome)}`)].slice(-200));
        }
        const lines = [
            autoCheckinReport(outcomes, gained, statusCountText(this.todayDone(), this.todayTotal())),
            ...freshFailures.map((entry) => autoCheckinFailureLine(entry.task?.connector.name ?? "", outcomeMessage(entry.outcome))),
        ];
        this.state.lastSummary = lines[0] ?? "";
        this.state.failures = failures.length;
        // 有成功/新失败才发通知；重复失败只在状态栏计数里体现
        if (!this.options.quiet && (claimed.length > 0 || freshFailures.length > 0)) {
            this.options.notify(lines.join("\n"), freshFailures.length > 0 ? "warning" : "info");
        }
        this.options.setStatus?.("tandem", this.summary());
    }
    /** 当天因凭据终态失败被跳过的账号数（用于「无待签」时仍如实提示）。 */
    countTerminalFailures() {
        const day = beijingDay();
        let count = 0;
        for (const connector of this.options.connectors) {
            if (connector.checkin === undefined)
                continue;
            for (const credential of listAccounts(connector.id)) {
                if (connector.checkinEligible !== undefined && !connector.checkinEligible(credential))
                    continue;
                const record = getRecord(recordKey(connector.id, credential.accountId));
                if (record !== undefined && record.day === day && record.terminal === true)
                    count += 1;
            }
        }
        return count;
    }
    /** 给 footer 的一句话；没有可签到的账号时返回空串（不占状态栏）。 */
    summary() {
        return statusText(this.todayDone(), this.todayTotal(), this.state.running, this.info);
    }
    /** 账号或签到记录变化后立即刷新 footer（登录/导入/删号/手动签到后调用）。 */
    refreshStatus() {
        if (this.model !== undefined && this.options.statusInfo !== undefined) {
            // 账号增删/切号/签到后积分可能变了，重查一次；世代号保证只有最后一次结果生效
            this.infoGeneration += 1;
            void this.reloadInfo(this.model, this.infoGeneration);
        }
        else if (this.infoKey !== "") {
            this.infoKey = "";
            this.info = undefined;
        }
        this.options.setStatus?.("tandem", this.summary());
    }
    /** 会话模型变了：立即清空旧账号段并重查；没有账号/非 tandem 模型时立即隐藏。 */
    setModel(model) {
        this.model = model;
        this.info = undefined;
        this.infoKey = model === undefined ? "" : `${model.provider}:${model.id}`;
        this.infoGeneration += 1;
        this.options.setStatus?.("tandem", this.summary());
        if (model !== undefined && this.options.statusInfo !== undefined)
            void this.reloadInfo(model, this.infoGeneration);
    }
    /** 查积分时的并发纪律：只让最后一次结果写状态栏，出错/取消不弹通知。 */
    async reloadInfo(model, generation) {
        const gen = generation ?? this.infoGeneration;
        const status = this.options.statusInfo;
        if (status === undefined)
            return;
        let next;
        try {
            next = await status(model);
        }
        catch {
            return;
        }
        if (gen !== this.infoGeneration || this.infoKey !== `${model.provider}:${model.id}`)
            return;
        this.info = next;
        this.options.setStatus?.("tandem", this.summary());
    }
    /** 今日已有结论的账号数（claimed/already/unavailable 都算，failed 不算）。 */
    todayDone() {
        const day = beijingDay();
        let done = 0;
        for (const connector of this.options.connectors) {
            if (connector.checkin === undefined)
                continue;
            for (const credential of listAccounts(connector.id)) {
                if (connector.checkinEligible !== undefined && !connector.checkinEligible(credential))
                    continue;
                const record = getRecord(recordKey(connector.id, credential.accountId));
                // MiniMax 只读签到（官方客户端待领）不算「已完成」，footer 如实显示待办数
                if (connector.id === "minimax-code" && record !== undefined
                    && /官方客户端今日签到待领/u.test(record.message))
                    continue;
                if (record !== undefined && record.day === day && record.state !== "failed")
                    done += 1;
            }
        }
        return done;
    }
    todayTotal() {
        let total = 0;
        for (const connector of this.options.connectors) {
            if (connector.checkin === undefined)
                continue;
            for (const credential of listAccounts(connector.id)) {
                if (connector.checkinEligible !== undefined && !connector.checkinEligible(credential))
                    continue;
                total += 1;
            }
        }
        return total;
    }
}
