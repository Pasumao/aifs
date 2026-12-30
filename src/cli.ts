#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_CONFIG,
  deepClone,
  loadConfig,
  mergeRuntimePatch,
  publicConfig,
  resolveDataDir,
  resolveUpstreamKey,
  saveConfigAtomic,
  userConfigPath,
  validateConfig,
  writeFileAtomic,
} from './config.js';
import { parseCliArgs } from './cli-options.js';
import { createAifsServer } from './server.js';
import type { AppConfig } from './types.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function readVersion(): string {
  for (const rel of ['../package.json', '../../package.json']) {
    try {
      const j = JSON.parse(fs.readFileSync(path.join(__dirname, rel), 'utf8')) as { version?: string };
      if (j.version) return j.version;
    } catch { /* next */ }
  }
  return '0.0.0';
}

const HELP_TEXT = `aifs —— OpenAI 兼容 API 的非抢占式并发调度代理（客户端 / 服务端同一套程序）
只改 upstream.baseUrl、upstream.apiKey、concurrency，就能本地排队本地 AI 或给商用订阅限并发。

用法：
  npx @pasumao/aifs [选项]
  aifs [选项]

基础选项：
  -c, --config <路径>          指定 config.json 路径（也可用环境变量 AIFS_CONFIG）
  -p, --port <端口>            监听端口（默认 8082；0 表示随机空闲端口），短参 -p，别名 --listen-port
      --host <地址>            监听地址（默认 127.0.0.1），别名 --listen-host
      --data-dir <目录>        数据目录（audit.ndjson、密钥文件存放处）
      --print-config           打印最终生效配置（密钥一律显示为 ***）后退出，不启动服务
      --save-config            把合并后的完整配置写入 config.json（0600）后继续启动服务
  -h, --help                   显示本帮助
  -V, -v, --version            显示版本号

上游选项：
  -u, --upstream <URL>         上游 OpenAI 兼容 baseUrl，如 http://127.0.0.1:8081/v1（别名 --upstream-url）
      --api-key <密钥>         上游 API 密钥（也可 --api-key-env 指定环境变量名）
      --api-key-env <变量名>   从指定环境变量读取上游 API 密钥
  -m, --model <模型名>         强制改写发给上游的 model；传 none 或 null 恢复原样透传

客户端接入与并发调度选项：
      --client-key <值>        允许的客户端 Bearer 密钥；可重复、可逗号分隔；支持 名称=密钥 或裸密钥；
                               也可设环境变量 AIFS_CLIENT_KEY。纯参数运行时未传会自动生成临时密钥写入文件
      --admin-token <令牌>     管理接口令牌（热改配置/暂停/取消需要）
  -C, --concurrency <数量>     并发上限：1 为严格串行，4 表示同时最多 4 个真实请求打到上游
      --base-level <0..64>     新请求默认初始优先级（默认 2）
      --max-level <1..64>      最高优先级（默认 5；最高级严格按到达先后 FIFO，保证不饿死）
      --aging <毫秒>           排队每满多少 ms 升一级（默认 10000；0 = 关闭老化），别名 --aging-ms
      --short-prompt-first[=<true|false>]   非最高级同级内短提示词优先（默认 true），--no-short-prompt-first 关闭
      --tool-return-boost[=<true|false>]    工具调用回程请求直接进入最高级（默认 true），--no-tool-return-boost 关闭
      --tool-wait-remember <ms>             工具执行挂起状态记忆时长（默认 300000）
      --max-inflight-per-session <数>       单会话同时在飞上限（默认 0 = 不限）
      --max-queue-wait <ms>                 排队最长等待（默认 180000；0 = 永不超时），别名 --max-queue-wait-ms
      --pause[=<true|false>]                启动即暂停派发新请求（在飞请求不抢占、照常跑完）

限额、超时与审计选项：
      --idle-timeout <ms>      上游空闲超时（默认 120000；0 = 禁用），别名 --idle-timeout-ms
      --max-context <tokens>   上下文窗口预算（传 none 或 0 = 不限制）
      --max-output <tokens>    输出 max_tokens 全局上限（传 none 或 0 = 不限制）
      --chars-per-token <数>   提示词 token 粗估换算（默认 3 字符/token）
      --reserve-tokens <数>    预算预留输出 token（默认 16）
      --protect-status[=<true|false>]       非回环读取状态接口是否要求 adminToken（默认 true）
      --audit[=<true|false>]                是否记录审计与内存事件（默认 true），--no-audit 关闭

所有选项都支持 --key value 和 --key=value 两种写法；布尔开关支持 --flag、--flag true/false、--no-flag。
合并优先级：命令行参数 > AIFS_* 环境变量 > config.json > 内置默认值。

AIFS_* 环境变量：
  AIFS_CONFIG, AIFS_HOST, AIFS_PORT, AIFS_UPSTREAM（或 AIFS_UPSTREAM_URL）,
  AIFS_API_KEY, AIFS_API_KEY_ENV, AIFS_MODEL, AIFS_CONCURRENCY, AIFS_ADMIN_TOKEN, AIFS_CLIENT_KEY

配置文件查找顺序（命中即止）：
  1. --config / -c 指定路径
  2. 环境变量 AIFS_CONFIG
  3. 包目录下 config.json（git clone / 源码运行场景）
  4. 当前目录 ./config.json
  5. ~/.config/aifs/config.json（或 $XDG_CONFIG_HOME/aifs/config.json；自动兼容旧的 ~/.config/fairshare-ai/config.json）

纯内存运行（npx 最常用）：
  当第 1~5 项都没找到 config.json，且传了任意运行参数（或 --print-config）时，不生成 config.json，
  命令行里的密钥只留在内存（--save-config 除外）。若未传 --client-key，会自动生成临时 clientKey 与
  adminToken 写入数据目录的 client-keys.json / admin-token.txt（0600），终端只打印文件路径不打印明文。
  完全裸跑（不带任何参数且没有 config.json）才会在用户配置目录自动生成默认 config.json 与密钥后启动。

示例：
  # 零配置连接本地模型，限制并发 4
  npx @pasumao/aifs --upstream http://127.0.0.1:8081/v1 --concurrency 4

  # 对接商用订阅 API（客户端限并发 4），并指定客户端密钥
  npx @pasumao/aifs -u https://api.example.com/v1 --api-key-env OPENAI_API_KEY -C 4 --client-key mykey=sk-local-123

  # 先看生效配置再启动
  npx @pasumao/aifs -p 8082 -C 4 -u http://127.0.0.1:8081/v1 --print-config

常用入口：
  POST /v1/chat/completions   推理请求（Authorization: Bearer <clientKey>）
  GET  /__ui                  实时 Web 控制台（离线自包含，SSE 实时推送）
  GET  /__status              完整运行状态与全部参数快照（另有 /__status/summary|queue|running|sessions|metrics|events 等子接口）
  GET  /__status/stream       SSE 实时状态流
  GET  /metrics               Prometheus 指标
  POST /__admin/config        热更新运行参数（Bearer adminToken）
  POST /__admin/pause         暂停/恢复派发
  POST /__admin/cancel        取消排队或在飞请求
`;

function locateConfig(optsConfigPath: string | null, env: NodeJS.ProcessEnv, dirname: string): { configPath: string; source: string; exists: boolean } {
  if (optsConfigPath) {
    const p = path.resolve(optsConfigPath);
    return { configPath: p, source: '--config', exists: fs.existsSync(p) };
  }
  if (env['AIFS_CONFIG'] && env['AIFS_CONFIG'].trim()) {
    const p = path.resolve(env['AIFS_CONFIG'].trim());
    return { configPath: p, source: 'AIFS_CONFIG', exists: fs.existsSync(p) };
  }
  const pkgPath = path.join(dirname, '..', 'config.json');
  if (fs.existsSync(pkgPath)) return { configPath: pkgPath, source: 'package', exists: true };
  const cwdPath = path.join(process.cwd(), 'config.json');
  if (fs.existsSync(cwdPath)) return { configPath: cwdPath, source: 'cwd', exists: true };
  const ucp = userConfigPath();
  if (fs.existsSync(ucp)) return { configPath: ucp, source: 'user-config', exists: true };
  return { configPath: ucp, source: 'none', exists: false };
}

const randHex = (bytes: number): string => crypto.randomBytes(bytes).toString('hex');

async function main(): Promise<void> {
  const opts = parseCliArgs(process.argv.slice(2), process.env);
  const log = (msg: string): void => {
    if (opts.printConfig) console.error(`[aifs] ${msg}`);
    else console.log(`[aifs] ${msg}`);
  };

  if (opts.errors.length) {
    for (const e of opts.errors) console.error(`[aifs] 参数错误: ${e}`);
    console.error('[aifs] 运行 --help 查看全部命令行参数');
    process.exit(1);
  }
  if (opts.help) { console.log(HELP_TEXT); return; }
  if (opts.version) { console.log(readVersion()); return; }

  const located = locateConfig(opts.configPath, process.env, __dirname);
  const hasOverrides = Object.keys(opts.envPatch).length > 0 || Object.keys(opts.cliPatch).length > 0;
  const pureMemory = !located.exists && (hasOverrides || opts.printConfig) && !opts.saveConfig;

  let config: AppConfig;
  let configPath = located.configPath;
  let dataDir: string;
  let warnings: string[] = [];

  if (located.exists || (!hasOverrides && !opts.printConfig && !opts.saveConfig)) {
    // 已有配置文件 → 读文件合并；完全裸跑且无配置文件 → 首跑自动生成 0600 config.json
    const loaded = loadConfig(configPath);
    config = loaded.config;
    configPath = loaded.configPath;
    dataDir = loaded.dataDir;
    warnings = loaded.warnings;
    log(pureMemory ? `配置文件不存在，使用内存默认配置` : `配置来源：${located.source} → ${configPath}`);
    if (loaded.generated) log(`已生成首跑配置与密钥（权限 0600）：${configPath}，密钥文件在 ${dataDir}（不打印明文）`);
  } else {
    config = deepClone(DEFAULT_CONFIG);
    if (cliOrEnvHas(opts.envPatch, opts.cliPatch, 'dataDir')) {
      dataDir = path.resolve(process.cwd(), config.dataDir);
    }
    log(opts.printConfig ? '预览模式：基于内置默认配置 + 命令行/环境变量参数（未读取到 config.json）' : `纯内存模式：未找到 config.json，基于内置默认配置 + 参数运行（不写 config.json；用 --save-config 可落盘）`);
  }

  const mergeEnv = mergeRuntimePatch(config, opts.envPatch);
  for (const w of mergeEnv.warnings) warnings.push(w);
  if (!mergeEnv.ok) throw new Error(`环境变量参数无效: ${mergeEnv.errors.join('; ')}`);
  const mergeCli = mergeRuntimePatch(config, opts.cliPatch);
  for (const w of mergeCli.warnings) warnings.push(w);
  if (!mergeCli.ok) throw new Error(`命令行参数无效: ${mergeCli.errors.join('; ')}`);
  for (const w of warnings) log(`配置警告: ${w}`);

  // CLI 显式给了 --data-dir 时，相对路径按当前工作目录解析，不受 config.json 位置影响
  if (opts.cliPatch['dataDir']) dataDir = path.resolve(process.cwd(), config.dataDir);
  else dataDir = resolveDataDir(config, configPath);

  // 纯内存 / 命令行覆盖场景：确保有可用的客户端密钥与管理令牌
  const hasAnyClientKey = Object.values(config.clientKeys).some((v) => typeof v === 'string' && v.length > 0);
  if (!hasAnyClientKey && opts.printConfig) {
    config.clientKeys = { ...config.clientKeys, default: randHex(12) };
    if (!config.adminToken) config.adminToken = randHex(16);
  } else if (!hasAnyClientKey) {
    config.clientKeys = { ...config.clientKeys, default: randHex(12) };
    if (!config.adminToken) config.adminToken = randHex(16);
    const v = validateConfig(config);
    if (v.errors.length) throw new Error(`配置校验失败: ${v.errors.join('; ')}`);
    fs.mkdirSync(dataDir, { recursive: true });
    writeFileAtomic(path.join(dataDir, 'client-keys.json'), JSON.stringify(config.clientKeys, null, 2) + '\n');
    writeFileAtomic(path.join(dataDir, 'admin-token.txt'), config.adminToken + '\n');
    log(`客户端密钥与管理令牌未指定，已生成随机密钥写入（0600，不打印明文）：`);
    log(`  客户端密钥文件：${path.join(dataDir, 'client-keys.json')}`);
    log(`  管理令牌文件：  ${path.join(dataDir, 'admin-token.txt')}`);
  } else if (!config.adminToken && !pureMemory && opts.saveConfig) {
    config.adminToken = randHex(16);
  }

  if (opts.saveConfig) {
    saveConfigAtomic(configPath, config);
    log(`已把合并后的完整配置保存到 ${configPath}（0600，不打印密钥）`);
  }

  if (opts.printConfig) {
    console.log(JSON.stringify(publicConfig(config), null, 2));
    return;
  }

  const instance = await createAifsServer({ config, configPath, dataDir, log });
  const port = await instance.start();
  if (!resolveUpstreamKey(config)) log('提示：未配置上游 API key（--api-key / --api-key-env），转发将不携带 Authorization');
  const s = config.scheduler;
  log(`监听 http://${config.listenHost}:${port}  →  上游 ${config.upstream.baseUrl}`);
  log(`并发上限 C=${s.concurrency}，初始级别 L${s.baseLevel}，最高 L${s.maxLevel}，老化 ${s.agingMs}ms，短提示词优先=${s.shortPromptFirst}，工具回程优先=${s.toolReturnBoost}`);
  log(`控制台 http://127.0.0.1:${port}/__ui ；状态接口 http://127.0.0.1:${port}/__status`);

  let shutting = false;
  const shutdown = (sig: string): void => {
    if (shutting) return;
    shutting = true;
    log(`收到 ${sig}，优雅关闭（最多等待 5s 在飞请求）…`);
    const forceTimer = setTimeout(() => process.exit(0), 6500);
    forceTimer.unref();
    instance.close(5000).then(() => process.exit(0), () => process.exit(0));
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

function cliOrEnvHas(envPatch: Record<string, unknown>, cliPatch: Record<string, unknown>, key: string): boolean {
  return key in envPatch || key in cliPatch;
}

main().catch((e: unknown) => {
  console.error(`[aifs] 启动失败: ${(e as Error)?.message || String(e)}`);
  process.exit(1);
});
