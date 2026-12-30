export interface UpstreamConfig {
  baseUrl: string;
  apiKey: string;
  apiKeyEnv: string;
  /** 非空字符串 = 强制改写请求 model；null = 原样透传客户端 model */
  model: string | null;
}

export interface SchedulerConfig {
  /** 全局并发上限（热改，≥1） */
  concurrency: number;
  /** 新请求默认初始级别（0..maxLevel，级别越大越优先） */
  baseLevel: number;
  /** 最高级别（顶层按到达先后 FIFO，保证防饥饿） */
  maxLevel: number;
  /** 排队每满这么多毫秒升一级；0 = 关闭老化 */
  agingMs: number;
  /** 同级内短提示词优先（顶层 maxLevel 除外，顶层恒 FIFO） */
  shortPromptFirst: boolean;
  /** 工具调用回来的请求直接进入最高级别 */
  toolReturnBoost: boolean;
  /** 会话「等待工具执行」状态的保留时长（ms），0 = 不过期 */
  toolWaitRememberMs: number;
  /** 单会话在飞上限；0 = 不限 */
  maxInflightPerSession: number;
  /** 排队最长等待 ms（超时返回 503）；0 = 永不超时 */
  maxQueueWaitMs: number;
  /** 暂停派发（只影响新派发，在飞请求照常跑完，不抢占） */
  pause: boolean;
}

export interface BudgetConfig {
  charsPerToken: number;
  calibrate: boolean;
  reserveTokens: number;
  /** 上下文窗口上限（token）；null = 不做窗口拒绝与输出收缩 */
  maxContextTokens: number | null;
  /** 全局输出上限 cap（与 max_tokens/max_completion_tokens 联动）；null = 不限 */
  outputCapTokens: number | null;
}

export interface TimeoutConfig {
  /** 上游空闲超时 ms（收不到任何上游字节即触发）；0 = 禁用 */
  idleTimeoutMs: number;
}

export interface AdminConfig {
  /** 非回环客户端读取状态接口是否要求 adminToken（回环地址始终免令牌） */
  protectStatus: boolean;
}

export interface IdentityConfig {
  headerNames: string[];
  priorityHeader: string;
}

export interface AuditConfig {
  enabled: boolean;
  /** 内存事件环容量 */
  maxEvents: number;
}

export interface AppConfig {
  listenHost: string;
  listenPort: number;
  dataDir: string;
  upstream: UpstreamConfig;
  /** key 名 → 允许的 Bearer key */
  clientKeys: Record<string, string>;
  /** 可选：按 key 名或 key 值指定初始优先级（high/normal/batch/io 或数字级别） */
  clientPriorities: Record<string, string>;
  adminToken: string;
  admin: AdminConfig;
  scheduler: SchedulerConfig;
  budget: BudgetConfig;
  timeouts: TimeoutConfig;
  identity: IdentityConfig;
  audit: AuditConfig;
}

export interface UsageInfo {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  cachedTokens: number;
}

export interface RunOutcome {
  ok: boolean;
  status: number | null;
  finishReason: string | null;
  usage: UsageInfo | null;
  error: string | null;
  aborted?: boolean;
  idleTimeout?: boolean;
}

export interface RunHandle {
  readonly id: string;
  readonly queueMs: number;
  readonly level: number;
  readonly ticket: boolean;
  setUpstreamStatus(status: number): void;
  addBytes(n: number): void;
  setCancel(fn: () => void): void;
}

export interface EnqueueInput {
  id: string;
  sessionKey: string;
  sessionSource: string;
  estTokens: number;
  baseLevel?: number;
  toolReturn?: boolean;
  stream?: boolean;
  model?: string | null;
  run: (handle: RunHandle) => Promise<RunOutcome>;
}

export interface ScheduledResult extends RunOutcome {
  queueMs: number;
  level: number;
  ticket: boolean;
}

export interface EventRecord {
  ts: number;
  type: string;
  detail: Record<string, unknown>;
}

export interface AuditRecord {
  ts: number;
  identity: string;
  priority: string;
  queueMs: number;
  status: number | null;
  upstreamStatus?: number | null;
  finishReason: string | null;
  usage: { prompt: number; completion: number; total: number; cached: number } | null;
  clamp: unknown;
  error: string | null;
}
