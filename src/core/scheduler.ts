/**
 * 签到调度：session_start 驱动 + 跨日补签，不阻塞启动、不弹交互。
 *
 * 纪律：并发 3、整批 60s 上限；session_shutdown / ctx.signal 取消并清 timer；
 * 世代号保证 /reload 或连续 session_start 后旧批不会改新批的状态。
 */

import { checkinAccount, outcomeMessage, runPool } from "./checkin.ts";
import { freshCredential } from "./credentials.ts";
import { beijingDay, getRecord, nextBeijingMidnight, recordKey } from "./state.ts";
import { listAccounts } from "./vault.ts";
import { autoCheckinFailureLine, autoCheckinNothing, autoCheckinReport, statusCountText, statusText } from "../ui/format.ts";
import type { CheckinOutcome, Connector, Credential } from "./types.ts";

export interface SchedulerOptions {
  connectors: readonly Connector[];
  auto: boolean;
  quiet: boolean;
  recheck: boolean;
  notify(message: string, type?: "info" | "warning" | "error"): void;
  setStatus?(key: string, text: string | undefined): void;
}

interface Task {
  connector: Connector;
  credential: Credential;
}

const BATCH_TIMEOUT_MS = 60_000;
const RECHECK_OFFSET_MS = 5 * 60_000;
const CONCURRENCY = 3;

export class CheckinScheduler {
  private readonly options: SchedulerOptions;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private controller: AbortController | undefined;
  private generation = 0;
  /** 所有在途批次（含被 stop 取消的旧世代），whenIdle 等它们全部结束。 */
  private readonly runs = new Set<Promise<void>>();

  readonly state = { running: false, lastSummary: "", lastDay: "", pending: 0, failures: 0 };

  constructor(options: SchedulerOptions) {
    this.options = options;
  }

  /** session_start：立即异步跑一次，并挂跨日补签 timer。 */
  start(signal?: AbortSignal): void {
    if (!this.options.auto) return;
    this.stop();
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

  private trackRun(run: Promise<void>): void {
    this.runs.add(run);
    void run.finally(() => this.runs.delete(run));
  }
  /** session_shutdown：取消在途请求与 timer，不留后台资源。 */
  stop(): void {
    this.generation += 1;
    this.controller?.abort();
    this.controller = undefined;
    this.state.running = false;
    if (this.timer !== undefined) clearTimeout(this.timer);
    this.timer = undefined;
    this.options.setStatus?.("tandem", this.summary());
  }

  whenIdle(): Promise<void> {
    return this.runs.size === 0 ? Promise.resolve() : Promise.allSettled([...this.runs]).then(() => undefined);
  }

  private scheduleRecheck(generation: number): void {
    if (!this.options.recheck) return;
    if (this.timer !== undefined) clearTimeout(this.timer);
    const delay = Math.max(1000, nextBeijingMidnight() + RECHECK_OFFSET_MS - Date.now());
    this.timer = setTimeout(() => {
      if (generation !== this.generation) return;
      const run = this.runOnce(this.controller?.signal, generation);
      this.trackRun(run);
      this.scheduleRecheck(generation);
    }, delay);
    (this.timer as unknown as { unref?: () => void }).unref?.();
  }

  /** 只挑今天还没有结论的账号；全部已签时零网络请求。 */
  private pendingTasks(): Task[] {
    const day = beijingDay();
    const tasks: Task[] = [];
    for (const connector of this.options.connectors) {
      if (connector.checkin === undefined) continue;
      for (const credential of listAccounts(connector.id)) {
        const record = getRecord(recordKey(connector.id, credential.accountId));
        if (record !== undefined && record.day === day && record.state !== "failed") continue;
        tasks.push({ connector, credential });
      }
    }
    return tasks;
  }

  async runOnce(signal?: AbortSignal, generation: number = this.generation): Promise<void> {
    if (generation !== this.generation || this.state.running) return;
    const tasks = this.pendingTasks();
    const day = beijingDay();
    this.state.pending = tasks.length;
    if (tasks.length === 0) {
      this.state.lastDay = day;
      this.state.lastSummary = autoCheckinNothing();
      this.options.setStatus?.("tandem", this.summary());
      return;
    }

    this.state.running = true;
    // 批次开始就更新状态栏，避免停在上一批的「进行中」
    this.options.setStatus?.("tandem", this.summary());
    const batch = AbortSignal.timeout(BATCH_TIMEOUT_MS);
    const combined = signal === undefined ? batch : AbortSignal.any([signal, batch]);
    try {
      const outcomes = await runPool(
        tasks,
        async (task): Promise<CheckinOutcome> => {
          try {
            const credential = await freshCredential(task.connector, task.credential, combined);
            return await checkinAccount(task.connector, credential, combined);
          } catch (error) {
            return { state: "failed", reason: error instanceof Error ? error.message : String(error), retryable: true };
          }
        },
        CONCURRENCY,
      );
      if (generation !== this.generation) return;
      this.report(tasks, outcomes);
    } finally {
      if (generation === this.generation) {
        this.state.running = false;
        this.state.lastDay = day;
        this.state.pending = 0;
      }
      // 无论 report 是否执行（取消/异常/旧世代），都必须把状态栏从「进行中」收回
      this.options.setStatus?.("tandem", this.summary());
    }
  }

  private report(tasks: readonly Task[], outcomes: readonly CheckinOutcome[]): void {
    const claimed = outcomes.filter((outcome) => outcome.state === "claimed");
    const failures = outcomes
      .map((outcome, index) => ({ outcome, task: tasks[index] }))
      .filter((entry) => entry.outcome.state === "failed");
    const gained = claimed.reduce((sum, outcome) => sum + (outcome.state === "claimed" ? outcome.gained ?? 0 : 0), 0);
    const lines = [
      autoCheckinReport(outcomes, gained, statusCountText(this.todayDone(), this.todayTotal())),
      ...failures.map((entry) => autoCheckinFailureLine(entry.task?.connector.name ?? "", outcomeMessage(entry.outcome))),
    ];
    this.state.lastSummary = lines[0] ?? "";
    this.state.failures = failures.length;
    if (!this.options.quiet) this.options.notify(lines.join("\n"), failures.length > 0 ? "warning" : "info");
    this.options.setStatus?.("tandem", this.summary());
  }

  /** 给 footer 的一句话；没有可签到的账号时返回空串（不占状态栏）。 */
  summary(): string {
    return statusText(this.todayDone(), this.todayTotal(), this.state.running);
  }

  /** 账号或签到记录变化后立即刷新 footer（登录/导入/删号/手动签到后调用）。 */
  refreshStatus(): void {
    this.options.setStatus?.("tandem", this.summary());
  }

  /** 今日已有结论的账号数（claimed/already/unavailable 都算，failed 不算）。 */
  private todayDone(): number {
    const day = beijingDay();
    let done = 0;
    for (const connector of this.options.connectors) {
      if (connector.checkin === undefined) continue;
      for (const credential of listAccounts(connector.id)) {
        const record = getRecord(recordKey(connector.id, credential.accountId));
        if (record !== undefined && record.day === day && record.state !== "failed") done += 1;
      }
    }
    return done;
  }

  private todayTotal(): number {
    let total = 0;
    for (const connector of this.options.connectors) {
      if (connector.checkin === undefined) continue;
      total += listAccounts(connector.id).length;
    }
    return total;
  }
}
