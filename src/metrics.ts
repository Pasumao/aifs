class SampleRing {
  private buf: number[] = [];
  constructor(private readonly cap: number) {}
  push(v: number): void {
    if (this.buf.length >= this.cap) this.buf.shift();
    this.buf.push(v);
  }
  stats(): { count: number; avg: number; p50: number; p95: number; max: number } {
    if (this.buf.length === 0) return { count: 0, avg: 0, p50: 0, p95: 0, max: 0 };
    const s = [...this.buf].sort((a, b) => a - b);
    const sum = s.reduce((a, b) => a + b, 0);
    const q = (p: number) => s[Math.min(s.length - 1, Math.floor(p * (s.length - 1)))]!;
    return {
      count: s.length,
      avg: Math.round(sum / s.length),
      p50: q(0.5),
      p95: q(0.95),
      max: s[s.length - 1]!,
    };
  }
}

export interface MetricsSnapshot {
  uptimeMs: number;
  requestsTotal: number;
  completedOk: number;
  upstreamHttpErrors: number;
  networkErrors: number;
  clientAborted: number;
  queueTimeouts: number;
  queueCancelled: number;
  budgetRejected: number;
  authRejected: number;
  toolCalls: number;
  tokensPrompt: number;
  tokensCompletion: number;
  rpmCompleted: number;
  queueMs: ReturnType<SampleRing['stats']>;
  runMs: ReturnType<SampleRing['stats']>;
}

export class Metrics {
  readonly startedAt = Date.now();
  requestsTotal = 0;
  completedOk = 0;
  upstreamHttpErrors = 0;
  networkErrors = 0;
  clientAborted = 0;
  queueTimeouts = 0;
  queueCancelled = 0;
  budgetRejected = 0;
  authRejected = 0;
  toolCalls = 0;
  tokensPrompt = 0;
  tokensCompletion = 0;
  private queueRing = new SampleRing(1000);
  private runRing = new SampleRing(1000);
  private completionTimes: number[] = [];

  observeQueue(ms: number): void { this.queueRing.push(ms); }
  observeRun(ms: number): void {
    this.runRing.push(ms);
    const now = Date.now();
    this.completionTimes.push(now);
    this.prune(now);
  }
  private prune(now: number): void {
    const cut = now - 60000;
    while (this.completionTimes.length && this.completionTimes[0]! < cut) this.completionTimes.shift();
  }
  snapshot(): MetricsSnapshot {
    const now = Date.now();
    this.prune(now);
    return {
      uptimeMs: now - this.startedAt,
      requestsTotal: this.requestsTotal,
      completedOk: this.completedOk,
      upstreamHttpErrors: this.upstreamHttpErrors,
      networkErrors: this.networkErrors,
      clientAborted: this.clientAborted,
      queueTimeouts: this.queueTimeouts,
      queueCancelled: this.queueCancelled,
      budgetRejected: this.budgetRejected,
      authRejected: this.authRejected,
      toolCalls: this.toolCalls,
      tokensPrompt: this.tokensPrompt,
      tokensCompletion: this.tokensCompletion,
      rpmCompleted: this.completionTimes.length,
      queueMs: this.queueRing.stats(),
      runMs: this.runRing.stats(),
    };
  }
  prometheus(s: MetricsSnapshot, running: number, queued: number, toolWaiting: number, concurrency: number): string {
    const lines: string[] = [];
    const g = (name: string, help: string, val: number) => {
      lines.push(`# HELP aifs_${name} ${help}`, `# TYPE aifs_${name} gauge`, `aifs_${name} ${val}`);
    };
    const c = (name: string, help: string, val: number) => {
      lines.push(`# HELP aifs_${name} ${help}`, `# TYPE aifs_${name} counter`, `aifs_${name}_total ${val}`);
    };
    g('running', 'Current inflight upstream requests', running);
    g('queued', 'Current queued requests', queued);
    g('tool_waiting_sessions', 'Sessions currently waiting for local tool execution', toolWaiting);
    g('concurrency_limit', 'Configured max upstream concurrency', concurrency);
    g('uptime_ms', 'Process uptime in milliseconds', s.uptimeMs);
    c('requests', 'Total chat requests received', s.requestsTotal);
    c('completed_ok', 'Upstream 2xx completions', s.completedOk);
    c('upstream_http_errors', 'Upstream 4xx/5xx responses', s.upstreamHttpErrors);
    c('network_errors', 'Upstream network/timeout errors', s.networkErrors);
    c('client_aborted', 'Requests aborted by downstream client', s.clientAborted);
    c('queue_timeouts', 'Requests timed out in queue', s.queueTimeouts);
    c('queue_cancelled', 'Queued requests cancelled', s.queueCancelled);
    c('budget_rejected', 'Requests rejected by context budget', s.budgetRejected);
    c('tokens_prompt', 'Prompt tokens observed', s.tokensPrompt);
    c('tokens_completion', 'Completion tokens observed', s.tokensCompletion);
    g('queue_ms_p50', 'Queue wait p50 (ms, sliding window)', s.queueMs.p50);
    g('queue_ms_p95', 'Queue wait p95 (ms, sliding window)', s.queueMs.p95);
    g('run_ms_p50', 'Upstream run p50 (ms, sliding window)', s.runMs.p50);
    g('run_ms_p95', 'Upstream run p95 (ms, sliding window)', s.runMs.p95);
    return lines.join('\n') + '\n';
  }
}
