import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createAifsServer, type AifsInstance } from '../src/server.js';
import { DEFAULT_CONFIG, deepClone } from '../src/config.js';
import type { AppConfig } from '../src/types.js';
import { startMockUpstream, type MockUpstream } from './mock-upstream.js';

const CLIENT_KEY = 'test-client-key-abcdef123456';
const ADMIN_TOKEN = 'test-admin-token-9876543210';
const UPSTREAM_KEY = 'upstream-secret-key-do-not-leak';

function tmpDir(): string {
  const root = process.env['AIFS_TEST_TMP'] || os.tmpdir();
  fs.mkdirSync(root, { recursive: true });
  return fs.mkdtempSync(path.join(root, 'aifs-srv-'));
}

async function bootProxy(upstreamUrl: string, mutate?: (c: AppConfig) => void) {
  const dir = tmpDir();
  const config = deepClone(DEFAULT_CONFIG);
  config.listenHost = '127.0.0.1';
  config.listenPort = 0;
  config.dataDir = path.join(dir, 'data');
  config.upstream.baseUrl = upstreamUrl;
  config.upstream.apiKey = UPSTREAM_KEY;
  config.clientKeys = { main: CLIENT_KEY };
  config.adminToken = ADMIN_TOKEN;
  config.scheduler.agingMs = 0; // 除专门测老化外默认关闭，保证顺序断言确定
  mutate?.(config);
  const configPath = path.join(dir, 'config.json');
  fs.writeFileSync(configPath, JSON.stringify(config, null, 2), 'utf8');
  fs.mkdirSync(config.dataDir, { recursive: true });
  const inst = await createAifsServer({ config, configPath, dataDir: config.dataDir });
  const port = await inst.start();
  return {
    inst,
    base: `http://127.0.0.1:${port}`,
    config,
    configPath,
    dataDir: config.dataDir,
    async cleanup() {
      await inst.close(200);
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

function chat(base: string, content: string, opts: { key?: string; session?: string; stream?: boolean; headers?: Record<string, string>; extra?: Record<string, unknown>; signal?: AbortSignal } = {}) {
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    authorization: `Bearer ${opts.key || CLIENT_KEY}`,
    ...(opts.headers || {}),
  };
  if (opts.session) headers['x-proxy-session'] = opts.session;
  return fetch(`${base}/v1/chat/completions`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ model: 'client-model-x', messages: [{ role: 'user', content }], stream: opts.stream === true, ...opts.extra }),
    ...(opts.signal ? { signal: opts.signal } : {}),
  });
}

async function waitFor(cond: () => boolean | Promise<boolean>, timeoutMs = 2000, label = 'condition'): Promise<void> {
  const t0 = Date.now();
  for (;;) {
    if (await cond()) return;
    if (Date.now() - t0 > timeoutMs) throw new Error(`等待超时: ${label}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

async function adminPost(base: string, p: string, body: unknown, token: string | null = ADMIN_TOKEN) {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (token !== null) headers['authorization'] = `Bearer ${token}`;
  const r = await fetch(base + p, { method: 'POST', headers, body: JSON.stringify(body) });
  return { status: r.status, body: await r.json() as Record<string, unknown> };
}

test('客户端订阅场景：C=4 发 10 并发零 429，模型透传与强制改写可切换', async () => {
  const mock: MockUpstream = await startMockUpstream({ limit: 4, defaultDelayMs: 90 });
  const p = await bootProxy(mock.url, (c) => { c.scheduler.concurrency = 4; });
  try {
    const results = await Promise.all(Array.from({ length: 10 }, (_, i) =>
      chat(p.base, `DELAY:80 TAG:sub${i}`).then(async (r) => ({ status: r.status, text: await r.text() }))));
    assert.ok(results.every((r) => r.status === 200), `10 个请求都应 200：${JSON.stringify(results.filter((r) => r.status !== 200))}`);
    assert.equal(mock.state.rejected429, 0, '绝不触发订阅套餐并发 429');
    assert.equal(mock.state.maxActive, 4, '并行度应当打满到上限 4');
    assert.ok(results.every((r) => r.text.includes('client-model-x')), '非流式响应透传上游 model 字段');
    assert.equal(mock.state.requests[0]!.model, 'client-model-x', 'upstream.model=null 时透传客户端 model');

    // 热改模型改写（本地单模型引擎模式）与并发数
    const pr = await adminPost(p.base, '/__admin/config', { upstream: { baseUrl: mock.url, apiKey: UPSTREAM_KEY, apiKeyEnv: '', model: 'local-qwen4' }, scheduler: { concurrency: 2 } });
    assert.equal(pr.status, 200);
    assert.equal(pr.body.ok, true);
    const r2 = await chat(p.base, 'TAG:rewrite');
    assert.equal(r2.status, 200);
    assert.equal(mock.state.requests.at(-1)!.model, 'local-qwen4', 'upstream.model 非空时强制改写');
  } finally {
    await p.cleanup();
    await mock.close();
  }
});

test('工具调用异步换手（流式 SSE finish_reason 识别）与工具回程插队 + 非抢占', async () => {
  const mock = await startMockUpstream({ defaultDelayMs: 60 });
  const p = await bootProxy(mock.url, (c) => { c.scheduler.concurrency = 1; });
  try {
    // 1. A 发流式 TOOL 请求
    const rA = await chat(p.base, 'TAG:A MODE:TOOL', { session: 'sess-A', stream: true });
    assert.equal(rA.status, 200);
    assert.equal(rA.headers.get('content-type')?.includes('text/event-stream'), true);
    const txt = await rA.text();
    assert.ok(txt.includes('tool_calls'), 'SSE 流式内容原样透传');

    // 上游已返回 tool_calls，会话应进入 tool_waiting 且名额立刻释放
    await waitFor(() => p.inst.scheduler.summary().toolWaitingCount === 1, 1000, 'A 进入 tool_waiting');

    // 2. B、C 先后排队；此时 A 的 tool 结果还在本地执行（未回来），B 应该立即被派发
    const bP = chat(p.base, 'TAG:B DELAY:120', { session: 'sess-B' });
    await waitFor(() => mock.state.requests.some((r) => r.tag === 'B'), 1000, 'B 在 A 工具等待期间立即异步顶上');
    assert.ok(!mock.state.requests.some((r) => r.tag === 'C'));
    const cP = chat(p.base, 'TAG:C DELAY:20', { session: 'sess-C' });
    await new Promise((r) => setTimeout(r, 40));

    // 3. A 工具执行完毕带着 role:tool 消息回来：会话脱离 tool_waiting 且插队到 C 前面
    const aBackHeaders = { 'content-type': 'application/json', authorization: `Bearer ${CLIENT_KEY}`, 'x-proxy-session': 'sess-A' };
    const aBackP = fetch(`${p.base}/v1/chat/completions`, {
      method: 'POST',
      headers: aBackHeaders,
      body: JSON.stringify({
        model: 'client-model-x',
        messages: [
          { role: 'user', content: 'TAG:A2 查天气' },
          { role: 'assistant', content: null, tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'demo_tool', arguments: '{}' } }] },
          { role: 'tool', tool_call_id: 'call_1', content: 'sunny' },
        ],
      }),
    });

    const [rb, rA2, rc] = await Promise.all([bP, aBackP, cP]);
    assert.equal(rb.status, 200);
    assert.equal(rA2.status, 200);
    assert.equal(rc.status, 200);
    assert.equal(rA2.headers.get('x-aifs-ticket'), '1', '工具回程请求携带 ticket 标记');

    const tags = mock.state.requests.map((r) => r.tag);
    assert.deepEqual(tags, ['A', 'B', 'A2', 'C'], `派发顺序应为 A→B→A2→C（B 不被工具会话阻塞，A 回程插队到 C 前，且不打断 B）：实际 ${tags.join(',')}`);
  } finally {
    await p.cleanup();
    await mock.close();
  }
});

test('断连传导：排队中客户端取消立即出队；在飞客户端断开传导给上游', async () => {
  const mock = await startMockUpstream({ defaultDelayMs: 500 });
  const p = await bootProxy(mock.url, (c) => { c.scheduler.concurrency = 1; });
  try {
    const hold = chat(p.base, 'TAG:HOLD DELAY:400');
    await waitFor(() => p.inst.scheduler.summary().running === 1, 1000, 'HOLD 进入在飞');

    const ctrl = new AbortController();
    const q1 = chat(p.base, 'TAG:Q1', { signal: ctrl.signal }).catch(() => 'aborted');
    await waitFor(() => p.inst.scheduler.summary().queued === 1, 1000, 'Q1 已排队');
    ctrl.abort();
    await q1;
    await waitFor(() => p.inst.scheduler.summary().queued === 0, 1000, 'Q1 取消后出队');
    assert.equal(mock.state.requests.filter((r) => r.tag === 'Q1').length, 0, '被取消的排队请求从未发往上游');

    // 在飞请求客户端断开 → 上游也收到中断
    const ctrl2 = new AbortController();
    const rHold = hold.catch(() => 'done');
    void rHold;
    const rInf = fetch(`${p.base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${CLIENT_KEY}`, 'x-proxy-session': 'inflight-cancel' },
      body: JSON.stringify({ model: 'm', messages: [{ role: 'user', content: 'MODE:HANG TAG:INF' }] }),
      signal: ctrl2.signal,
    }).catch(() => 'client-aborted');
    await waitFor(() => mock.state.requests.some((r) => r.tag === 'INF'), 1000, 'INF 已到达上游');
    ctrl2.abort();
    await rInf;
    await waitFor(() => mock.state.upstreamClientAborts >= 1, 1000, '客户端断连传导中止上游请求');
    await chat(p.base, 'TAG:DRAIN'); // 等待清理
    void hold;
  } finally {
    await p.cleanup();
    await mock.close();
  }
});

test('错误与超时：上游 429 原样透传 Retry-After；连接失败 502；空闲超时 504', async () => {
  const mock = await startMockUpstream({ defaultDelayMs: 30 });
  const p = await bootProxy(mock.url, (c) => { c.timeouts.idleTimeoutMs = 250; });
  try {
    const r429 = await chat(p.base, 'MODE:429 TAG:e429');
    assert.equal(r429.status, 429, '429 状态码必须透传，不得被提前写成 200');
    assert.equal(r429.headers.get('retry-after'), '7');
    const j429 = await r429.json() as { error?: { code?: string } };
    assert.equal(j429.error?.code, 'rate_limit_exceeded');

    const rTimeout = await chat(p.base, 'MODE:HANG TAG:htime');
    assert.equal(rTimeout.status, 504, '上游空闲超时未发头时应返回 504');
    assert.equal((await rTimeout.json() as { error?: { code?: string } }).error?.code, 'upstream_idle_timeout');
  } finally {
    await p.cleanup();
    await mock.close();
  }

  // 连接拒绝 → 502
  const closedMock = await startMockUpstream();
  const deadUrl = closedMock.url;
  await closedMock.close();
  const p2 = await bootProxy(deadUrl);
  try {
    const r502 = await chat(p2.base, 'TAG:dead');
    assert.equal(r502.status, 502);
  } finally {
    await p2.cleanup();
  }
});

test('预算守门与输出收缩：超窗 400 不打上游；max_tokens 自动收缩', async () => {
  const mock = await startMockUpstream();
  const p = await bootProxy(mock.url, (c) => {
    c.budget.maxContextTokens = 200;
    c.budget.reserveTokens = 20;
    c.budget.calibrate = false;
  });
  try {
    const before = mock.state.totalRequests;
    const rBig = await chat(p.base, 'x'.repeat(3000));
    assert.equal(rBig.status, 400);
    assert.equal(mock.state.totalRequests, before, '超窗请求不消耗上游配额');

    const rClamp = await chat(p.base, 'hi there', { extra: { max_tokens: 500, max_completion_tokens: 500 } });
    assert.equal(rClamp.status, 200);
    const rec = mock.state.requests.at(-1)!;
    assert.ok(typeof rec.maxTokens === 'number' && rec.maxTokens > 0 && rec.maxTokens < 200, `max_tokens 应被收缩，实际 ${rec.maxTokens}`);
    assert.equal(rec.maxTokens, rec.mct, 'max_tokens 与 max_completion_tokens 同步收缩');
  } finally {
    await p.cleanup();
    await mock.close();
  }
});

test('鉴权、脱敏、状态接口全集、Prometheus、SSE 实时帧、面板兼容、审计落盘', async () => {
  const mock = await startMockUpstream({ defaultDelayMs: 30 });
  const p = await bootProxy(mock.url);
  try {
    // 鉴权
    assert.equal((await chat(p.base, 'hi', { key: 'wrong-key' })).status, 401);
    assert.equal((await adminPost(p.base, '/__admin/pause', { paused: true }, 'bad-admin')).status, 401);
    assert.equal((await adminPost(p.base, '/__admin/pause', { paused: true }, null)).status, 401);

    // 公开健康检查与离线控制台
    const hz = await fetch(`${p.base}/healthz`);
    assert.equal(hz.status, 200);
    assert.equal((await hz.json() as { ok?: boolean }).ok, true);
    const ui = await fetch(`${p.base}/__ui`);
    assert.equal(ui.status, 200);
    const html = await ui.text();
    assert.ok(html.includes('aifs 调度控制台'));
    assert.ok(!/<script[^>]+src=/i.test(html), '控制台不得引用外部脚本');
    assert.ok(!/<link[^>]+href=["']https?:/i.test(html), '控制台不得引用外部样式/字体');

    // 发一个正常请求后检查全部状态端点与脱敏
    const r = await chat(p.base, 'TAG:audit1');
    assert.equal(r.status, 200);
    await r.text();

    const statusRes = await fetch(`${p.base}/__status`);
    const statusText = await statusRes.text();
    assert.ok(!statusText.includes(UPSTREAM_KEY), '/__status 绝不泄露上游 apiKey');
    assert.ok(!statusText.includes(CLIENT_KEY), '/__status 绝不泄露 clientKey');
    assert.ok(!statusText.includes(ADMIN_TOKEN), '/__status 绝不泄露 adminToken');
    const st = JSON.parse(statusText) as Record<string, unknown>;
    assert.ok(st['config'] && st['scheduler'] && st['metrics']);

    for (const path of [
      '/__status/summary', '/__status/config', '/__status/queue', '/__status/running',
      '/__status/sessions', '/__status/metrics', '/__status/metrics?format=prometheus',
      '/__status/events?limit=10', '/__status/audit?limit=10', '/metrics', '/__proxy/state',
    ]) {
      const res = await fetch(p.base + path);
      assert.equal(res.status, 200, `${path} 应返回 200`);
    }
    const prom = await (await fetch(`${p.base}/metrics`)).text();
    assert.ok(prom.includes('aifs_running') && prom.includes('aifs_concurrency_limit'));

    // 8460 面板 pickState 兼容形状
    const legacy = await (await fetch(`${p.base}/__proxy/state`)).json() as Record<string, unknown>;
    const lsch = legacy['scheduler'] as Record<string, unknown>;
    const lq = lsch['queue'] as Record<string, unknown>;
    assert.ok(Array.isArray(lq['high']) && Array.isArray(lq['normal']) && Array.isArray(lq['batch']));
    assert.ok(Array.isArray(lsch['inflight']));
    assert.equal(typeof lsch['C'], 'number');
    assert.equal(typeof lsch['paused'], 'boolean');
    assert.equal(typeof (legacy['upstream'] as Record<string, Record<string, unknown>>)['live']?.['queued'], 'number');

    // /v1/models 透传时补齐 context_window（兼容 Hermes 等探测 context_window 的客户端），保留上游原始字段
    const modelsRes = await fetch(`${p.base}/v1/models`, { headers: { authorization: `Bearer ${CLIENT_KEY}` } });
    assert.equal(modelsRes.status, 200);
    const modelsBody = await modelsRes.json() as { data: Array<Record<string, unknown>> };
    assert.equal(modelsBody.data[0]!['context_window'], 131072);
    assert.equal(modelsBody.data[0]!['max_output_tokens'], 131072);
    assert.deepEqual(modelsBody.data[0]!['meta'], { n_ctx: 131072 });
    assert.deepEqual(modelsBody.data[0]!['architecture'], { input_modalities: ['text', 'image'], output_modalities: ['text'] });

    const legacyAfterModels = await (await fetch(`${p.base}/__proxy/state`)).json() as { upstream: Record<string, unknown> };
    assert.equal(legacyAfterModels.upstream['model'], 'mock-model-1');
    assert.equal(legacyAfterModels.upstream['maxContext'], 131072);
    assert.equal(legacyAfterModels.upstream['online'], true);

    // 客户端主动取消/断开（如按 ESC）不得把面板 upstream.online 误报为 false
    const abortCtrl = new AbortController();
    const pendingChat = fetch(`${p.base}/v1/chat/completions`, {
      method: 'POST',
      headers: { authorization: `Bearer ${CLIENT_KEY}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'm', messages: [{ role: 'user', content: 'DELAY:600' }] }),
      signal: abortCtrl.signal,
    }).catch(() => null);
    setTimeout(() => abortCtrl.abort(), 50);
    await pendingChat;
    await new Promise((r) => setTimeout(r, 200));
    const legacyAfterAbort = await (await fetch(`${p.base}/__proxy/state`)).json() as { upstream: Record<string, unknown> };
    assert.equal(legacyAfterAbort.upstream['online'], true, '客户端主动断开不应误报上游离线');

    // audit.ndjson 字段兼容
    const auditPath = path.join(p.dataDir, 'audit.ndjson');
    await waitFor(() => fs.existsSync(auditPath) && fs.readFileSync(auditPath, 'utf8').trim().length > 0, 1000, 'audit.ndjson 写入');
    const line = fs.readFileSync(auditPath, 'utf8').trim().split('\n')[0]!;
    const rec = JSON.parse(line) as Record<string, unknown>;
    assert.ok('ts' in rec && 'identity' in rec && 'queueMs' in rec && 'status' in rec);

    // 未实现的 /v1 子路径返回 501
    assert.equal((await fetch(`${p.base}/v1/embeddings`, { method: 'POST', headers: { authorization: `Bearer ${CLIENT_KEY}`, 'content-type': 'application/json' }, body: '{}' })).status, 501);

    // SSE：首帧立即到；后续状态变化能推送新帧
    const sseRes = await fetch(`${p.base}/__status/stream`);
    assert.equal(sseRes.status, 200);
    assert.ok(sseRes.headers.get('content-type')?.includes('text/event-stream'));
    const reader = sseRes.body!.getReader();
    const decoder = new TextDecoder();
    let buf = '';
    const readOneData = async (): Promise<Record<string, unknown>> => {
      for (;;) {
        const idx = buf.indexOf('\n\n');
        if (idx >= 0) {
          const frame = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          const dl = frame.split('\n').find((l) => l.startsWith('data:'));
          if (dl) return JSON.parse(dl.slice(5).trim()) as Record<string, unknown>;
          continue;
        }
        const { done, value } = await reader.read();
        if (done) throw new Error('SSE 意外结束');
        buf += decoder.decode(value, { stream: true });
      }
    };
    const first = await Promise.race([readOneData(), new Promise<never>((_, rej) => setTimeout(() => rej(new Error('SSE 首帧超时')), 2000))]);
    assert.ok(first['scheduler']);
    const pauseP = adminPost(p.base, '/__admin/pause', { paused: true });
    const second = await Promise.race([readOneData(), new Promise<never>((_, rej) => setTimeout(() => rej(new Error('SSE 推送帧超时')), 2000))]);
    assert.equal((second['scheduler'] as Record<string, unknown>)['paused'], true, 'SSE 实时推送到暂停事件');
    await pauseP;
    await reader.cancel();
  } finally {
    await p.cleanup();
    await mock.close();
  }
});

test('暂停、排队取消与非抢占管理接口、热改持久化到 config.json', async () => {
  const mock = await startMockUpstream({ defaultDelayMs: 40 });
  const p = await bootProxy(mock.url);
  try {
    // 暂停
    assert.equal((await adminPost(p.base, '/__admin/pause', { paused: true })).body['paused'], true);
    const pending = chat(p.base, 'TAG:paused1');
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(p.inst.scheduler.summary().running, 0, '暂停时不派发新请求');
    assert.equal(p.inst.scheduler.summary().queued, 1);

    // 非抢占：对在飞/排队管理接口测试
    const qid = p.inst.scheduler.summary().queue[0]!.id;
    const cancelRes = await adminPost(p.base, '/__admin/cancel', { id: qid });
    assert.equal(cancelRes.status, 200);
    assert.equal(cancelRes.body['result'], 'cancelled_queued');
    const rCancelled = await pending;
    assert.equal(rCancelled.status, 503);
    assert.equal(((await rCancelled.json()) as { error?: { code?: string } }).error?.code, 'request_cancelled');

    await adminPost(p.base, '/__admin/pause', { paused: false });
    const runningP = chat(p.base, 'TAG:slow DELAY:300');
    await waitFor(() => p.inst.scheduler.summary().running === 1, 1000);
    const rid = p.inst.scheduler.summary().runningList[0]!.id;
    const prot = await adminPost(p.base, '/__admin/cancel', { id: rid });
    assert.equal(prot.status, 409, '默认非抢占：不允许直接取消在飞请求');
    assert.equal(prot.body['result'], 'inflight_protected');
    assert.equal((await runningP).status, 200, '被保护的在飞请求正常完成');

    // 持久化热改：写入 config.json，且 config 文件里真实密钥完好
    const pr = await adminPost(p.base, '/__admin/config', { scheduler: { concurrency: 3 }, persist: true });
    assert.equal(pr.status, 200);
    assert.equal(pr.body['persisted'], true);
    const disk = JSON.parse(fs.readFileSync(p.configPath, 'utf8')) as AppConfig;
    assert.equal(disk.scheduler.concurrency, 3);
    assert.equal(disk.upstream.apiKey, UPSTREAM_KEY, '私有 config.json 仍保存真实密钥供转发使用');
    assert.equal(disk.adminToken, ADMIN_TOKEN);

    // adminToken 为空时管理接口返回 403
    p.config.adminToken = '';
    assert.equal((await adminPost(p.base, '/__admin/pause', { paused: false })).status, 403);
  } finally {
    await p.cleanup();
    await mock.close();
  }
});

test('审计落盘可靠性：dataDir 不存在时自动创建，close() 立即冲刷串行审计链且顺序与完成顺序一致', async () => {
  const mock = await startMockUpstream({ defaultDelayMs: 5 });
  const dir = tmpDir();
  const freshData = path.join(dir, 'brand-new-parent', 'nested-data');
  const config = deepClone(DEFAULT_CONFIG);
  config.listenHost = '127.0.0.1';
  config.listenPort = 0;
  config.dataDir = freshData;
  config.upstream.baseUrl = mock.url;
  config.clientKeys = { main: CLIENT_KEY };
  config.adminToken = ADMIN_TOKEN;
  const configPath = path.join(dir, 'config.json');
  const inst = await createAifsServer({ config, configPath, dataDir: freshData });
  try {
    assert.ok(fs.existsSync(freshData), 'createAifsServer 必须自动创建不存在的 dataDir');
    const port = await inst.start();
    const base = `http://127.0.0.1:${port}`;
    const rs = await Promise.all([chat(base, '第一笔'), chat(base, '第二笔'), chat(base, '第三笔')]);
    for (const r of rs) { assert.equal(r.status, 200); await r.text(); }
    await inst.close(500);
    const auditFile = path.join(freshData, 'audit.ndjson');
    assert.ok(fs.existsSync(auditFile), 'close() 返回后 audit.ndjson 必须已写完落盘');
    const lines = fs.readFileSync(auditFile, 'utf8').trim().split('\n');
    assert.equal(lines.length, 3, '三笔请求一条审计都不能丢');
    for (const l of lines) {
      const j = JSON.parse(l) as { status: number; ts: number };
      assert.equal(j.status, 200);
      assert.equal(typeof j.ts, 'number');
    }
  } finally {
    await inst.close(200);
    await mock.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
