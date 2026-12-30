import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import type { AddressInfo } from 'node:net';
import type { AppConfig, AuditRecord } from './types.js';
import {
  HOT_SECTIONS,
  RESTART_ONLY_FIELDS,
  applyConfigPatch,
  isPlainObject,
  matchClientKey,
  publicConfig,
  resolveBaseLevel,
  resolveUpstreamKey,
  saveConfigAtomic,
} from './config.js';
import { Metrics, type MetricsSnapshot } from './metrics.js';
import { Scheduler, type SchedulerSummary } from './scheduler.js';
import { executeUpstream, fetchUpstreamModels } from './forward.js';
import { calibrationCpt, checkBudget, estimatePromptTokens, promptChars, updateCalibration, type CalibEntry } from './budget.js';
import { hasToolMessages, isLoopbackIp, resolveIdentity, shortId } from './identity.js';
import type { ClampInfo } from './budget.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MAX_BODY = 32 * 1024 * 1024;

export interface AifsInstance {
  server: http.Server;
  config: AppConfig;
  configPath: string;
  dataDir: string;
  scheduler: Scheduler;
  metrics: Metrics;
  start(): Promise<number>;
  close(waitMs?: number): Promise<void>;
  buildStatus(): StatusSnapshot;
}

export type StatusSnapshot = Record<string, unknown> & {
  ts: number;
  version: string;
  uptimeMs: number;
  scheduler: SchedulerSummary;
  metrics: MetricsSnapshot;
};

function readPkgVersion(): string {
  for (const rel of ['../package.json', '../../package.json']) {
    try {
      const j = JSON.parse(fs.readFileSync(path.join(__dirname, rel), 'utf8')) as { version?: string };
      if (j.version) return j.version;
    } catch { /* try next */ }
  }
  return '0.0.0';
}

function findUiPath(): string | null {
  for (const rel of ['../public/index.html', '../../public/index.html']) {
    const p = path.join(__dirname, rel);
    if (fs.existsSync(p)) return p;
  }
  return null;
}

function sendJson(res: http.ServerResponse, status: number, obj: unknown, headers: Record<string, string> = {}): void {
  if (res.writableEnded || res.destroyed) return;
  const body = JSON.stringify(obj);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(body), ...headers });
  res.end(body);
}

function setCors(res: http.ServerResponse): void {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'authorization,content-type,accept,x-proxy-session,x-aifs-session,x-proxy-priority,x-request-id');
  res.setHeader('Access-Control-Max-Age', '86400');
}

function extractBearer(req: http.IncomingMessage): string | null {
  const h = req.headers.authorization;
  if (!h || typeof h !== 'string') return null;
  const m = h.match(/^Bearer\s+(.+)$/i);
  return m ? m[1]!.trim() : null;
}

function readJsonBody(req: http.IncomingMessage, limit = MAX_BODY): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let len = 0;
    req.on('data', (c: Buffer) => {
      len += c.length;
      if (len > limit) {
        reject(Object.assign(new Error('请求体过大'), { code: 'body_too_large' }));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      try {
        const j = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        if (!isPlainObject(j)) reject(new Error('请求体必须是 JSON 对象'));
        else resolve(j);
      } catch (e) {
        reject(new Error(`JSON 解析失败: ${(e as Error).message}`));
      }
    });
    req.on('error', (e) => reject(e));
  });
}

function memMiB(bytes: number): number {
  return Math.round((bytes / 1048576) * 10) / 10;
}

export async function createAifsServer(opts: { config: AppConfig; configPath: string; dataDir: string; log?: (msg: string) => void }): Promise<AifsInstance> {
  const { config, configPath, dataDir } = opts;
  fs.mkdirSync(dataDir, { recursive: true });
  const log = opts.log || (() => {});
  const version = readPkgVersion();
  const metrics = new Metrics();
  const scheduler = new Scheduler(config, metrics);
  const calibStore = new Map<string, CalibEntry>();
  const auditRing: AuditRecord[] = [];
  const auditFile = path.join(dataDir, 'audit.ndjson');
  const sseClients = new Set<http.ServerResponse>();
  let sseTimer: NodeJS.Timeout | null = null;
  let idSeq = 0;
  let closed = false;
  const upstreamTrack = { lastStatus: null as number | null, lastError: null as string | null, lastContactAt: null as number | null, lastModel: null as string | null, lastMaxContext: null as number | null };

  let auditWriteWarned = false;
  let auditChain: Promise<void> = Promise.resolve();
  function recordAudit(rec: AuditRecord): void {
    auditRing.push(rec);
    if (auditRing.length > 500) auditRing.shift();
    if (config.audit.enabled) {
      const line = JSON.stringify(rec) + '\n';
      auditChain = auditChain
        .then(() => fs.promises.appendFile(auditFile, line, 'utf8'))
        .catch((e: unknown) => {
          if (!auditWriteWarned) {
            auditWriteWarned = true;
            log(`写入审计文件失败（后续写失败不再重复告警）：${auditFile} → ${(e as Error)?.message || String(e)}`);
          }
        });
    }
  }

  function buildStatus(): StatusSnapshot {
    const now = Date.now();
    const mu = process.memoryUsage();
    return {
      ts: now,
      version,
      pid: process.pid,
      node: process.version,
      uptimeMs: now - metrics.startedAt,
      memory: { rssMiB: memMiB(mu.rss), heapUsedMiB: memMiB(mu.heapUsed) },
      upstream: {
        baseUrl: config.upstream.baseUrl,
        modelOverride: config.upstream.model,
        hasApiKey: !!resolveUpstreamKey(config),
        lastStatus: upstreamTrack.lastStatus,
        lastContactAt: upstreamTrack.lastContactAt,
        lastError: upstreamTrack.lastError,
        lastModel: upstreamTrack.lastModel,
      },
      config: publicConfig(config),
      hotSections: HOT_SECTIONS,
      restartOnlyFields: RESTART_ONLY_FIELDS,
      scheduler: scheduler.summary(now),
      metrics: metrics.snapshot(),
      events: scheduler.getEvents(50),
    };
  }

  function buildLegacyState() {
    const s = scheduler.summary();
    const q = { high: [] as unknown[], normal: [] as unknown[], batch: [] as unknown[] };
    for (const item of s.queue) {
      if (item.ticket || item.effectiveLevel > item.baseLevel) q.high.push(item);
      else if (item.effectiveLevel < item.baseLevel) q.batch.push(item);
      else q.normal.push(item);
    }
    return {
      ts: Date.now(),
      version,
      upstream: {
        baseUrl: config.upstream.baseUrl,
        online: upstreamTrack.lastError === null,
        ready: true,
        loaded: true,
        model: config.upstream.model || upstreamTrack.lastModel,
        serving: s.concurrency,
        requested: s.concurrency,
        maxContext: config.budget.maxContextTokens ?? upstreamTrack.lastMaxContext,
        live: { queued: s.queued, running: s.running },
        error: upstreamTrack.lastError,
      },
      scheduler: {
        C: s.concurrency,
        paused: s.paused,
        inflight: s.runningList,
        queue: q,
        sessions: s.sessions,
        toolWaiting: s.toolWaiting,
        stats: s.stats,
      },
      metrics: metrics.snapshot(),
      config: { listenPort: config.listenPort, upstreamBaseUrl: config.upstream.baseUrl, clientKeyNames: Object.keys(config.clientKeys || {}) },
    };
  }

  function pushSseToAll(): void {
    if (sseClients.size === 0) return;
    const payload = `data: ${JSON.stringify(buildStatus())}\n\n`;
    for (const client of sseClients) {
      if (client.writableEnded || client.destroyed) { sseClients.delete(client); continue; }
      try { client.write(payload); } catch { sseClients.delete(client); }
    }
  }

  const unsub = scheduler.onChange(() => {
    if (sseTimer || sseClients.size === 0) return;
    sseTimer = setTimeout(() => { sseTimer = null; pushSseToAll(); }, 150);
    sseTimer.unref();
  });
  const heartbeat = setInterval(() => {
    for (const client of sseClients) {
      if (client.writableEnded || client.destroyed) { sseClients.delete(client); continue; }
      try { client.write(': ping\n\n'); } catch { sseClients.delete(client); }
    }
  }, 5000);
  heartbeat.unref();

  function checkStatusAuth(req: http.IncomingMessage, res: http.ServerResponse): boolean {
    if (!config.admin.protectStatus) return true;
    if (isLoopbackIp(req.socket.remoteAddress)) return true;
    if (config.adminToken && extractBearer(req) === config.adminToken) return true;
    if (!config.adminToken) {
      sendJson(res, 403, { error: { message: '未配置 adminToken，禁止非本机读取状态（可配置 adminToken 或将 admin.protectStatus 设为 false）', code: 'status_protected_no_token' } });
      return false;
    }
    sendJson(res, 401, { error: { message: '需要 adminToken 才能远程读取运行状态', code: 'invalid_admin_token' } });
    return false;
  }

  function checkAdminAuth(req: http.IncomingMessage, res: http.ServerResponse): boolean {
    if (!config.adminToken) {
      sendJson(res, 403, { error: { message: 'adminToken 未配置，管理接口已关闭', code: 'admin_disabled' } });
      return false;
    }
    if (extractBearer(req) !== config.adminToken) {
      sendJson(res, 401, { error: { message: 'adminToken 无效', code: 'invalid_admin_token' } });
      return false;
    }
    return true;
  }

  function modelWindowFields(m: Record<string, unknown>): { ctx: number | null; maxOut: number | null } {
    const numPos = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : null);
    const meta = isPlainObject(m['meta']) ? m['meta'] : {};
    const ctx = numPos(m['context_window']) ?? numPos(meta['n_ctx']) ?? numPos(config.budget.maxContextTokens);
    const maxOut = numPos(m['max_output_tokens']) ?? numPos(config.budget.outputCapTokens) ?? ctx;
    return { ctx, maxOut };
  }

  function enrichModelsBody(rawBody: unknown): unknown {
    if (!isPlainObject(rawBody) || !Array.isArray(rawBody['data'])) return rawBody;
    const data = rawBody['data'].map((item) => {
      if (!isPlainObject(item)) return item;
      const { ctx, maxOut } = modelWindowFields(item);
      const out: Record<string, unknown> = { ...item };
      if (ctx != null && !(typeof out['context_window'] === 'number' && out['context_window'] > 0)) out['context_window'] = ctx;
      if (maxOut != null && !(typeof out['max_output_tokens'] === 'number' && out['max_output_tokens'] > 0)) out['max_output_tokens'] = maxOut;
      return out;
    });
    return { ...rawBody, data };
  }

  function handleModels(req: http.IncomingMessage, res: http.ServerResponse): void {
    setCors(res);
    if (!matchClientKey(config, extractBearer(req))) {
      sendJson(res, 401, { error: { message: 'api key 无效', code: 'invalid_api_key' } });
      return;
    }
    void fetchUpstreamModels(config).then((r) => {
      if (r && r.status >= 200 && r.status < 300) {
        upstreamTrack.lastStatus = r.status;
        upstreamTrack.lastContactAt = Date.now();
        if (isPlainObject(r.body) && Array.isArray(r.body['data'])) {
          for (const item of r.body['data']) {
            if (isPlainObject(item) && typeof item['id'] === 'string' && item['id']) {
              upstreamTrack.lastModel = config.upstream.model || item['id'];
              const { ctx } = modelWindowFields(item);
              if (ctx != null) upstreamTrack.lastMaxContext = ctx;
              break;
            }
          }
        }
        sendJson(res, 200, enrichModelsBody(r.body));
      } else {
        const model = config.upstream.model || upstreamTrack.lastModel || 'aifs-default';
        const fallback: Record<string, unknown> = { id: model, object: 'model', created: Math.floor(Date.now() / 1000), owned_by: 'aifs' };
        const { ctx, maxOut } = modelWindowFields(fallback);
        if (ctx != null) fallback['context_window'] = ctx;
        if (maxOut != null) fallback['max_output_tokens'] = maxOut;
        sendJson(res, 200, { object: 'list', data: [fallback] }, { 'x-aifs-fallback': '1' });
      }
    });
  }

  async function handleChat(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    setCors(res);
    metrics.requestsTotal += 1;
    const bearer = extractBearer(req);
    const keyName = matchClientKey(config, bearer);
    if (!keyName) {
      metrics.authRejected += 1;
      sendJson(res, 401, { error: { message: 'api key 无效', code: 'invalid_api_key' } });
      return;
    }
    let body: Record<string, unknown>;
    try {
      body = await readJsonBody(req);
    } catch (e) {
      sendJson(res, 400, { error: { message: (e as Error).message, code: 'bad_request' } });
      return;
    }
    if (!Array.isArray(body['messages'])) {
      sendJson(res, 400, { error: { message: 'messages 缺失或不是数组', code: 'bad_request' } });
      return;
    }
    const remoteIp = req.socket.remoteAddress || '';
    const identity = resolveIdentity(req.headers, remoteIp, body, config.identity.headerNames);
    const { baseLevel, label: prioLabel } = resolveBaseLevel(config, req.headers, keyName, bearer || '');
    const cpt = calibrationCpt(calibStore, identity.key, config.budget.charsPerToken);
    const est = estimatePromptTokens(body, cpt);
    const budgetChk = checkBudget(est, config.budget.maxContextTokens, config.budget.reserveTokens);
    if (budgetChk.reject) {
      metrics.budgetRejected += 1;
      const sid = shortId(identity.key);
      recordAudit({
        ts: Date.now(), identity: sid, priority: prioLabel, queueMs: 0, status: 400,
        finishReason: null, usage: null, clamp: null, error: 'context_length_exceeded',
      });
      sendJson(res, 400, { error: { message: 'prompt 超出配置的上下文窗口', code: 'context_length_exceeded' } });
      return;
    }

    const id = `r${Date.now().toString(36)}-${++idSeq}-${crypto.randomBytes(3).toString('hex')}`;
    const modelLabel = (config.upstream.model || (typeof body['model'] === 'string' ? body['model'] : null)) as string | null;
    if (typeof body['model'] === 'string') upstreamTrack.lastModel = body['model'];

    res.setHeader('x-aifs-request-id', id);
    res.setHeader('x-aifs-session', shortId(identity.key));

    let clampInfo: ClampInfo | null = null;
    let settled = false;
    let clientGone = false;
    const onClose = () => {
      if (!settled && !res.writableEnded) {
        clientGone = true;
        scheduler.cancel(id, true);
      }
    };
    res.on('close', onClose);

    const { done } = scheduler.enqueue({
      id,
      sessionKey: identity.key,
      sessionSource: identity.source,
      estTokens: est,
      baseLevel,
      toolReturn: hasToolMessages(body),
      stream: body['stream'] === true,
      model: modelLabel,
      run: async (handle) => {
        const outcome = await executeUpstream({
          config,
          body,
          estTokens: est,
          clientHeaders: req.headers,
          res,
          handle,
          proxyHeaders: () => ({
            'x-aifs-request-id': id,
            'x-aifs-session': shortId(identity.key),
            'x-aifs-queue-ms': String(handle.queueMs),
            'x-aifs-level': String(handle.level),
            'x-aifs-ticket': handle.ticket ? '1' : '0',
          }),
          onClamp: (c) => { clampInfo = c; },
        });
        // 客户端主动取消/断开（status 为 null 且 aborted）不刷新上游健康状态，避免面板误报「上游失联」
        if (!(outcome.aborted && outcome.status == null)) {
          upstreamTrack.lastStatus = outcome.status;
          upstreamTrack.lastContactAt = Date.now();
          upstreamTrack.lastError = outcome.error;
        }
        return outcome;
      },
    });

    try {
      const r = await done;
      settled = true;
      res.off('close', onClose);
      if (config.budget.calibrate && r.usage && r.usage.promptTokens) {
        updateCalibration(calibStore, identity.key, promptChars(body), r.usage.promptTokens, true);
      }
      recordAudit({
        ts: Date.now(),
        identity: shortId(identity.key),
        priority: prioLabel,
        queueMs: r.queueMs,
        status: r.status,
        upstreamStatus: r.status,
        finishReason: r.finishReason,
        usage: r.usage ? { prompt: r.usage.promptTokens, completion: r.usage.completionTokens, total: r.usage.totalTokens, cached: r.usage.cachedTokens } : null,
        clamp: clampInfo,
        error: r.error,
      });
    } catch (e) {
      settled = true;
      res.off('close', onClose);
      const err = e as Error & { code?: string; queueMs?: number };
      const isTimeout = err.code === 'queue_timeout';
      const status = 503;
      const code = isTimeout ? 'queue_wait_timeout' : 'request_cancelled';
      if (!clientGone && !res.writableEnded) {
        const extra: Record<string, string> = { 'x-aifs-queue-ms': String(err.queueMs ?? 0) };
        if (isTimeout) extra['retry-after'] = '5';
        sendJson(res, status, { error: { message: isTimeout ? '排队超时，上游持续繁忙' : '请求已被取消', code } }, extra);
      }
      recordAudit({
        ts: Date.now(), identity: shortId(identity.key), priority: prioLabel, queueMs: err.queueMs ?? 0,
        status, finishReason: null, usage: null, clamp: null, error: code,
      });
    }
  }

  async function handleAdminConfig(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    if (!checkAdminAuth(req, res)) return;
    let body: Record<string, unknown>;
    try { body = await readJsonBody(req); } catch (e) {
      sendJson(res, 400, { error: { message: (e as Error).message, code: 'bad_request' } });
      return;
    }
    const persist = body['persist'] === true;
    const patch = isPlainObject(body['config']) ? body['config'] : (() => { const { persist: _p, ...rest } = body; return rest; })();
    const r = applyConfigPatch(config, patch);
    if (!r.ok) {
      sendJson(res, 400, { ...r, ok: false });
      return;
    }
    scheduler.notifyConfigChanged();
    let persisted: boolean | null = null;
    let persistError: string | null = null;
    if (persist) {
      try { saveConfigAtomic(configPath, config); persisted = true; }
      catch (e) { persisted = false; persistError = (e as Error).message; }
    }
    sendJson(res, 200, { ...r, ok: true, persisted, persistError, config: publicConfig(config), scheduler: scheduler.summary() });
  }

  async function handleAdminPause(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    if (!checkAdminAuth(req, res)) return;
    let body: Record<string, unknown> = {};
    try { body = await readJsonBody(req); } catch { /* 允许空体切换 */ }
    const paused = typeof body['paused'] === 'boolean' ? body['paused'] : !config.scheduler.pause;
    scheduler.setPaused(paused);
    sendJson(res, 200, { ok: true, paused });
  }

  async function handleAdminCancel(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    if (!checkAdminAuth(req, res)) return;
    let body: Record<string, unknown>;
    try { body = await readJsonBody(req); } catch (e) {
      sendJson(res, 400, { error: { message: (e as Error).message, code: 'bad_request' } });
      return;
    }
    const id = typeof body['id'] === 'string' ? body['id'] : '';
    if (!id) { sendJson(res, 400, { error: { message: '缺少 id', code: 'bad_request' } }); return; }
    const r = scheduler.cancel(id, body['force'] === true);
    const code = r === 'not_found' ? 404 : r === 'inflight_protected' ? 409 : 200;
    sendJson(res, code, { ok: r === 'cancelled_queued' || r === 'cancelled_running', result: r });
  }

  async function handler(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const u = new URL(req.url || '/', 'http://localhost');
    const pathname = u.pathname;
    const method = req.method || 'GET';

    try {
      if (method === 'OPTIONS') { setCors(res); res.writeHead(204); res.end(); return; }

      if (method === 'GET' && pathname === '/healthz') {
        const s = scheduler.summary();
        sendJson(res, 200, { ok: true, uptimeMs: Date.now() - metrics.startedAt, concurrency: s.concurrency, running: s.running, queued: s.queued, paused: s.paused });
        return;
      }
      if (method === 'GET' && (pathname === '/__ui' || pathname === '/')) {
        if (pathname === '/' && u.searchParams.get('ui') !== '1') {
          // 根路径默认给简洁信息，控制台在 /__ui（同时支持 /?ui=1）
          sendJson(res, 200, { name: 'aifs', version, dashboard: '/__ui', health: '/healthz', status: '/__status' });
          return;
        }
        const p = findUiPath();
        if (!p) { sendJson(res, 500, { error: { message: '找不到 public/index.html', code: 'ui_missing' } }); return; }
        const html = fs.readFileSync(p, 'utf8');
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'content-length': Buffer.byteLength(html) });
        res.end(html);
        return;
      }

      if (method === 'POST' && pathname === '/v1/chat/completions') { await handleChat(req, res); return; }
      if (method === 'GET' && pathname === '/v1/models') { handleModels(req, res); return; }
      if (pathname.startsWith('/v1/')) {
        setCors(res);
        sendJson(res, 501, { error: { message: '仅实现 /v1/chat/completions 与 /v1/models', code: 'not_implemented' } });
        return;
      }

      if (method === 'GET' && (pathname === '/__status' || pathname === '/__proxy/state')) {
        if (!checkStatusAuth(req, res)) return;
        sendJson(res, 200, pathname === '/__status' ? buildStatus() : buildLegacyState());
        return;
      }
      if (method === 'GET' && pathname.startsWith('/__status/')) {
        if (!checkStatusAuth(req, res)) return;
        if (pathname === '/__status/config') {
          sendJson(res, 200, { config: publicConfig(config), hotSections: HOT_SECTIONS, restartOnlyFields: RESTART_ONLY_FIELDS });
          return;
        }
        if (pathname === '/__status/summary') {
          const s = scheduler.summary();
          const m = metrics.snapshot();
          sendJson(res, 200, {
            ts: Date.now(), uptimeMs: m.uptimeMs, concurrency: s.concurrency, running: s.running, freeSlots: s.freeSlots,
            queued: s.queued, paused: s.paused, toolWaitingCount: s.toolWaitingCount,
            rpmCompleted: m.rpmCompleted, queueMsP50: m.queueMs.p50, queueMsP95: m.queueMs.p95,
            levels: s.levels.counts, tokensPrompt: m.tokensPrompt, tokensCompletion: m.tokensCompletion,
          });
          return;
        }
        if (pathname === '/__status/queue') {
          const s = scheduler.summary();
          sendJson(res, 200, { concurrency: s.concurrency, running: s.running, queued: s.queued, levels: s.levels, queue: s.queue });
          return;
        }
        if (pathname === '/__status/running') {
          const s = scheduler.summary();
          sendJson(res, 200, { running: s.running, runningList: s.runningList });
          return;
        }
        if (pathname === '/__status/sessions') {
          const s = scheduler.summary();
          sendJson(res, 200, { sessions: s.sessions, toolWaiting: s.toolWaiting, toolWaitingCount: s.toolWaitingCount });
          return;
        }
        if (pathname === '/__status/metrics') {
          if (u.searchParams.get('format') === 'prometheus') {
            const m = metrics.snapshot();
            const s = scheduler.summary();
            res.writeHead(200, { 'content-type': 'text/plain; version=0.0.4; charset=utf-8' });
            res.end(metrics.prometheus(m, s.running, s.queued, s.toolWaitingCount, s.concurrency));
          } else sendJson(res, 200, metrics.snapshot());
          return;
        }
        if (pathname === '/__status/events') {
          const limit = Number(u.searchParams.get('limit') || 50);
          sendJson(res, 200, { events: scheduler.getEvents(Number.isFinite(limit) ? limit : 50) });
          return;
        }
        if (pathname === '/__status/audit') {
          const raw = Number(u.searchParams.get('limit') || 50);
          const limit = Math.min(200, Math.max(1, Number.isFinite(raw) ? Math.floor(raw) : 50));
          sendJson(res, 200, { count: Math.min(limit, auditRing.length), records: auditRing.slice(-limit).reverse() });
          return;
        }
        if (pathname === '/__status/stream') {
          if (sseClients.size >= 64) { sendJson(res, 503, { error: { message: 'SSE 连接数已达上限 64', code: 'too_many_streams' } }); return; }
          res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache', 'connection': 'keep-alive', 'x-accel-buffering': 'no' });
          res.write(`data: ${JSON.stringify(buildStatus())}\n\n`);
          sseClients.add(res);
          req.on('close', () => { sseClients.delete(res); });
          return;
        }
      }

      if (pathname === '/metrics' && method === 'GET') {
        if (!checkStatusAuth(req, res)) return;
        const m = metrics.snapshot();
        const s = scheduler.summary();
        res.writeHead(200, { 'content-type': 'text/plain; version=0.0.4; charset=utf-8' });
        res.end(metrics.prometheus(m, s.running, s.queued, s.toolWaitingCount, s.concurrency));
        return;
      }

      if (method === 'POST' && pathname === '/__admin/config') { await handleAdminConfig(req, res); return; }
      if (method === 'POST' && pathname === '/__admin/pause') { await handleAdminPause(req, res); return; }
      if (method === 'POST' && pathname === '/__admin/cancel') { await handleAdminCancel(req, res); return; }

      // 旧版兼容入口（老控制台脚本）
      if (method === 'POST' && pathname === '/__proxy/admin') {
        if (!checkAdminAuth(req, res)) return;
        let body: Record<string, unknown>;
        try { body = await readJsonBody(req); } catch (e) {
          sendJson(res, 400, { error: { message: (e as Error).message, code: 'bad_request' } });
          return;
        }
        if (body['action'] === 'pause') {
          scheduler.setPaused(body['paused'] === true);
          sendJson(res, 200, { ok: true, paused: config.scheduler.pause, restartNeeded: [] });
          return;
        }
        if (body['action'] === 'patch') {
          const r = applyConfigPatch(config, body['config'] || {});
          if (!r.ok) { sendJson(res, 400, { error: { message: r.errors.join('; '), code: 'invalid_config' } }); return; }
          scheduler.notifyConfigChanged();
          try { saveConfigAtomic(configPath, config); } catch (e) { log(`写盘失败: ${(e as Error).message}`); }
          sendJson(res, 200, { ok: true, rejected: r.rejected, restartNeeded: [] });
          return;
        }
        sendJson(res, 400, { error: { message: '未知 action', code: 'bad_request' } });
        return;
      }

      sendJson(res, 404, { error: { message: '未找到该路径', code: 'not_found' } });
    } catch (e) {
      log(`请求处理异常 ${pathname}: ${(e as Error)?.message || e}`);
      sendJson(res, 500, { error: { message: '内部错误', code: 'internal_error' } });
    }
  }

  const server = http.createServer((req, res) => { void handler(req, res); });
  server.requestTimeout = 0; // 本地大模型长生成不设 Node 默认 300s 硬超时，空闲由 timeouts.idleTimeoutMs 管

  return {
    server,
    config,
    configPath,
    dataDir,
    scheduler,
    metrics,
    async start(): Promise<number> {
      scheduler.start();
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(config.listenPort, config.listenHost, () => resolve());
      });
      return (server.address() as AddressInfo).port;
    },
    async close(waitMs = 5000): Promise<void> {
      if (closed) return;
      closed = true;
      unsub();
      clearInterval(heartbeat);
      if (sseTimer) clearTimeout(sseTimer);
      scheduler.stop();
      for (const c of sseClients) { try { c.end(); } catch { /* ignore */ } }
      sseClients.clear();
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          scheduler.shutdownInflight();
          server.closeAllConnections();
          resolve();
        }, waitMs);
        timer.unref();
        server.close(() => { clearTimeout(timer); resolve(); });
        server.closeIdleConnections();
      });
      await new Promise<void>((resolve) => {
        const t = setTimeout(resolve, 2000);
        auditChain.then(() => { clearTimeout(t); resolve(); }, () => { clearTimeout(t); resolve(); });
      });
    },
    buildStatus,
  };
}
