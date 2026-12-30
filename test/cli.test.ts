import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import { parseCliArgs, parseClientKeys } from '../src/cli-options.js';
import { DEFAULT_CONFIG, deepClone, mergeRuntimePatch } from '../src/config.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLI_PATH = path.resolve(__dirname, '../../dist/cli.js');

function tmpDir(): string {
  const root = process.env['AIFS_TEST_TMP'] || os.tmpdir();
  fs.mkdirSync(root, { recursive: true });
  return fs.mkdtempSync(path.join(root, 'aifs-cli-'));
}

function cleanEnv(dir: string, extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const home = path.join(dir, 'fake-home');
  fs.mkdirSync(home, { recursive: true });
  return {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    XDG_CONFIG_HOME: path.join(home, '.config'),
    ...extra,
  };
}

test('parseCliArgs：长参/短参/等号/布尔开关/别名/none', () => {
  const r = parseCliArgs([
    '-p', '9100',
    '--concurrency=4',
    '-u', 'http://127.0.0.1:8081/v1',
    '-m', 'my-model',
    '--no-short-prompt-first',
    '--tool-return-boost', 'false',
    '--audit=0',
    '--max-context', 'none',
    '--max-output=0',
    '--base-level', '3',
  ], {});
  assert.deepEqual(r.errors, []);
  assert.equal(r.cliPatch['listenPort'], 9100);
  assert.equal((r.cliPatch['scheduler'] as Record<string, unknown>)['concurrency'], 4);
  assert.equal((r.cliPatch['upstream'] as Record<string, unknown>)['baseUrl'], 'http://127.0.0.1:8081/v1');
  assert.equal((r.cliPatch['upstream'] as Record<string, unknown>)['model'], 'my-model');
  assert.equal((r.cliPatch['scheduler'] as Record<string, unknown>)['shortPromptFirst'], false);
  assert.equal((r.cliPatch['scheduler'] as Record<string, unknown>)['toolReturnBoost'], false);
  assert.equal((r.cliPatch['audit'] as Record<string, unknown>)['enabled'], false);
  assert.equal((r.cliPatch['budget'] as Record<string, unknown>)['maxContextTokens'], null);
  assert.equal((r.cliPatch['budget'] as Record<string, unknown>)['outputCapTokens'], null);
  assert.equal((r.cliPatch['scheduler'] as Record<string, unknown>)['baseLevel'], 3);

  const mNone = parseCliArgs(['--model', 'none', '-V'], {});
  assert.equal(mNone.version, true);
  assert.equal((mNone.cliPatch['upstream'] as Record<string, unknown>)['model'], null);
});

test('parseCliArgs：缺值不吞下一个选项、负数支持、未知参数与敏感值不回显', () => {
  const missing = parseCliArgs(['--port', '--concurrency', '5', '--config', '--model', 'm1'], {});
  assert.ok(missing.errors.some((e) => e.includes('--port 缺少参数值')));
  assert.ok(missing.errors.some((e) => e.includes('--config 需要')));
  assert.equal((missing.cliPatch['scheduler'] as Record<string, unknown>)['concurrency'], 5);
  assert.equal((missing.cliPatch['upstream'] as Record<string, unknown>)['model'], 'm1');

  const neg = parseCliArgs(['--aging', '-500'], {});
  assert.deepEqual(neg.errors, []);
  assert.equal((neg.cliPatch['scheduler'] as Record<string, unknown>)['agingMs'], -500);

  const SECRET = 'sk-super-private-secret-987654321';
  const err = parseCliArgs(['--api-key', '--client-key', '--concurrency', 'not-a-number', SECRET], {});
  assert.ok(err.errors.length >= 3);
  assert.ok(!err.errors.join('\n').includes(SECRET), '错误文本绝不能回显可能传入的密钥');

  const unknown = parseCliArgs(['--porrt=1234'], {});
  assert.equal(unknown.errors.length, 1);
  assert.ok(unknown.errors[0]!.includes('--porrt'));
});

test('parseCliArgs 环境变量解析与 CLI 分离', () => {
  const r = parseCliArgs(['--port', '9000'], {
    AIFS_PORT: '7777',
    AIFS_CONCURRENCY: '6',
    AIFS_UPSTREAM: 'http://127.0.0.1:9999/v1',
    AIFS_CLIENT_KEY: 'alice=ka, bob=kb',
    AIFS_API_KEY: 'env-secret',
  });
  assert.deepEqual(r.errors, []);
  assert.equal(r.envPatch['listenPort'], 7777);
  assert.equal((r.envPatch['scheduler'] as Record<string, unknown>)['concurrency'], 6);
  assert.deepEqual(r.envPatch['clientKeys'], { alice: 'ka', bob: 'kb' });
  assert.equal(r.cliPatch['listenPort'], 9000);

  const bad = parseCliArgs([], { AIFS_PORT: 'abc' });
  assert.equal(bad.errors.length, 1);
  assert.ok(bad.errors[0]!.includes('AIFS_PORT'));
});

test('parseClientKeys：命名/裸 key/逗号/重复覆盖', () => {
  const r = parseClientKeys(['alice=k1, bob=k2', 'bareKey999', 'alice=k3']);
  assert.equal(r['alice'], 'k3');
  assert.equal(r['bob'], 'k2');
  assert.equal(r['cli3'], 'bareKey999');
  assert.equal(Object.keys(r).length, 3);
});

test('mergeRuntimePatch：允许改监听端口/地址/dataDir，合并 clientKeys 并剔除空值，校验失败不污染原配置', () => {
  const cfg = deepClone(DEFAULT_CONFIG);
  cfg.clientKeys = { keep: 'k-keep', drop: 'k-drop' };
  cfg.listenPort = 8082;
  const ok = mergeRuntimePatch(cfg, {
    listenPort: 0,
    listenHost: '0.0.0.0',
    dataDir: '/tmp/aifs-cli-dd',
    clientKeys: { drop: '', added: 'k-added' },
    scheduler: { concurrency: 7 },
  });
  assert.deepEqual(ok.errors, []);
  assert.equal(cfg.listenPort, 0);
  assert.equal(cfg.listenHost, '0.0.0.0');
  assert.deepEqual(cfg.clientKeys, { keep: 'k-keep', added: 'k-added' });
  assert.equal(cfg.scheduler.concurrency, 7);

  const snapshot = JSON.stringify(cfg);
  const bad = mergeRuntimePatch(cfg, { listenPort: 1234, upstream: { baseUrl: 'not-a-url' } });
  assert.equal(bad.ok, false);
  assert.ok(bad.errors.length > 0);
  assert.equal(JSON.stringify(cfg), snapshot, '校验失败绝不能部分写入原配置');
});

function runCli(args: string[], opts: { cwd: string; env?: NodeJS.ProcessEnv }): { code: number | null; stdout: string; stderr: string } {
  const r = spawnSync(process.execPath, [CLI_PATH, ...args], {
    cwd: opts.cwd,
    env: opts.env || cleanEnv(opts.cwd),
    encoding: 'utf8',
    timeout: 15000,
  });
  return { code: r.status, stdout: r.stdout || '', stderr: r.stderr || '' };
}

test('子进程 --version / --help / 错误退出码 1', () => {
  const dir = tmpDir();
  const v = runCli(['--version'], { cwd: dir });
  assert.equal(v.code, 0);
  const pkgVersion = (JSON.parse(fs.readFileSync(path.resolve(__dirname, '../../package.json'), 'utf8')) as { version: string }).version;
  assert.equal(v.stdout.trim(), pkgVersion);

  const h = runCli(['-h'], { cwd: dir });
  assert.equal(h.code, 0);
  assert.ok(h.stdout.includes('npx @pasumao/aifs'));
  assert.ok(h.stdout.includes('--concurrency'));

  const bad = runCli(['--concurrency', 'abc'], { cwd: dir });
  assert.equal(bad.code, 1);
  assert.ok(bad.stderr.includes('参数错误'));
});

test('子进程 --print-config：纯 JSON 输出、密钥全脱敏且明文不出现在 stdout/stderr、零落盘', () => {
  const dir = tmpDir();
  const UP_SECRET = 'up-secret-print-11111111';
  const CK_SECRET = 'ck-secret-print-22222222';
  const ADM_SECRET = 'adm-secret-print-33333333';
  const r = runCli([
    '--print-config', '--port', '19191', '--concurrency', '4',
    '--api-key', UP_SECRET, '--client-key', `alice=${CK_SECRET}`, '--admin-token', ADM_SECRET,
  ], { cwd: dir });
  assert.equal(r.code, 0, r.stderr);
  assert.ok(!r.stdout.includes(UP_SECRET) && !r.stderr.includes(UP_SECRET), '上游 key 明文不得出现在输出');
  assert.ok(!r.stdout.includes(CK_SECRET) && !r.stderr.includes(CK_SECRET), 'client key 明文不得出现在输出');
  assert.ok(!r.stdout.includes(ADM_SECRET) && !r.stderr.includes(ADM_SECRET), 'admin token 明文不得出现在输出');
  const j = JSON.parse(r.stdout) as Record<string, unknown>;
  assert.equal(j['listenPort'], 19191);
  assert.equal(j['adminToken'], '***');
  assert.equal((j['clientKeys'] as Record<string, string>)['alice'], '***');
  assert.equal(((j['upstream'] as Record<string, unknown>)['apiKey']), '***');
  assert.equal(((j['scheduler'] as Record<string, unknown>)['concurrency']), 4);

  // 未传 client-key 时也只输出 JSON、不写任何文件
  const r2 = runCli(['--print-config'], { cwd: dir });
  assert.equal(r2.code, 0, r2.stderr);
  const j2 = JSON.parse(r2.stdout) as Record<string, unknown>;
  assert.equal(j2['adminToken'], '***');
  assert.ok(!fs.existsSync(path.join(dir, 'config.json')));
  const allFiles: string[] = [];
  const walk = (d: string) => {
    for (const f of fs.readdirSync(d, { withFileTypes: true })) {
      if (f.isDirectory()) walk(path.join(d, f.name));
      else allFiles.push(path.join(d, f.name));
    }
  };
  walk(dir);
  assert.deepEqual(allFiles, [], 'print-config 不应在磁盘上生成任何文件');
});

async function startRecordingUpstream(): Promise<{ url: string; authHeaders: string[]; close: () => Promise<void> }> {
  const authHeaders: string[] = [];
  const server = http.createServer(async (req, res) => {
    let buf = '';
    for await (const c of req) buf += c;
    authHeaders.push(String(req.headers['authorization'] || ''));
    const body = JSON.parse(buf || '{}') as { model?: string };
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      id: 'cli1', object: 'chat.completion', model: body.model,
      choices: [{ index: 0, message: { role: 'assistant', content: 'CLI_OK' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 },
    }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}/v1`,
    authHeaders,
    close: () => new Promise<void>((resolve) => { server.close(() => resolve()); server.closeAllConnections(); }),
  };
}

function stopChild(child: ChildProcess): Promise<number | null> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
      resolve(null);
    }, 8000);
    child.once('close', (code) => { clearTimeout(timer); resolve(code); });
    child.kill('SIGTERM');
  });
}

test('子进程纯内存启动：CLI 参数生效、真实转发成功、不落 config.json、不打印明文密钥、关闭干净', async () => {
  const dir = tmpDir();
  const up = await startRecordingUpstream();
  const UP_KEY = 'cli-upstream-secret-aaaa1111';
  const CK_KEY = 'cli-client-secret-bbbb2222';
  let child: ChildProcess | null = null;
  try {
    child = spawn(process.execPath, [
      CLI_PATH,
      '--port', '0',
      '--upstream', up.url,
      '--concurrency', '3',
      '--api-key', UP_KEY,
      '--client-key', `main=${CK_KEY}`,
      '--no-short-prompt-first',
    ], { cwd: dir, env: cleanEnv(dir), stdio: ['ignore', 'pipe', 'pipe'] });

    let out = '';
    let err = '';
    child.stdout!.on('data', (d) => { out += String(d); });
    child.stderr!.on('data', (d) => { err += String(d); });

    const port = await new Promise<number>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`等待监听超时，out=${out} err=${err}`)), 10000);
      const check = () => {
        const m = out.match(/监听 http:\/\/127\.0\.0\.1:(\d+)/);
        if (m) { clearTimeout(timer); resolve(Number(m[1])); }
      };
      child!.stdout!.on('data', check);
      child!.once('exit', (c) => { clearTimeout(timer); reject(new Error(`子进程提前退出 code=${c} err=${err}`)); });
    });

    assert.ok(!out.includes(UP_KEY) && !err.includes(UP_KEY), 'stdout/stderr 不得包含上游密钥明文');
    assert.ok(!out.includes(CK_KEY) && !err.includes(CK_KEY), 'stdout/stderr 不得包含客户端密钥明文');
    assert.ok(!fs.existsSync(path.join(dir, 'config.json')), '纯内存模式不得在 cwd 生成 config.json');
    assert.ok(!fs.existsSync(path.join(dir, 'fake-home', '.config', 'aifs', 'config.json')));

    const hz = await fetch(`http://127.0.0.1:${port}/healthz`);
    assert.equal(hz.status, 200);
    const st = await (await fetch(`http://127.0.0.1:${port}/__status`)).json() as Record<string, unknown>;
    assert.equal(((st['config'] as Record<string, unknown>)['scheduler'] as Record<string, unknown>)['concurrency'], 3);
    assert.equal(((st['config'] as Record<string, unknown>)['scheduler'] as Record<string, unknown>)['shortPromptFirst'], false);
    assert.equal((st['upstream'] as Record<string, unknown>)['baseUrl'], up.url);

    const resp = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${CK_KEY}` },
      body: JSON.stringify({ model: 'cli-test-model', messages: [{ role: 'user', content: 'hi' }], max_tokens: 32 }),
    });
    assert.equal(resp.status, 200);
    const body = await resp.json() as { choices: Array<{ message: { content: string } }> };
    assert.equal(body.choices[0]!.message.content, 'CLI_OK');
    assert.deepEqual(up.authHeaders, [`Bearer ${UP_KEY}`], '上游应收到 --api-key 传入的 Authorization');

    const defAudit = path.join(dir, 'fake-home', '.config', 'aifs', 'data', 'audit.ndjson');
    const dl = Date.now() + 3000;
    while (!fs.existsSync(defAudit) && Date.now() < dl) await new Promise((r) => setTimeout(r, 20));
    assert.ok(fs.existsSync(defAudit), '纯内存默认 dataDir 应自动创建并落盘 audit.ndjson');
    const code = await stopChild(child);
    if (process.platform !== 'win32') assert.equal(code, 0, '非 Windows 平台 SIGTERM 优雅退出码应为 0');
    child = null;
  } finally {
    if (child) await stopChild(child);
    await up.close();
  }
});

test('子进程纯内存指定全新 --data-dir 且已传 --client-key：自动建目录并落盘审计', async () => {
  const dir = tmpDir();
  const up = await startRecordingUpstream();
  const CK_KEY = 'cli-client-secret-fresh-audit-1';
  const dataDir = path.join(dir, 'not-yet-created', 'nested-audit');
  let child: ChildProcess | null = null;
  try {
    child = spawn(process.execPath, [
      CLI_PATH, '--port', '0', '--upstream', up.url,
      '--client-key', `main=${CK_KEY}`, '--data-dir', dataDir,
    ], { cwd: dir, env: cleanEnv(dir), stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    child.stdout!.on('data', (d) => { out += String(d); });
    const port = await new Promise<number>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`等待监听超时 out=${out}`)), 10000);
      child!.stdout!.on('data', () => {
        const m = out.match(/监听 http:\/\/127\.0\.0\.1:(\d+)/);
        if (m) { clearTimeout(timer); resolve(Number(m[1])); }
      });
      child!.once('exit', (c) => { clearTimeout(timer); reject(new Error(`子进程提前退出 code=${c}`)); });
    });
    const resp = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${CK_KEY}` },
      body: JSON.stringify({ model: 'm', messages: [{ role: 'user', content: 'hi' }], max_tokens: 16 }),
    });
    assert.equal(resp.status, 200);
    await resp.text();
    const auditFile = path.join(dataDir, 'audit.ndjson');
    const dl = Date.now() + 3000;
    while (!fs.existsSync(auditFile) && Date.now() < dl) await new Promise((r) => setTimeout(r, 20));
    assert.ok(fs.existsSync(auditFile), '指定全新 --data-dir 时必须落盘 audit.ndjson');
    await stopChild(child);
    child = null;
    const recs = fs.readFileSync(auditFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as { status: number });
    assert.ok(recs.some((r) => r.status === 200), 'audit.ndjson 应包含已完成的 200 请求记录');
  } finally {
    if (child) await stopChild(child);
    await up.close();
  }
});

test('子进程 --save-config：纯参数配置落盘 config.json（含密钥）且服务正常启动', async () => {
  const dir = tmpDir();
  const CK_KEY = 'cli-save-client-secret-cccc3333';
  const ADM = 'cli-save-admin-token-dddd4444';
  const cfgPath = path.join(dir, 'sub', 'saved-config.json');
  let child: ChildProcess | null = null;
  try {
    child = spawn(process.execPath, [
      CLI_PATH,
      '--config', cfgPath,
      '--save-config',
      '--port', '0',
      '--concurrency', '2',
      '--client-key', `k1=${CK_KEY}`,
      '--admin-token', ADM,
    ], { cwd: dir, env: cleanEnv(dir), stdio: ['ignore', 'pipe', 'pipe'] });

    let out = '';
    child.stdout!.on('data', (d) => { out += String(d); });
    const port = await new Promise<number>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`--save-config 启动超时：${out}`)), 10000);
      child!.stdout!.on('data', () => {
        const m = out.match(/监听 http:\/\/127\.0\.0\.1:(\d+)/);
        if (m) { clearTimeout(timer); resolve(Number(m[1])); }
      });
      child!.once('exit', (c) => { clearTimeout(timer); reject(new Error(`子进程提前退出 code=${c}`)); });
    });
    assert.ok(fs.existsSync(cfgPath), '--save-config 必须写出 config.json');
    const saved = JSON.parse(fs.readFileSync(cfgPath, 'utf8')) as Record<string, unknown>;
    assert.equal((saved['clientKeys'] as Record<string, string>)['k1'], CK_KEY);
    assert.equal(saved['adminToken'], ADM);
    assert.equal((saved['scheduler'] as Record<string, unknown>)['concurrency'], 2);
    assert.ok(!out.includes(CK_KEY) && !out.includes(ADM), '即使落盘也不得在日志打印明文密钥');
    const hz = await fetch(`http://127.0.0.1:${port}/healthz`);
    assert.equal(hz.status, 200);
    await stopChild(child);
    child = null;
  } finally {
    if (child) await stopChild(child);
  }
});
