import type {
  AppConfig,
  EnqueueInput,
  EventRecord,
  RunHandle,
  RunOutcome,
  ScheduledResult,
} from './types.js';
import { shortId } from './identity.js';
import type { Metrics } from './metrics.js';

interface QueueItem {
  input: EnqueueInput;
  seq: number;
  baseLevel: number;
  ticket: boolean;
  enqueuedAt: number;
  resolve: (r: ScheduledResult) => void;
  reject: (e: unknown) => void;
}

interface InflightItem {
  input: EnqueueInput;
  id: string;
  enqueuedAt: number;
  dispatchAt: number;
  queueMs: number;
  level: number;
  ticket: boolean;
  upstreamStatus: number | null;
  bytesIn: number;
  lastByteAt: number | null;
  cancelUpstream: (() => void) | null;
  resolve: (r: ScheduledResult) => void;
}

interface SessionRecord {
  key: string;
  source: string;
  lastSeenAt: number;
  lastFinishReason: string | null;
  completed: number;
  errors: number;
  aborted: number;
  outputTokens: number;
  promptTokens: number;
}

interface ToolWaitRecord {
  since: number;
  rounds: number;
}

export function effectiveLevel(baseLevel: number, enqueuedAt: number, now: number, cfg: AppConfig['scheduler']): number {
  const aged = cfg.agingMs > 0 ? Math.floor(Math.max(0, now - enqueuedAt) / cfg.agingMs) : 0;
  return Math.min(cfg.maxLevel, Math.max(0, baseLevel) + aged);
}

/**
 * 候选排序（返回负数表示 a 先派发）：
 * 1. 有效级别高者优先（初始级别 + 排队老化升级）；
 * 2. 顶层 maxLevel 一律按到达先后 FIFO —— 保证防饥饿；
 * 3. 其余级别短提示词优先（estTokens 小者优先），相同按到达先后。
 */
export function compareQueueOrder(
  a: { baseLevel: number; enqueuedAt: number; estTokens: number; seq: number },
  b: { baseLevel: number; enqueuedAt: number; estTokens: number; seq: number },
  now: number,
  cfg: AppConfig['scheduler'],
): number {
  const ea = effectiveLevel(a.baseLevel, a.enqueuedAt, now, cfg);
  const eb = effectiveLevel(b.baseLevel, b.enqueuedAt, now, cfg);
  if (ea !== eb) return eb - ea;
  if (ea === cfg.maxLevel) return (a.enqueuedAt - b.enqueuedAt) || (a.seq - b.seq);
  if (cfg.shortPromptFirst && a.estTokens !== b.estTokens) return a.estTokens - b.estTokens;
  return (a.enqueuedAt - b.enqueuedAt) || (a.seq - b.seq);
}

export interface QueueSnapshotItem {
  position: number;
  id: string;
  session: string;
  model: string | null;
  estTokens: number;
  baseLevel: number;
  effectiveLevel: number;
  ticket: boolean;
  waitMs: number;
  enqueuedAt: number;
}

export interface RunningSnapshotItem {
  id: string;
  session: string;
  model: string | null;
  stream: boolean;
  estTokens: number;
  ticket: boolean;
  levelAtDispatch: number;
  startedAt: number;
  elapsedMs: number;
  queueMs: number;
  upstreamStatus: number | null;
  bytesIn: number;
  idleMs: number;
}

export interface SessionSnapshot {
  session: string;
  key: string;
  source: string;
  state: string;
  running: number;
  queued: number;
  toolWaiting: boolean;
  toolWaitingMs: number | null;
  toolRounds: number;
  completed: number;
  errors: number;
  aborted: number;
  outputTokens: number;
  promptTokens: number;
  lastFinishReason: string | null;
  lastSeenAt: number;
}

export interface SchedulerSummary {
  concurrency: number;
  running: number;
  queued: number;
  freeSlots: number;
  paused: boolean;
  toolWaitingCount: number;
  levels: {
    maxLevel: number;
    baseLevel: number;
    agingMs: number;
    shortPromptFirst: boolean;
    toolReturnBoost: boolean;
    counts: Array<{ level: number; count: number }>;
  };
  queue: QueueSnapshotItem[];
  runningList: RunningSnapshotItem[];
  sessions: SessionSnapshot[];
  toolWaiting: Array<{ session: string; since: number; waitMs: number; rounds: number }>;
  stats: Record<string, number>;
}

export class Scheduler {
  private readonly queued = new Map<string, QueueItem>();
  private readonly inflight = new Map<string, InflightItem>();
  private readonly runningBySession = new Map<string, number>();
  private readonly sessions = new Map<string, SessionRecord>();
  private readonly toolWaiting = new Map<string, ToolWaitRecord>();
  private readonly events: EventRecord[] = [];
  private readonly listeners = new Set<() => void>();
  private seq = 0;
  private tickTimer: NodeJS.Timeout | null = null;
  private draining = false;

  readonly stats = {
    enqueued: 0,
    dispatched: 0,
    completedOk: 0,
    httpErrors: 0,
    networkErrors: 0,
    aborted: 0,
    queueTimeouts: 0,
    queueCancelled: 0,
    toolWaits: 0,
    toolResumes: 0,
  };

  constructor(private readonly config: AppConfig, private readonly metrics: Metrics) {}

  start(): void {
    if (this.tickTimer) return;
    this.tickTimer = setInterval(() => {
      try { this.tick(); } catch { /* 防定时器异常终止进程 */ }
    }, 250);
    this.tickTimer.unref();
  }

  stop(): void {
    if (this.tickTimer) clearInterval(this.tickTimer);
    this.tickTimer = null;
  }

  onChange(cb: () => void): () => void {
    this.listeners.add(cb);
    return () => this.listeners.delete(cb);
  }

  private notify(): void {
    for (const cb of this.listeners) {
      try { cb(); } catch { /* 监听器异常不影响调度 */ }
    }
  }

  private emit(type: string, detail: Record<string, unknown>): void {
    this.events.push({ ts: Date.now(), type, detail });
    const max = this.config.audit.maxEvents;
    while (this.events.length > max) this.events.shift();
  }

  getEvents(limit = 50): EventRecord[] {
    return this.events.slice(-Math.max(1, Math.min(this.config.audit.maxEvents, limit)));
  }

  private getSession(key: string, source: string): SessionRecord {
    let rec = this.sessions.get(key);
    if (!rec) {
      rec = { key, source, lastSeenAt: Date.now(), lastFinishReason: null, completed: 0, errors: 0, aborted: 0, outputTokens: 0, promptTokens: 0 };
      this.sessions.set(key, rec);
    }
    rec.source = source || rec.source;
    return rec;
  }

  private sortByPriority(items: QueueItem[], now: number): QueueItem[] {
    return items
      .map((it) => ({ it, estTokens: it.input.estTokens }))
      .sort((a, b) => compareQueueOrder(
        { baseLevel: a.it.baseLevel, enqueuedAt: a.it.enqueuedAt, estTokens: a.estTokens, seq: a.it.seq },
        { baseLevel: b.it.baseLevel, enqueuedAt: b.it.enqueuedAt, estTokens: b.estTokens, seq: b.it.seq },
        now,
        this.config.scheduler,
      ))
      .map((x) => x.it);
  }

  enqueue(input: EnqueueInput): { id: string; done: Promise<ScheduledResult> } {
    const now = Date.now();
    this.pruneToolWaiting(now);
    const ses = this.getSession(input.sessionKey, input.sessionSource);
    ses.lastSeenAt = now;

    const tw = this.toolWaiting.get(input.sessionKey);
    if (tw) {
      this.toolWaiting.delete(input.sessionKey);
      this.stats.toolResumes += 1;
      this.emit('tool_resume', { session: shortId(input.sessionKey), toolWaitMs: now - tw.since, rounds: tw.rounds });
    }
    const ticket = !!tw || input.toolReturn === true;
    const baseLevel = ticket && this.config.scheduler.toolReturnBoost
      ? this.config.scheduler.maxLevel
      : Math.min(this.config.scheduler.maxLevel, Math.max(0, input.baseLevel ?? this.config.scheduler.baseLevel));

    const done = new Promise<ScheduledResult>((resolve, reject) => {
      const item: QueueItem = { input, seq: ++this.seq, baseLevel, ticket, enqueuedAt: now, resolve, reject };
      this.queued.set(input.id, item);
    });
    this.stats.enqueued += 1;
    this.emit('enqueue', { id: input.id, session: shortId(input.sessionKey), estTokens: input.estTokens, baseLevel, ticket });
    this.notify();
    this.drain();
    return { id: input.id, done };
  }

  private canDispatchSession(sessionKey: string): boolean {
    const maxPer = this.config.scheduler.maxInflightPerSession;
    if (maxPer <= 0) return true;
    return (this.runningBySession.get(sessionKey) || 0) < maxPer;
  }

  drain(): void {
    if (this.draining) return;
    this.draining = true;
    try {
      const s = this.config.scheduler;
      if (s.pause) return;
      while (this.inflight.size < s.concurrency) {
        const next = this.pickNext();
        if (!next) break;
        this.startItem(next);
      }
    } finally {
      this.draining = false;
    }
  }

  private pickNext(): QueueItem | null {
    const candidates = [...this.queued.values()].filter((it) => this.canDispatchSession(it.input.sessionKey));
    return this.sortByPriority(candidates, Date.now())[0] || null;
  }

  private startItem(q: QueueItem): void {
    this.queued.delete(q.input.id);
    const now = Date.now();
    const queueMs = now - q.enqueuedAt;
    const level = effectiveLevel(q.baseLevel, q.enqueuedAt, now, this.config.scheduler);
    const rec: InflightItem = {
      input: q.input,
      id: q.input.id,
      enqueuedAt: q.enqueuedAt,
      dispatchAt: now,
      queueMs,
      level,
      ticket: q.ticket,
      upstreamStatus: null,
      bytesIn: 0,
      lastByteAt: null,
      cancelUpstream: null,
      resolve: q.resolve,
    };
    this.inflight.set(q.input.id, rec);
    this.runningBySession.set(q.input.sessionKey, (this.runningBySession.get(q.input.sessionKey) || 0) + 1);
    this.stats.dispatched += 1;
    this.metrics.observeQueue(queueMs);

    const handle: RunHandle = {
      id: rec.id,
      queueMs,
      level,
      ticket: rec.ticket,
      setUpstreamStatus: (status) => { rec.upstreamStatus = status; },
      addBytes: (n) => { rec.bytesIn += n; rec.lastByteAt = Date.now(); },
      setCancel: (fn) => { rec.cancelUpstream = fn; },
    };

    this.emit('dispatch', { id: rec.id, session: shortId(q.input.sessionKey), queueMs, level, ticket: rec.ticket });
    this.notify();

    void (async () => {
      let outcome: RunOutcome;
      try {
        outcome = await q.input.run(handle);
      } catch (e) {
        outcome = { ok: false, status: null, finishReason: null, usage: null, error: (e as Error)?.message || String(e) };
      }
      this.finishInflight(rec, outcome);
    })();
  }

  private finishInflight(rec: InflightItem, outcome: RunOutcome): void {
    if (!this.inflight.delete(rec.id)) return;
    const now = Date.now();
    const sk = rec.input.sessionKey;
    const left = Math.max(0, (this.runningBySession.get(sk) || 1) - 1);
    if (left === 0) this.runningBySession.delete(sk); else this.runningBySession.set(sk, left);

    const ses = this.getSession(sk, rec.input.sessionSource);
    ses.lastSeenAt = now;
    ses.lastFinishReason = outcome.finishReason;
    if (outcome.usage) {
      ses.outputTokens += outcome.usage.completionTokens || 0;
      ses.promptTokens += outcome.usage.promptTokens || 0;
      this.metrics.tokensPrompt += outcome.usage.promptTokens || 0;
      this.metrics.tokensCompletion += outcome.usage.completionTokens || 0;
    }
    const runMs = now - rec.dispatchAt;
    if (outcome.aborted) {
      this.stats.aborted += 1;
      this.metrics.clientAborted += 1;
      ses.aborted += 1;
    } else if (outcome.ok && outcome.status != null && outcome.status >= 200 && outcome.status < 300) {
      this.stats.completedOk += 1;
      this.metrics.completedOk += 1;
      ses.completed += 1;
      this.metrics.observeRun(runMs);
    } else if (outcome.status != null && outcome.status >= 400) {
      this.stats.httpErrors += 1;
      this.metrics.upstreamHttpErrors += 1;
      ses.errors += 1;
      this.metrics.observeRun(runMs);
    } else {
      this.stats.networkErrors += 1;
      this.metrics.networkErrors += 1;
      ses.errors += 1;
      this.metrics.observeRun(runMs);
    }

    if (!outcome.aborted && outcome.finishReason === 'tool_calls') {
      const prev = this.toolWaiting.get(sk);
      this.toolWaiting.set(sk, { since: now, rounds: (prev?.rounds || 0) + 1 });
      this.stats.toolWaits += 1;
      this.metrics.toolCalls += 1;
      this.emit('tool_wait', { session: shortId(sk), runMs, note: '上游返回 tool_calls，会话挂起等待本地工具执行，名额立即释放供其他会话' });
    }

    this.emit('complete', {
      id: rec.id,
      session: shortId(sk),
      status: outcome.status,
      finishReason: outcome.finishReason,
      runMs,
      queueMs: rec.queueMs,
      error: outcome.error,
    });

    rec.resolve({ ...outcome, queueMs: rec.queueMs, level: rec.level, ticket: rec.ticket });
    this.notify();
    this.drain();
  }

  cancel(id: string, force = false): 'cancelled_queued' | 'cancelled_running' | 'inflight_protected' | 'not_found' {
    const q = this.queued.get(id);
    if (q) {
      this.queued.delete(id);
      this.stats.queueCancelled += 1;
      this.metrics.queueCancelled += 1;
      const ses = this.getSession(q.input.sessionKey, q.input.sessionSource);
      ses.aborted += 1;
      this.emit('abort', { id, phase: 'queued', session: shortId(q.input.sessionKey) });
      q.reject(Object.assign(new Error('请求在排队中被取消'), { code: 'cancelled', queueMs: Date.now() - q.enqueuedAt }));
      this.notify();
      this.drain();
      return 'cancelled_queued';
    }
    const r = this.inflight.get(id);
    if (r) {
      if (!force) return 'inflight_protected';
      this.emit('abort', { id, phase: 'running', session: shortId(r.input.sessionKey) });
      if (r.cancelUpstream) { try { r.cancelUpstream(); } catch { /* ignore */ } }
      this.notify();
      return 'cancelled_running';
    }
    return 'not_found';
  }

  setPaused(paused: boolean): void {
    this.config.scheduler.pause = paused;
    this.emit(paused ? 'pause' : 'resume', {});
    this.notify();
    if (!paused) this.drain();
  }

  notifyConfigChanged(): void {
    this.emit('config', { concurrency: this.config.scheduler.concurrency, pause: this.config.scheduler.pause });
    this.notify();
    this.drain();
  }

  shutdownInflight(): void {
    for (const rec of this.inflight.values()) {
      if (rec.cancelUpstream) { try { rec.cancelUpstream(); } catch { /* ignore */ } }
    }
  }

  private pruneToolWaiting(now: number): void {
    const keep = this.config.scheduler.toolWaitRememberMs;
    if (keep <= 0) return;
    for (const [k, tw] of this.toolWaiting) {
      if (now - tw.since > keep) this.toolWaiting.delete(k);
    }
  }

  private tick(): void {
    const now = Date.now();
    const maxWait = this.config.scheduler.maxQueueWaitMs;
    let changed = false;
    if (maxWait > 0) {
      for (const q of [...this.queued.values()]) {
        if (now - q.enqueuedAt >= maxWait) {
          this.queued.delete(q.input.id);
          this.stats.queueTimeouts += 1;
          this.metrics.queueTimeouts += 1;
          const ses = this.getSession(q.input.sessionKey, q.input.sessionSource);
          ses.errors += 1;
          this.emit('queue_timeout', { id: q.input.id, session: shortId(q.input.sessionKey), waitMs: now - q.enqueuedAt });
          q.reject(Object.assign(new Error('排队超时'), { code: 'queue_timeout', queueMs: now - q.enqueuedAt }));
          changed = true;
        }
      }
    }
    const before = this.toolWaiting.size;
    this.pruneToolWaiting(now);
    if (this.toolWaiting.size !== before) changed = true;
    if (changed) this.notify();
    this.drain();
  }

  summary(now = Date.now()): SchedulerSummary {
    this.pruneToolWaiting(now);
    const s = this.config.scheduler;
    const ordered = this.sortByPriority([...this.queued.values()], now).map((q) => ({
      q,
      effectiveLevel: effectiveLevel(q.baseLevel, q.enqueuedAt, now, s),
    }));
    const levelMap = new Map<number, number>();
    for (let lv = s.maxLevel; lv >= 0; lv--) levelMap.set(lv, 0);
    for (const o of ordered) levelMap.set(o.effectiveLevel, (levelMap.get(o.effectiveLevel) || 0) + 1);

    const running = [...this.inflight.values()].map((r) => ({
      id: r.id,
      session: shortId(r.input.sessionKey),
      model: r.input.model ?? null,
      stream: !!r.input.stream,
      estTokens: r.input.estTokens,
      ticket: r.ticket,
      levelAtDispatch: r.level,
      startedAt: r.dispatchAt,
      elapsedMs: now - r.dispatchAt,
      queueMs: r.queueMs,
      upstreamStatus: r.upstreamStatus,
      bytesIn: r.bytesIn,
      idleMs: r.lastByteAt != null ? now - r.lastByteAt : now - r.dispatchAt,
    }));

    const queue = ordered.map((o, idx) => ({
      position: idx + 1,
      id: o.q.input.id,
      session: shortId(o.q.input.sessionKey),
      model: o.q.input.model ?? null,
      estTokens: o.q.input.estTokens,
      baseLevel: o.q.baseLevel,
      effectiveLevel: o.effectiveLevel,
      ticket: o.q.ticket,
      waitMs: now - o.q.enqueuedAt,
      enqueuedAt: o.q.enqueuedAt,
    }));

    const queuedCounts = new Map<string, number>();
    for (const q of this.queued.values()) queuedCounts.set(q.input.sessionKey, (queuedCounts.get(q.input.sessionKey) || 0) + 1);

    const sessions = [...this.sessions.values()]
      .map((rec) => {
        const tw = this.toolWaiting.get(rec.key);
        const runningCount = this.runningBySession.get(rec.key) || 0;
        const queuedCount = queuedCounts.get(rec.key) || 0;
        const state = runningCount > 0 ? 'running' : queuedCount > 0 ? 'queued' : tw ? 'tool_waiting' : 'idle';
        return {
          session: shortId(rec.key),
          key: rec.key,
          source: rec.source,
          state,
          running: runningCount,
          queued: queuedCount,
          toolWaiting: !!tw,
          toolWaitingMs: tw ? now - tw.since : null,
          toolRounds: tw ? tw.rounds : 0,
          completed: rec.completed,
          errors: rec.errors,
          aborted: rec.aborted,
          outputTokens: rec.outputTokens,
          promptTokens: rec.promptTokens,
          lastFinishReason: rec.lastFinishReason,
          lastSeenAt: rec.lastSeenAt,
        };
      })
      .sort((a, b) => b.lastSeenAt - a.lastSeenAt);

    return {
      concurrency: s.concurrency,
      running: this.inflight.size,
      queued: this.queued.size,
      freeSlots: Math.max(0, s.concurrency - this.inflight.size),
      paused: s.pause,
      toolWaitingCount: this.toolWaiting.size,
      levels: {
        maxLevel: s.maxLevel,
        baseLevel: s.baseLevel,
        agingMs: s.agingMs,
        shortPromptFirst: s.shortPromptFirst,
        toolReturnBoost: s.toolReturnBoost,
        counts: [...levelMap.entries()].map(([level, count]) => ({ level, count })),
      },
      queue,
      runningList: running,
      sessions,
      toolWaiting: [...this.toolWaiting.entries()].map(([k, tw]) => ({
        session: shortId(k),
        since: tw.since,
        waitMs: now - tw.since,
        rounds: tw.rounds,
      })),
      stats: { ...this.stats },
    };
  }
}
