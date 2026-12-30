import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import type { AppConfig } from './types.js';

export const HOT_SECTIONS = [
  'upstream',
  'scheduler',
  'budget',
  'timeouts',
  'admin',
  'clientKeys',
  'clientPriorities',
  'identity',
  'audit',
  'adminToken',
] as const;

export const RESTART_ONLY_FIELDS = ['listenHost', 'listenPort', 'dataDir'] as const;

export const DEFAULT_CONFIG: AppConfig = {
  listenHost: '127.0.0.1',
  listenPort: 8082,
  dataDir: 'data',
  upstream: {
    baseUrl: 'http://127.0.0.1:8081/v1',
    apiKey: '',
    apiKeyEnv: '',
    model: null,
  },
  clientKeys: { default: '' },
  clientPriorities: {},
  adminToken: '',
  admin: { protectStatus: true },
  scheduler: {
    concurrency: 1,
    baseLevel: 2,
    maxLevel: 5,
    agingMs: 10000,
    shortPromptFirst: true,
    toolReturnBoost: true,
    toolWaitRememberMs: 300000,
    maxInflightPerSession: 0,
    maxQueueWaitMs: 180000,
    pause: false,
  },
  budget: {
    charsPerToken: 3,
    calibrate: true,
    reserveTokens: 16,
    maxContextTokens: null,
    outputCapTokens: null,
  },
  timeouts: { idleTimeoutMs: 120000 },
  identity: {
    headerNames: ['x-proxy-session', 'x-aifs-session', 'x-agentos-session', 'x-deepseek-harness-session-id'],
    priorityHeader: 'x-proxy-priority',
  },
  audit: { enabled: true, maxEvents: 200 },
};

export function isPlainObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

export function deepClone<T>(v: T): T {
  return JSON.parse(JSON.stringify(v)) as T;
}

/** 以 defaults 为骨架深合并：已知 key 才合入，未知 key 丢弃（自动清掉旧版废弃字段） */
export function mergeKnown<T>(defaults: T, raw: unknown): T {
  if (!isPlainObject(raw)) return deepClone(defaults);
  const out = deepClone(defaults) as Record<string, unknown>;
  for (const k of Object.keys(out)) {
    if (!(k in raw)) continue;
    const dv = out[k];
    const rv = raw[k];
    if (isPlainObject(dv) && isPlainObject(rv)) {
      // clientKeys / clientPriorities 是开放字典，整体替换而非只取默认键
      if (k === 'clientKeys' || k === 'clientPriorities') out[k] = deepClone(rv);
      else out[k] = mergeKnown(dv, rv);
    } else {
      out[k] = deepClone(rv);
    }
  }
  // 旧版兼容：scheduler.concurrencyOverride（数字）迁移为 concurrency
  if (isPlainObject(raw['scheduler'])) {
    const oldOv = raw['scheduler']['concurrencyOverride'];
    if (raw['scheduler']['concurrency'] === undefined && typeof oldOv === 'number') {
      (out['scheduler'] as Record<string, unknown>)['concurrency'] = oldOv;
    }
  }
  return out as T;
}

function clampNum(v: unknown, def: number, min: number, max: number, int = true): number {
  const n = typeof v === 'number' && Number.isFinite(v) ? v : def;
  const r = int ? Math.floor(n) : n;
  return Math.min(max, Math.max(min, r));
}

export function validateConfig(cfg: AppConfig): { errors: string[]; warnings: string[] } {
  const errors: string[] = [];
  const warnings: string[] = [];
  cfg.listenPort = clampNum(cfg.listenPort, DEFAULT_CONFIG.listenPort, 0, 65535);
  if (typeof cfg.listenHost !== 'string' || !cfg.listenHost) errors.push('listenHost 必须是非空字符串');
  if (!isPlainObject(cfg.upstream)) errors.push('upstream 非法');
  else {
    if (typeof cfg.upstream.baseUrl !== 'string' || !/^https?:\/\//.test(cfg.upstream.baseUrl)) {
      errors.push('upstream.baseUrl 必须是 http(s):// 开头的地址');
    }
    if (typeof cfg.upstream.apiKey !== 'string') cfg.upstream.apiKey = String(cfg.upstream.apiKey ?? '');
    if (typeof cfg.upstream.apiKeyEnv !== 'string') cfg.upstream.apiKeyEnv = '';
    if (cfg.upstream.model !== null && typeof cfg.upstream.model !== 'string') cfg.upstream.model = null;
  }
  if (!isPlainObject(cfg.clientKeys)) errors.push('clientKeys 非法');
  else {
    const clean: Record<string, string> = {};
    for (const [k, v] of Object.entries(cfg.clientKeys)) {
      if (typeof v === 'string') clean[k] = v;
      else if (isPlainObject(v) && typeof v['key'] === 'string') clean[k] = v['key'] as string;
      else warnings.push(`clientKeys.${k} 非字符串，已忽略`);
    }
    cfg.clientKeys = clean;
  }
  if (typeof cfg.adminToken !== 'string') cfg.adminToken = String(cfg.adminToken ?? '');
  if (!isPlainObject(cfg.admin)) cfg.admin = { protectStatus: true };
  cfg.admin.protectStatus = cfg.admin.protectStatus !== false;

  const s = cfg.scheduler;
  if (!isPlainObject(s)) {
    errors.push('scheduler 非法');
  } else {
    s.maxLevel = clampNum(s.maxLevel, DEFAULT_CONFIG.scheduler.maxLevel, 1, 64);
    s.baseLevel = clampNum(s.baseLevel, DEFAULT_CONFIG.scheduler.baseLevel, 0, s.maxLevel);
    s.concurrency = clampNum(s.concurrency, DEFAULT_CONFIG.scheduler.concurrency, 1, 100000);
    s.agingMs = clampNum(s.agingMs, DEFAULT_CONFIG.scheduler.agingMs, 0, 86_400_000);
    s.toolWaitRememberMs = clampNum(s.toolWaitRememberMs, DEFAULT_CONFIG.scheduler.toolWaitRememberMs, 0, 86_400_000);
    s.maxInflightPerSession = clampNum(s.maxInflightPerSession, DEFAULT_CONFIG.scheduler.maxInflightPerSession, 0, 100000);
    s.maxQueueWaitMs = clampNum(s.maxQueueWaitMs, DEFAULT_CONFIG.scheduler.maxQueueWaitMs, 0, 3_600_000);
    s.shortPromptFirst = s.shortPromptFirst !== false;
    s.toolReturnBoost = s.toolReturnBoost !== false;
    s.pause = s.pause === true;
  }

  const b = cfg.budget;
  if (!isPlainObject(b)) errors.push('budget 非法');
  else {
    b.charsPerToken = Math.max(0.1, typeof b.charsPerToken === 'number' && Number.isFinite(b.charsPerToken) ? b.charsPerToken : 3);
    b.reserveTokens = clampNum(b.reserveTokens, 16, 0, 1_000_000);
    b.calibrate = b.calibrate !== false;
    b.maxContextTokens = b.maxContextTokens != null && typeof b.maxContextTokens === 'number' && b.maxContextTokens > 0
      ? Math.floor(b.maxContextTokens) : null;
    b.outputCapTokens = b.outputCapTokens != null && typeof b.outputCapTokens === 'number' && b.outputCapTokens > 0
      ? Math.floor(b.outputCapTokens) : null;
  }

  if (!isPlainObject(cfg.timeouts)) cfg.timeouts = { idleTimeoutMs: 120000 };
  cfg.timeouts.idleTimeoutMs = clampNum(cfg.timeouts.idleTimeoutMs, 120000, 0, 86_400_000);
  if (cfg.timeouts.idleTimeoutMs > 0) cfg.timeouts.idleTimeoutMs = Math.max(100, cfg.timeouts.idleTimeoutMs);

  if (!isPlainObject(cfg.identity) || !Array.isArray(cfg.identity.headerNames)) {
    cfg.identity = deepClone(DEFAULT_CONFIG.identity);
    warnings.push('identity 配置非法，已重置');
  } else {
    cfg.identity.headerNames = cfg.identity.headerNames.filter((h): h is string => typeof h === 'string' && h.trim() !== '').map((h) => h.trim().toLowerCase());
    cfg.identity.priorityHeader = typeof cfg.identity.priorityHeader === 'string' && cfg.identity.priorityHeader
      ? cfg.identity.priorityHeader.toLowerCase() : DEFAULT_CONFIG.identity.priorityHeader;
  }
  if (!isPlainObject(cfg.audit)) cfg.audit = { enabled: true, maxEvents: 200 };
  cfg.audit.enabled = cfg.audit.enabled !== false;
  cfg.audit.maxEvents = clampNum(cfg.audit.maxEvents, 200, 10, 5000);
  if (typeof cfg.dataDir !== 'string' || !cfg.dataDir) cfg.dataDir = DEFAULT_CONFIG.dataDir;
  return { errors, warnings };
}

export function writeFileAtomic(filePath: string, content: string, mode = 0o600): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = path.join(dir, `.${path.basename(filePath)}.${process.pid}.${Date.now()}.tmp`);
  fs.writeFileSync(tmp, content, { mode });
  try {
    fs.renameSync(tmp, filePath);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch { /* ignore */ }
    throw e;
  }
  try { fs.chmodSync(filePath, mode); } catch { /* Windows 部分文件系统不支持 chmod 时忽略 */ }
}

export function saveConfigAtomic(configPath: string, cfg: AppConfig): void {
  writeFileAtomic(configPath, JSON.stringify(cfg, null, 2) + '\n');
}

export function resolveDataDir(cfg: AppConfig, configPath: string): string {
  return path.isAbsolute(cfg.dataDir) ? cfg.dataDir : path.join(path.dirname(path.resolve(configPath)), cfg.dataDir);
}

export interface LoadResult {
  config: AppConfig;
  configPath: string;
  dataDir: string;
  generated: boolean;
  warnings: string[];
}

const randHex = (bytes: number): string => crypto.randomBytes(bytes).toString('hex');

export function loadConfig(configPath: string): LoadResult {
  const abs = path.resolve(configPath);
  let generated = false;
  let cfg: AppConfig;
  if (!fs.existsSync(abs)) {
    cfg = deepClone(DEFAULT_CONFIG);
    cfg.clientKeys = { default: randHex(12) };
    cfg.adminToken = randHex(16);
    generated = true;
  } else {
    let raw: unknown;
    try {
      raw = JSON.parse(fs.readFileSync(abs, 'utf8'));
    } catch (e) {
      throw new Error(`配置文件解析失败 ${abs}: ${(e as Error).message}`);
    }
    cfg = mergeKnown(DEFAULT_CONFIG, raw);
  }
  const { errors, warnings } = validateConfig(cfg);
  if (errors.length) throw new Error(`配置校验失败: ${errors.join('; ')}`);
  const dataDir = resolveDataDir(cfg, abs);
  fs.mkdirSync(dataDir, { recursive: true });
  if (generated) {
    writeFileAtomic(path.join(dataDir, 'client-keys.json'), JSON.stringify(cfg.clientKeys, null, 2) + '\n');
    writeFileAtomic(path.join(dataDir, 'admin-token.txt'), cfg.adminToken + '\n');
    saveConfigAtomic(abs, cfg);
  }
  return { config: cfg, configPath: abs, dataDir, generated, warnings };
}

export function resolveUpstreamKey(cfg: AppConfig): string {
  if (cfg.upstream.apiKey) return cfg.upstream.apiKey;
  if (cfg.upstream.apiKeyEnv) return process.env[cfg.upstream.apiKeyEnv] || '';
  return '';
}

export function matchClientKey(cfg: AppConfig, bearer: string | null): string | null {
  if (!bearer) return null;
  for (const [name, key] of Object.entries(cfg.clientKeys || {})) {
    if (key && key === bearer) return name;
  }
  return null;
}

/** 解析初始级别（0..maxLevel）：请求头 > clientPriorities > 默认 baseLevel */
export function resolveBaseLevel(
  cfg: AppConfig,
  headers: Record<string, string | string[] | undefined>,
  matchedKeyName: string,
  bearer: string,
): { baseLevel: number; label: string } {
  const s = cfg.scheduler;
  const labelMap: Record<string, number> = { high: s.maxLevel - 1, io: s.maxLevel, normal: s.baseLevel, batch: 0 };
  const parse = (raw: unknown): number | null => {
    const v = Array.isArray(raw) ? raw[0] : raw;
    if (typeof v !== 'string' && typeof v !== 'number') return null;
    const t = String(v).trim().toLowerCase();
    if (t in labelMap) return labelMap[t]!;
    if (/^\d+$/.test(t)) return Math.min(s.maxLevel, Math.max(0, parseInt(t, 10)));
    return null;
  };
  const ph = cfg.identity.priorityHeader || 'x-proxy-priority';
  const fromHeader = parse(headers[ph]);
  if (fromHeader !== null) {
    const hv = headers[ph];
    return { baseLevel: fromHeader, label: String(Array.isArray(hv) ? hv[0] : hv) };
  }
  const cp = cfg.clientPriorities || {};
  const fromClient = parse(cp[bearer] ?? cp[matchedKeyName]);
  if (fromClient !== null) return { baseLevel: fromClient, label: String(cp[bearer] ?? cp[matchedKeyName]) };
  return { baseLevel: s.baseLevel, label: 'default' };
}

/** 原地替换目标对象内容（保持引用不变，所有持有引用者立即看到新值） */
function replaceInPlace(target: Record<string, unknown>, source: Record<string, unknown>): void {
  for (const k of Object.keys(target)) {
    if (!(k in source)) delete target[k];
  }
  for (const [k, v] of Object.entries(source)) target[k] = deepClone(v);
}

export interface PatchResult {
  ok: boolean;
  applied: string[];
  rejected: string[];
  errors: string[];
  warnings: string[];
}

export function applyConfigPatch(config: AppConfig, patch: unknown): PatchResult {
  const applied: string[] = [];
  const rejected: string[] = [];
  if (!isPlainObject(patch)) return { ok: false, applied, rejected: ['<body>'], errors: ['请求体必须是 JSON 对象'], warnings: [] };
  const next = deepClone(config);
  for (const [k, v] of Object.entries(patch)) {
    if ((RESTART_ONLY_FIELDS as readonly string[]).includes(k)) {
      rejected.push(`${k}(需重启生效，本次未改)`);
      continue;
    }
    if (k === 'adminToken') {
      if (typeof v === 'string' && v.length >= 8) { (next as unknown as Record<string, unknown>)[k] = v; applied.push(k); }
      else rejected.push('adminToken(至少8字符)');
      continue;
    }
    if (!(HOT_SECTIONS as readonly string[]).includes(k)) { rejected.push(k); continue; }
    const curVal = (next as unknown as Record<string, unknown>)[k];
    if (isPlainObject(curVal) && isPlainObject(v)) {
      (next as unknown as Record<string, unknown>)[k] = { ...curVal, ...deepClone(v) };
    } else {
      rejected.push(k);
      continue;
    }
    applied.push(k);
  }
  const { errors, warnings } = validateConfig(next);
  if (errors.length) return { ok: false, applied: [], rejected, errors, warnings };
  // 原地更新现有 section 引用，热生效
  for (const k of applied) {
    const t = (config as unknown as Record<string, unknown>)[k];
    const n = (next as unknown as Record<string, unknown>)[k];
    if (isPlainObject(t) && isPlainObject(n)) replaceInPlace(t, n);
    else (config as unknown as Record<string, unknown>)[k] = n;
  }
  return { ok: true, applied, rejected, errors: [], warnings };
}

/** 启动期参数合并（CLI/环境变量）：允许改监听地址/端口/dataDir，先克隆校验通过后再原地写回 */
export function mergeRuntimePatch(config: AppConfig, patch: unknown): { ok: boolean; errors: string[]; warnings: string[] } {
  if (!isPlainObject(patch)) return { ok: false, errors: ['运行参数覆盖必须是对象'], warnings: [] };
  const next = deepClone(config);
  const nrec = next as unknown as Record<string, unknown>;
  for (const [k, v] of Object.entries(patch)) {
    if (k === 'listenHost' || k === 'listenPort' || k === 'dataDir' || k === 'adminToken') {
      nrec[k] = v;
      continue;
    }
    if (k === 'clientKeys' || k === 'clientPriorities') {
      if (!isPlainObject(v)) return { ok: false, errors: [`${k} 必须是对象`], warnings: [] };
      const merged: Record<string, string> = { ...((nrec[k] as Record<string, string>) || {}), ...(deepClone(v) as Record<string, string>) };
      for (const mk of Object.keys(merged)) if (!merged[mk]) delete merged[mk];
      nrec[k] = merged;
      continue;
    }
    if ((HOT_SECTIONS as readonly string[]).includes(k)) {
      if (!isPlainObject(v)) return { ok: false, errors: [`${k} 必须是对象`], warnings: [] };
      nrec[k] = { ...(nrec[k] as Record<string, unknown>), ...deepClone(v) };
      continue;
    }
  }
  const { errors, warnings } = validateConfig(next);
  if (errors.length) return { ok: false, errors, warnings };
  const trec = config as unknown as Record<string, unknown>;
  for (const k of ['listenHost', 'listenPort', 'dataDir', 'adminToken']) {
    if (k in patch) trec[k] = nrec[k];
  }
  for (const k of HOT_SECTIONS) {
    if (!(k in patch) || k === 'adminToken') continue;
    const t = trec[k];
    const n = nrec[k];
    if (isPlainObject(t) && isPlainObject(n)) replaceInPlace(t, n);
    else trec[k] = deepClone(n);
  }
  return { ok: true, errors: [], warnings };
}

/** 对外展示用脱敏副本：绝不外泄任何明文密钥/令牌 */
export function publicConfig(cfg: AppConfig): Record<string, unknown> {
  const c = deepClone(cfg) as unknown as Record<string, unknown>;
  const up = c['upstream'] as Record<string, unknown>;
  up['apiKey'] = up['apiKey'] ? '***' : '';
  const ck = c['clientKeys'] as Record<string, string>;
  const masked: Record<string, string> = {};
  for (const k of Object.keys(ck)) masked[k] = ck[k] ? '***' : '';
  c['clientKeys'] = masked;
  c['adminToken'] = cfg.adminToken ? '***' : '';
  return c;
}

export function userConfigPath(): string {
  const base = process.env['XDG_CONFIG_HOME'] || path.join(process.env['HOME'] || process.env['USERPROFILE'] || '.', '.config');
  const p = path.join(base, 'aifs', 'config.json');
  if (!fs.existsSync(p)) {
    const legacy = path.join(base, 'fairshare-ai', 'config.json');
    if (fs.existsSync(legacy)) return legacy;
  }
  return p;
}
