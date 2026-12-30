import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Scheduler, effectiveLevel, compareQueueOrder } from '../src/scheduler.js';
import { Metrics } from '../src/metrics.js';
import {
  DEFAULT_CONFIG,
  applyConfigPatch,
  deepClone,
  loadConfig,
  mergeKnown,
  publicConfig,
  resolveBaseLevel,
} from '../src/config.js';
import { resolveUpstreamUrls } from '../src/forward.js';
import type { AppConfig, RunOutcome, RunHandle, ScheduledResult } from '../src/types.js';

function makeCfg(patch: Partial<AppConfig['scheduler']> = {}): AppConfig {
  const c = deepClone(DEFAULT_CONFIG);
  Object.assign(c.scheduler, { concurrency: 1, agingMs: 0, ...patch });
  c.audit.maxEvents = 200;
  return c;
}

function deferredRun(meta: { order: string[]; tag: string; active: { n: number; max: number }; onAbort?: () => void }) {
  let resolveOuter!: (o: RunOutcome) => void;
  const gate = new Promise<RunOutcome>((r) => { resolveOuter = r; });
  let startedResolve!: () => void;
  const started = new Promise<void>((r) => { startedResolve = r; });
  const run = (h: RunHandle): Promise<RunOutcome> => {
    meta.order.push(meta.tag);
    meta.active.n += 1;
    meta.active.max = Math.max(meta.active.max, meta.active.n);
    h.setCancel(() => { meta.onAbort?.(); });
    startedResolve();
    return gate.then((o) => { meta.active.n -= 1; return o; });
  };
  return {
    run,
    started,
    finish(over: Partial<RunOutcome> = {}) {
      resolveOuter({ ok: true, status: 200, finishReason: 'stop', usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15, cachedTokens: 0 }, error: null, ...over });
    },
  };
}

const tick = (ms = 15) => new Promise<void>((r) => setTimeout(r, ms));

test('并发 1：严格串行，一次只放行一个请求', async () => {
  const cfg = makeCfg({ concurrency: 1 });
  const sch = new Scheduler(cfg, new Metrics());
  sch.start();
  const meta = { order: [] as string[], active: { n: 0, max: 0 } };
  const ds = ['A', 'B', 'C', 'D', 'E'].map((tag) => deferredRun({ ...meta, tag }));
  const ps = ds.map((d, i) => sch.enqueue({ id: `q${i}`, sessionKey: `s${i}`, sessionSource: 'header', estTokens: 100 + i, run: d.run }).done);
  await ds[0]!.started;
  await tick();
  assert.deepEqual(meta.order, ['A']);
  assert.equal(sch.summary().running, 1);
  assert.equal(sch.summary().queued, 4);

  for (let i = 0; i < 5; i++) {
    ds[i]!.finish();
    await ps[i];
    if (i + 1 < 5) await ds[i + 1]!.started;
    await tick(5);
  }
  assert.deepEqual(meta.order, ['A', 'B', 'C', 'D', 'E']);
  assert.equal(meta.active.max, 1);
  sch.stop();
});

test('非抢占：高优先级与工具回程都不打断在飞请求', async () => {
  const cfg = makeCfg({ concurrency: 1 });
  const sch = new Scheduler(cfg, new Metrics());
  const meta = { order: [] as string[], active: { n: 0, max: 0 } };
  let abortCalls = 0;
  const dA = deferredRun({ ...meta, tag: 'A', onAbort: () => { abortCalls += 1; } });
  const dB = deferredRun({ ...meta, tag: 'B' });
  const dC = deferredRun({ ...meta, tag: 'C' });

  const pA = sch.enqueue({ id: 'a', sessionKey: 'sa', sessionSource: 'header', estTokens: 900, run: dA.run }).done;
  await dA.started;
  const pB = sch.enqueue({ id: 'b', sessionKey: 'sb', sessionSource: 'header', estTokens: 50, toolReturn: true, run: dB.run }).done;
  const pC = sch.enqueue({ id: 'c', sessionKey: 'sc', sessionSource: 'header', estTokens: 10, run: dC.run }).done;
  await tick();
  assert.deepEqual(meta.order, ['A']);
  assert.equal(abortCalls, 0);
  assert.equal(sch.cancel('a'), 'inflight_protected');
  assert.equal(sch.cancel('nope'), 'not_found');

  // 在飞的同时取消排队里的 c：b 不受影响
  assert.equal(sch.cancel('c'), 'cancelled_queued');
  await assert.rejects(pC, (e: Error & { code?: string }) => e.code === 'cancelled');

  dA.finish();
  await pA;
  await dB.started;
  assert.deepEqual(meta.order, ['A', 'B']);
  dB.finish();
  const rb: ScheduledResult = await pB;
  assert.equal(rb.ticket, true);
  assert.equal(rb.level, cfg.scheduler.maxLevel);
  sch.stop();
});

test('短提示词优先：同级别 estTokens 小者先派发', async () => {
  const cfg = makeCfg({ concurrency: 1, shortPromptFirst: true });
  const sch = new Scheduler(cfg, new Metrics());
  const meta = { order: [] as string[], active: { n: 0, max: 0 } };
  const dF = deferredRun({ ...meta, tag: 'F' });
  const d1 = deferredRun({ ...meta, tag: 'BIG' });
  const d2 = deferredRun({ ...meta, tag: 'SMALL' });
  const d3 = deferredRun({ ...meta, tag: 'MID' });

  const pF = sch.enqueue({ id: 'f', sessionKey: 'sf', sessionSource: 'h', estTokens: 10, run: dF.run }).done;
  await dF.started;
  const p1 = sch.enqueue({ id: '1', sessionKey: 's1', sessionSource: 'h', estTokens: 500, run: d1.run }).done;
  const p2 = sch.enqueue({ id: '2', sessionKey: 's2', sessionSource: 'h', estTokens: 50, run: d2.run }).done;
  const p3 = sch.enqueue({ id: '3', sessionKey: 's3', sessionSource: 'h', estTokens: 200, run: d3.run }).done;

  const predicted = sch.summary().queue.map((q) => q.id);
  assert.deepEqual(predicted, ['2', '3', '1'], 'summary().queue 预测顺序应与短提示词优先一致');

  dF.finish(); await pF; await d2.started;
  d2.finish(); await p2; await d3.started;
  d3.finish(); await p3; await d1.started;
  d1.finish(); await p1;
  assert.deepEqual(meta.order, ['F', 'SMALL', 'MID', 'BIG']);
  sch.stop();
});

test('多级调度与老化防饥饿：有效级别公式 + 顶层 FIFO + 长队不被无限插队', async () => {
  const cfg = makeCfg({ baseLevel: 0, maxLevel: 5, agingMs: 1000, shortPromptFirst: true });
  const s = cfg.scheduler;
  assert.equal(effectiveLevel(0, 10_000, 10_000, s), 0);
  assert.equal(effectiveLevel(0, 10_000, 12_300, s), 2);
  assert.equal(effectiveLevel(0, 10_000, 99_999, s), 5, '老化封顶到 maxLevel');

  // 同处顶层 maxLevel 时，哪怕后来者 prompt 更短也不能插队（FIFO 防饥饿）
  const a = { baseLevel: 5, enqueuedAt: 100, estTokens: 9999, seq: 1 };
  const b = { baseLevel: 5, enqueuedAt: 200, estTokens: 1, seq: 2 };
  assert.ok(compareQueueOrder(a, b, 1000, s) < 0, '顶层同级别必须先到先服务');

  // 真实队列验证：低级别 L0 长任务等在第一，持续来短的高级别 L4 任务；低级别老化升满后不再被新来的顶层后来者插队
  const cfg2 = makeCfg({ concurrency: 1, baseLevel: 0, maxLevel: 5, agingMs: 30, shortPromptFirst: true });
  const sch = new Scheduler(cfg2, new Metrics());
  const meta = { order: [] as string[], active: { n: 0, max: 0 } };
  const dF = deferredRun({ ...meta, tag: 'F' });
  const dOld = deferredRun({ ...meta, tag: 'OLD' });
  const pF = sch.enqueue({ id: 'f', sessionKey: 'sf', sessionSource: 'h', estTokens: 10, run: dF.run }).done;
  await dF.started;
  const pOld = sch.enqueue({ id: 'old', sessionKey: 'sold', sessionSource: 'h', estTokens: 5000, baseLevel: 0, run: dOld.run }).done;
  await tick(180); // 老请求老化超过 5 级 → 到顶 L5，且 enqueuedAt 早于后续所有新请求
  const laterTop: Array<{ finish: () => void; p: Promise<ScheduledResult> }> = [];
  for (let i = 0; i < 3; i++) {
    const d = deferredRun({ ...meta, tag: `TOP${i}` });
    const p = sch.enqueue({ id: `top${i}`, sessionKey: `st${i}`, sessionSource: 'h', estTokens: 5, baseLevel: 5, run: d.run }).done;
    laterTop.push({ finish: () => d.finish(), p });
  }
  dF.finish(); await pF; await dOld.started;
  assert.deepEqual(meta.order, ['F', 'OLD'], '老化升顶的老请求压过后到的同顶层请求');
  dOld.finish(); await pOld;
  for (const t of laterTop) { await tick(5); t.finish(); await t.p; }
  assert.deepEqual(meta.order, ['F', 'OLD', 'TOP0', 'TOP1', 'TOP2']);
  sch.stop();
});

test('工具调用挂起 → 立即异步换手其他会话 → 工具回程顶格优先', async () => {
  const cfg = makeCfg({ concurrency: 1, baseLevel: 2, maxLevel: 5, toolReturnBoost: true });
  const sch = new Scheduler(cfg, new Metrics());
  const meta = { order: [] as string[], active: { n: 0, max: 0 } };

  const dA = deferredRun({ ...meta, tag: 'A_TOOL' });
  const dB = deferredRun({ ...meta, tag: 'B' });
  const dC = deferredRun({ ...meta, tag: 'C' });
  const dA2 = deferredRun({ ...meta, tag: 'A_BACK' });

  const pA = sch.enqueue({ id: 'a1', sessionKey: 'sa', sessionSource: 'h', estTokens: 100, run: dA.run }).done;
  await dA.started;
  const pB = sch.enqueue({ id: 'b1', sessionKey: 'sb', sessionSource: 'h', estTokens: 100, run: dB.run }).done;
  const pC = sch.enqueue({ id: 'c1', sessionKey: 'sc', sessionSource: 'h', estTokens: 100, run: dC.run }).done;

  // A 返回 tool_calls（模拟工具响应已结束的会话）：释放名额，立即让 B 顶上，不阻塞 C/B
  dA.finish({ finishReason: 'tool_calls' });
  await pA;
  await dB.started;
  assert.deepEqual(meta.order, ['A_TOOL', 'B'], '工具等待会话不得占用名额或阻塞其他会话');
  assert.equal(sch.summary().toolWaitingCount, 1);
  const sesA = sch.summary().sessions.find((s) => s.session === 'sa'.slice(0, 8) || s.state === 'tool_waiting');
  assert.equal(sesA?.state, 'tool_waiting');
  assert.equal(sesA?.running, 0);

  // B 在飞时 A 的工具结果回来：A_BACK 拿票顶格，排在 C 前面；但仍不打断 B（非抢占）
  const pA2 = sch.enqueue({ id: 'a2', sessionKey: 'sa', sessionSource: 'h', estTokens: 300, run: dA2.run }).done;
  await tick(10);
  assert.deepEqual(meta.order, ['A_TOOL', 'B'], 'A 回程不打断正在运行的 B');
  assert.equal(sch.summary().toolWaitingCount, 0, '工具结果一回来立即清除 tool_waiting');
  assert.equal(sch.summary().stats.toolResumes, 1);
  assert.deepEqual(sch.summary().queue.map((q) => q.id), ['a2', 'c1']);

  dB.finish(); await pB; await dA2.started;
  assert.deepEqual(meta.order, ['A_TOOL', 'B', 'A_BACK']);
  dA2.finish(); await pA2; await dC.started;
  dC.finish(); await pC;
  assert.deepEqual(meta.order, ['A_TOOL', 'B', 'A_BACK', 'C']);
  sch.stop();
});

test('热改并发：1→3 立即放行；3→1 不杀在飞，跑完自然收缩', async () => {
  const cfg = makeCfg({ concurrency: 1 });
  const sch = new Scheduler(cfg, new Metrics());
  const meta = { order: [] as string[], active: { n: 0, max: 0 } };
  const ds = ['A', 'B', 'C', 'D'].map((tag) => deferredRun({ ...meta, tag }));
  const ps = ds.map((d, i) => sch.enqueue({ id: `r${i}`, sessionKey: `s${i}`, sessionSource: 'h', estTokens: 100, run: d.run }).done);
  await ds[0]!.started;
  assert.equal(sch.summary().running, 1);

  const patchRes = applyConfigPatch(cfg, { scheduler: { concurrency: 3 }, listenPort: 9999 });
  assert.equal(patchRes.ok, true);
  assert.ok(patchRes.rejected.some((r) => r.startsWith('listenPort')));
  sch.notifyConfigChanged();
  await tick(10);
  assert.equal(sch.summary().running, 3, '热改并发 1→3 立即生效');
  assert.deepEqual(meta.order, ['A', 'B', 'C']);

  applyConfigPatch(cfg, { scheduler: { concurrency: 1 } });
  sch.notifyConfigChanged();
  await tick(10);
  assert.equal(sch.summary().running, 3, '调低并发不抢占在飞请求');
  ds[1]!.finish(); await ps[1];
  ds[2]!.finish(); await ps[2];
  await tick(20);
  assert.equal(sch.summary().running, 1, '在飞自然跑完后收缩到新并发上限');
  assert.deepEqual(meta.order, ['A', 'B', 'C']);

  ds[0]!.finish(); await ps[0]; await ds[3]!.started;
  ds[3]!.finish(); await ps[3];
  assert.deepEqual(meta.order, ['A', 'B', 'C', 'D']);
  sch.stop();
});

test('优先级解析、配置脱敏、旧 concurrencyOverride 迁移与 URL 归一化', () => {
  const cfg = makeCfg({ baseLevel: 2, maxLevel: 5 });
  assert.deepEqual(resolveBaseLevel(cfg, { 'x-proxy-priority': 'high' }, 'default', 'k'), { baseLevel: 4, label: 'high' });
  assert.equal(resolveBaseLevel(cfg, { 'x-proxy-priority': 'batch' }, 'default', 'k').baseLevel, 0);
  assert.equal(resolveBaseLevel(cfg, { 'x-proxy-priority': 'io' }, 'default', 'k').baseLevel, 5);
  cfg.clientPriorities = { sub: '1' };
  assert.equal(resolveBaseLevel(cfg, {}, 'sub', 'k').baseLevel, 1);

  cfg.upstream.apiKey = 'super-secret-upstream';
  cfg.clientKeys = { a: 'client-secret-a' };
  cfg.adminToken = 'admin-secret-token';
  const pub = JSON.stringify(publicConfig(cfg));
  assert.ok(!pub.includes('super-secret-upstream'));
  assert.ok(!pub.includes('client-secret-a'));
  assert.ok(!pub.includes('admin-secret-token'));
  assert.ok(pub.includes('***'));

  const migrated = mergeKnown(DEFAULT_CONFIG, { scheduler: { concurrencyOverride: 4, graceHoldMs: 123 }, legacyJunk: true } as unknown);
  assert.equal(migrated.scheduler.concurrency, 4);
  assert.ok(!('concurrencyOverride' in migrated.scheduler));
  assert.ok(!('legacyJunk' in migrated));

  assert.equal(resolveUpstreamUrls('https://api.example.com/v1/').chatUrl, 'https://api.example.com/v1/chat/completions');
  assert.equal(resolveUpstreamUrls('https://api.example.com/v1/chat/completions').chatUrl, 'https://api.example.com/v1/chat/completions');
  assert.equal(resolveUpstreamUrls('https://api.example.com/v1/chat/completions').modelsUrl, 'https://api.example.com/v1/models');
});

test('loadConfig 首跑生成密钥（不打印明文）并正确读回', () => {
  const root = process.env['AIFS_TEST_TMP'] || os.tmpdir();
  fs.mkdirSync(root, { recursive: true });
  const dir = fs.mkdtempSync(path.join(root, 'aifs-cfg-'));
  try {
    const p = path.join(dir, 'config.json');
    const r1 = loadConfig(p);
    assert.equal(r1.generated, true);
    assert.ok(r1.config.adminToken.length >= 16);
    assert.ok(r1.config.clientKeys['default']!.length >= 16);
    const saved = fs.readFileSync(p, 'utf8');
    assert.ok(saved.includes(r1.config.adminToken), '落盘的私有 config 保留真实密钥');

    const r2 = loadConfig(p);
    assert.equal(r2.generated, false);
    assert.equal(r2.config.adminToken, r1.config.adminToken);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
