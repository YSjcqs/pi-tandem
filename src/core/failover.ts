/**
 * 账号池打分与换号策略（纯逻辑，不碰网络/文件系统）。
 *
 * 规则来自成熟实现的实测教训：
 *   1. 没有倍率信息 ≠ 免费（不把 undefined 当 0，避免拿收费模型跑出意外开销）；
 *   2. `rate_limited` 只是暂时出池，恰是最该利用的状态，不能当永久不可用剔除；
 *   3. 快过期的额度排在额度多的前面（否则当天清零的额度永远排不到）；
 *   4. 未知 ≠ 0：读不到余额就是「未知」，不参与余额排序但仍是候选。
 */

export type PoolOutcome = "ok" | "rate_limited" | "auth" | "quota" | "model_busy" | "unknown";

export interface PoolMember {
  accountId: string;
  /** 余额（积分/credits）；undefined = 读不到。 */
  balance?: number;
  /** 额度到期时间（毫秒）；越早越优先。 */
  expiresAtMs?: number;
  /** 最近一次失败结论；undefined = 未测过。 */
  outcome?: PoolOutcome;
  /** 结论产生时间（毫秒），用于冷却。 */
  outcomeAt?: number;
  /** 该账号可用的模型 id 集合（来自各自目录快照）；undefined = 未知。 */
  modelIds?: readonly string[];
}

export interface PoolScore {
  accountId: string;
  score: number;
  reason: string;
  /** 是否命中「当前模型可用」优先档。 */
  modelMatch: boolean;
  /** 是否为可候选账号：凭据失效（auth）的号在重新登录前一律排除。 */
  eligible: boolean;
}

const OUTCOME_SCORE: Readonly<Record<PoolOutcome, number>> = {
  ok: 40,
  unknown: 20,
  rate_limited: 10,
  model_busy: 5,
  quota: 0,
  auth: -1000,
};

/** 冷却窗口：限流 5 分钟、模型忙 1 分钟、额度耗尽 30 分钟；之后按未知重新参与。 */
const COOLDOWN_MS: Readonly<Partial<Record<PoolOutcome, number>>> = {
  rate_limited: 5 * 60_000,
  model_busy: 60_000,
  quota: 30 * 60_000,
};

export function cooledOutcome(member: PoolMember, now: number): PoolOutcome {
  const outcome = member.outcome ?? "unknown";
  const cooldown = COOLDOWN_MS[outcome];
  if (cooldown === undefined || member.outcomeAt === undefined) return outcome;
  return now - member.outcomeAt < cooldown ? outcome : "unknown";
}

/** 打分：余额归一化 + 快过期加成 + 结论分；未测过是候选（不是劣等）。 */
export function scoreMember(member: PoolMember, now: number, maxBalance: number): PoolScore {
  const outcome = cooledOutcome(member, now);
  let score = OUTCOME_SCORE[outcome];
  let reason = `结论 ${outcome}`;

  if (member.balance !== undefined && maxBalance > 0) {
    const share = Math.max(0, Math.min(1, member.balance / maxBalance));
    score += share * 30;
    reason += `；余额 ${Math.round(member.balance)}`;
  } else {
    reason += "；余额未知";
  }

  // 快过期优先：24h 内 +25，3d 内 +10，7d 内 +3
  if (member.expiresAtMs !== undefined) {
    const days = (member.expiresAtMs - now) / 86_400_000;
    if (days <= 1) { score += 25; reason += "；额度 24h 内到期"; }
    else if (days <= 3) { score += 10; reason += "；额度 3d 内到期"; }
    else if (days <= 7) { score += 3; reason += "；额度 7d 内到期"; }
  }
  // 可候选性与分数分开算：auth 是 -1000 分，但「同模型可用」的 +1000 加成
  // 能把它抬到 0 分，只看分数会把已失效的号选回来（实测反复 401）。
  return { accountId: member.accountId, score, reason, modelMatch: false, eligible: outcome !== "auth" };
}

const MODEL_MATCH_BONUS = 1000;

/** 当前模型是否在该账号的目录里；`modelIds` 未知时按不匹配处理（不猜）。 */
export function supportsModel(member: PoolMember, modelId: string | undefined): boolean {
  return modelId !== undefined && member.modelIds?.includes(modelId) === true;
}

export function rankPool(
  members: readonly PoolMember[],
  now: number = Date.now(),
  currentModelId?: string,
): PoolScore[] {
  const maxBalance = Math.max(0, ...members.map((member) => member.balance ?? 0));
  return members
    .map((member) => {
      const base = scoreMember(member, now, maxBalance);
      if (!supportsModel(member, currentModelId)) return base;
      // 同类型模型优先：命中者整体排在不命中者之前，内部仍按原有打分排序
      return { ...base, score: base.score + MODEL_MATCH_BONUS, reason: `${base.reason}；同模型可用`, modelMatch: true };
    })
    .sort((a, b) => b.score - a.score || a.accountId.localeCompare(b.accountId));
}

/** 选下一个可用账号；`exclude` 是本次已试过的账号（换号时传当前号）。 */
export function pickAccount(
  members: readonly PoolMember[],
  exclude: readonly string[] = [],
  now: number = Date.now(),
  currentModelId?: string,
): PoolScore | undefined {
  const excluded = new Set(exclude);
  const ranked = rankPool(members, now, currentModelId).filter((entry) => !excluded.has(entry.accountId) && entry.eligible);
  return ranked[0];
}

/** 是否有多个账号值得开自动换号。 */
export function autoSwitchWorthwhile(members: readonly PoolMember[]): boolean {
  return members.length > 1;
}
