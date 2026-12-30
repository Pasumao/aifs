import { once } from 'node:events';
import type { IncomingHttpHeaders, ServerResponse } from 'node:http';
import type { AppConfig, RunHandle, RunOutcome, UsageInfo } from './types.js';
import { clampOutput, type ClampInfo } from './budget.js';
import { resolveUpstreamKey } from './config.js';

const FINISH_RE = /"finish_reason"\s*:\s*"(stop|tool_calls|length|content_filter|cancel)"/g;
const TAIL_MAX = 256 * 1024;
const ERROR_BODY_MAX = 1024 * 1024;
const JSON_BUF_MAX = 32 * 1024 * 1024;

const DROP_REQ_HEADERS = new Set([
  'connection', 'keep-alive', 'transfer-encoding', 'upgrade', 'te', 'trailer',
  'proxy-authenticate', 'proxy-authorization', 'host', 'content-length', 'authorization', 'accept-encoding',
]);

const DROP_RES_HEADERS = new Set([
  'connection', 'keep-alive', 'transfer-encoding', 'upgrade', 'content-length', 'content-encoding',
]);

export function resolveUpstreamUrls(baseUrl: string): { chatUrl: string; modelsUrl: string } {
  const trimmed = baseUrl.replace(/\/+$/, '');
  if (trimmed.endsWith('/chat/completions')) {
    return { chatUrl: trimmed, modelsUrl: trimmed.slice(0, -'/chat/completions'.length) + '/models' };
  }
  return { chatUrl: trimmed + '/chat/completions', modelsUrl: trimmed + '/models' };
}

export interface ForwardContext {
  config: AppConfig;
  body: Record<string, unknown>;
  estTokens: number;
  clientHeaders: IncomingHttpHeaders;
  res: ServerResponse;
  handle: RunHandle;
  proxyHeaders: () => Record<string, string>;
  onClamp?: (clamp: ClampInfo) => void;
}

function safeJson(res: ServerResponse, status: number, obj: unknown, extra: Record<string, string> = {}): void {
  if (res.writableEnded || res.destroyed) return;
  const text = JSON.stringify(obj);
  if (!res.headersSent) {
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', ...extra });
  }
  res.end(text);
}

function filterUpstreamResHeaders(headers: Headers): Record<string, string> {
  const out: Record<string, string> = {};
  headers.forEach((v, k) => {
    if (!DROP_RES_HEADERS.has(k.toLowerCase())) out[k] = v;
  });
  return out;
}

function buildUpstreamHeaders(cfg: AppConfig, clientHeaders: IncomingHttpHeaders, bodyStr: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(clientHeaders)) {
    const lk = k.toLowerCase();
    if (DROP_REQ_HEADERS.has(lk) || lk.startsWith('x-aifs-')) continue;
    if (v !== undefined) out[lk] = Array.isArray(v) ? v.join(', ') : String(v);
  }
  out['content-type'] = 'application/json';
  out['content-length'] = String(Buffer.byteLength(bodyStr));
  out['accept-encoding'] = 'identity';
  const key = resolveUpstreamKey(cfg);
  if (key) out['authorization'] = `Bearer ${key}`;
  return out;
}

function parseUsageObject(u: unknown): UsageInfo | null {
  if (!u || typeof u !== 'object') return null;
  const r = u as Record<string, unknown>;
  const comp = Number(r['completion_tokens']) || 0;
  const prompt = Number(r['prompt_tokens']) || 0;
  const total = Number(r['total_tokens']) || prompt + comp;
  const det = r['prompt_tokens_details'] as Record<string, unknown> | undefined;
  const cached = Number(r['cached_tokens'] ?? det?.['cached_tokens']) || 0;
  if (!comp && !prompt) return null;
  return { promptTokens: prompt, completionTokens: comp, totalTokens: total, cachedTokens: cached };
}

function extractUsageFromTail(text: string): UsageInfo | null {
  let last: UsageInfo | null = null;
  for (const line of text.split('\n')) {
    const t = line.trim();
    if (!t.startsWith('data:')) continue;
    const payload = t.slice(5).trim();
    if (!payload || payload === '[DONE]') continue;
    try {
      const j = JSON.parse(payload) as Record<string, unknown>;
      const u = parseUsageObject(j['usage']);
      if (u) last = u;
    } catch { /* 忽略不完整的行 */ }
  }
  return last;
}

async function* readChunks(body: ReadableStream<Uint8Array> | null, onChunk: (n: number) => void): AsyncGenerator<Buffer> {
  if (!body) return;
  const reader = body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value || value.byteLength === 0) continue;
    onChunk(value.byteLength);
    yield Buffer.from(value);
  }
}

export async function executeUpstream(ctx: ForwardContext): Promise<RunOutcome> {
  const { config, res, handle } = ctx;
  const modelOverride = config.upstream.model && config.upstream.model.trim() ? config.upstream.model.trim() : null;
  let body = { ...ctx.body };
  if (modelOverride) body['model'] = modelOverride;
  const clamped = clampOutput(body, ctx.estTokens, config.budget);
  body = clamped.body;
  ctx.onClamp?.(clamped.clamp);

  const controller = new AbortController();
  handle.setCancel(() => controller.abort());

  let clientAborted = false;
  let idleTimeout = false;
  let idleTimer: NodeJS.Timeout | null = null;
  const resetIdle = () => {
    if (idleTimer) clearTimeout(idleTimer);
    const ms = config.timeouts.idleTimeoutMs;
    if (ms > 0) {
      idleTimer = setTimeout(() => { idleTimeout = true; controller.abort(); }, ms);
      idleTimer.unref();
    }
  };
  const onClientClose = () => {
    if (!res.writableEnded) {
      clientAborted = true;
      controller.abort();
    }
  };
  res.on('close', onClientClose);
  const cleanup = () => {
    if (idleTimer) clearTimeout(idleTimer);
    res.off('close', onClientClose);
  };
  const onChunk = (n: number) => { handle.addBytes(n); resetIdle(); };

  const { chatUrl } = resolveUpstreamUrls(config.upstream.baseUrl);
  const bodyStr = JSON.stringify(body);
  resetIdle();

  let upRes: Response;
  try {
    upRes = await fetch(chatUrl, {
      method: 'POST',
      headers: buildUpstreamHeaders(config, ctx.clientHeaders, bodyStr),
      body: bodyStr,
      signal: controller.signal,
      redirect: 'manual',
    });
  } catch (e) {
    cleanup();
    const msg = (e as Error)?.message || String(e);
    if (clientAborted) return { ok: false, status: null, finishReason: null, usage: null, error: '客户端断开', aborted: true };
    if (idleTimeout) {
      safeJson(res, 504, { error: { message: '上游空闲超时', code: 'upstream_idle_timeout' } }, ctx.proxyHeaders());
      return { ok: false, status: 504, finishReason: null, usage: null, error: 'upstream_idle_timeout', idleTimeout: true };
    }
    safeJson(res, 502, { error: { message: `上游连接失败: ${msg}`, code: 'upstream_unavailable' } }, ctx.proxyHeaders());
    return { ok: false, status: 502, finishReason: null, usage: null, error: msg };
  }

  handle.setUpstreamStatus(upRes.status);
  resetIdle();
  const outHeaders = { ...filterUpstreamResHeaders(upRes.headers), ...ctx.proxyHeaders() };

  // 非 2xx（含 429/401/5xx）：完整读完错误体后原样透传状态码、Retry-After 与 body（绝不提前写客户端）
  if (upRes.status < 200 || upRes.status >= 300) {
    try {
      const parts: Buffer[] = [];
      let total = 0;
      for await (const buf of readChunks(upRes.body, onChunk)) {
        if (total >= ERROR_BODY_MAX) continue;
        const piece = total + buf.length > ERROR_BODY_MAX ? buf.subarray(0, ERROR_BODY_MAX - total) : buf;
        parts.push(piece);
        total += piece.length;
      }
      cleanup();
      if (clientAborted) return { ok: false, status: upRes.status, finishReason: null, usage: null, error: '客户端断开', aborted: true };
      const payload = Buffer.concat(parts);
      if (!res.writableEnded && !res.destroyed) {
        if (!res.headersSent) res.writeHead(upRes.status, outHeaders);
        res.end(payload);
      }
      return { ok: false, status: upRes.status, finishReason: null, usage: null, error: `upstream_http_${upRes.status}` };
    } catch (e) {
      cleanup();
      if (!res.writableEnded) { try { res.end(); } catch { /* ignore */ } }
      return { ok: false, status: 502, finishReason: null, usage: null, error: (e as Error)?.message || 'upstream_error', aborted: clientAborted || undefined };
    }
  }

  const ct = (upRes.headers.get('content-type') || '').toLowerCase();
  const isJson = ct.includes('application/json');
  const decoder = new TextDecoder('utf-8');
  let lastFinish: string | null = null;
  let scanCarry = '';
  const jsonChunks: Buffer[] = [];
  let jsonBufLen = 0;
  const tail: Buffer[] = [];
  let tailLen = 0;

  try {
    if (!res.headersSent && !res.writableEnded && !res.destroyed) res.writeHead(upRes.status, outHeaders);
    for await (const buf of readChunks(upRes.body, onChunk)) {
      const piece = decoder.decode(buf, { stream: true });
      const combined = scanCarry + piece;
      FINISH_RE.lastIndex = 0;
      let m: RegExpExecArray | null;
      let last: string | null = null;
      while ((m = FINISH_RE.exec(combined)) !== null) last = m[1]!;
      if (last) lastFinish = last;
      scanCarry = combined.length > 128 ? combined.slice(-128) : combined;

      tail.push(buf);
      tailLen += buf.byteLength;
      while (tailLen > TAIL_MAX && tail.length > 1) {
        const head = tail.shift()!;
        tailLen -= head.length;
      }

      if (isJson && jsonBufLen < JSON_BUF_MAX) { jsonChunks.push(buf); jsonBufLen += buf.byteLength; }
      if (!res.writableEnded && !res.destroyed) {
        if (!res.write(buf)) await once(res, 'drain');
      }
    }
    cleanup();
    if (!res.writableEnded) { try { res.end(); } catch { /* ignore */ } }

    let usage: UsageInfo | null = null;
    if (isJson) {
      try {
        const j = JSON.parse(Buffer.concat(jsonChunks).toString('utf8')) as Record<string, unknown>;
        const choices = j['choices'] as Array<Record<string, unknown>> | undefined;
        if (choices && choices[0] && typeof choices[0]['finish_reason'] === 'string') lastFinish = choices[0]['finish_reason'] as string;
        usage = parseUsageObject(j['usage']);
      } catch { /* 非 JSON 原样透传 */ }
    } else {
      usage = extractUsageFromTail(Buffer.concat(tail).toString('utf8'));
    }
    return { ok: true, status: upRes.status, finishReason: lastFinish, usage, error: null };
  } catch (e) {
    cleanup();
    if (clientAborted) {
      if (!res.writableEnded) { try { res.destroy(); } catch { /* ignore */ } }
      return { ok: false, status: null, finishReason: null, usage: null, error: '客户端断开', aborted: true };
    }
    if (!res.writableEnded) { try { res.end(); } catch { /* ignore */ } }
    return {
      ok: false,
      status: idleTimeout ? 504 : 502,
      finishReason: lastFinish,
      usage: null,
      error: idleTimeout ? '上游空闲超时' : ((e as Error)?.message || '上游流读取失败'),
      idleTimeout: idleTimeout || undefined,
    };
  }
}

export async function fetchUpstreamModels(cfg: AppConfig, timeoutMs = 8000): Promise<{ status: number; body: unknown } | null> {
  const { modelsUrl } = resolveUpstreamUrls(cfg.upstream.baseUrl);
  const headers: Record<string, string> = { accept: 'application/json' };
  const key = resolveUpstreamKey(cfg);
  if (key) headers['authorization'] = `Bearer ${key}`;
  const controller = new AbortController();
  const t = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const r = await fetch(modelsUrl, { method: 'GET', headers, signal: controller.signal, redirect: 'manual' });
    const j = await r.json();
    return { status: r.status, body: j };
  } catch {
    return null;
  } finally {
    clearTimeout(t);
  }
}
