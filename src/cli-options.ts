export interface CliOptions {
  help: boolean;
  version: boolean;
  printConfig: boolean;
  saveConfig: boolean;
  configPath: string | null;
  /** 环境变量产生的覆盖（优先级高于 config.json、低于 CLI 参数） */
  envPatch: Record<string, unknown>;
  /** CLI 参数产生的覆盖（最高优先级） */
  cliPatch: Record<string, unknown>;
  errors: string[];
}

interface Spec {
  key: string;
  kind: 'string' | 'number' | 'bool';
  section: string | null;
  field: string;
  sensitive?: boolean;
}

const SPECS: Spec[] = [
  { key: 'port', kind: 'number', section: 'root', field: 'listenPort' },
  { key: 'host', kind: 'string', section: 'root', field: 'listenHost' },
  { key: 'data-dir', kind: 'string', section: 'root', field: 'dataDir' },
  { key: 'upstream', kind: 'string', section: 'upstream', field: 'baseUrl' },
  { key: 'api-key', kind: 'string', section: 'upstream', field: 'apiKey', sensitive: true },
  { key: 'api-key-env', kind: 'string', section: 'upstream', field: 'apiKeyEnv' },
  { key: 'model', kind: 'string', section: 'upstream', field: 'model' },
  { key: 'admin-token', kind: 'string', section: 'root', field: 'adminToken', sensitive: true },
  { key: 'concurrency', kind: 'number', section: 'scheduler', field: 'concurrency' },
  { key: 'base-level', kind: 'number', section: 'scheduler', field: 'baseLevel' },
  { key: 'max-level', kind: 'number', section: 'scheduler', field: 'maxLevel' },
  { key: 'aging', kind: 'number', section: 'scheduler', field: 'agingMs' },
  { key: 'short-prompt-first', kind: 'bool', section: 'scheduler', field: 'shortPromptFirst' },
  { key: 'tool-return-boost', kind: 'bool', section: 'scheduler', field: 'toolReturnBoost' },
  { key: 'tool-wait-remember', kind: 'number', section: 'scheduler', field: 'toolWaitRememberMs' },
  { key: 'max-inflight-per-session', kind: 'number', section: 'scheduler', field: 'maxInflightPerSession' },
  { key: 'max-queue-wait', kind: 'number', section: 'scheduler', field: 'maxQueueWaitMs' },
  { key: 'pause', kind: 'bool', section: 'scheduler', field: 'pause' },
  { key: 'idle-timeout', kind: 'number', section: 'timeouts', field: 'idleTimeoutMs' },
  { key: 'max-context', kind: 'number', section: 'budget', field: 'maxContextTokens' },
  { key: 'max-output', kind: 'number', section: 'budget', field: 'outputCapTokens' },
  { key: 'chars-per-token', kind: 'number', section: 'budget', field: 'charsPerToken' },
  { key: 'reserve-tokens', kind: 'number', section: 'budget', field: 'reserveTokens' },
  { key: 'protect-status', kind: 'bool', section: 'admin', field: 'protectStatus' },
  { key: 'audit', kind: 'bool', section: 'audit', field: 'enabled' },
];

const ALIASES: Record<string, string> = {
  p: 'port',
  h: 'help',
  V: 'version',
  v: 'version',
  c: 'config',
  u: 'upstream',
  m: 'model',
  C: 'concurrency',
  'listen-host': 'host',
  'listen-port': 'port',
  'upstream-url': 'upstream',
  'upstream-base-url': 'upstream',
  'concurrency-override': 'concurrency',
  'aging-ms': 'aging',
  'max-queue-wait-ms': 'max-queue-wait',
  'idle-timeout-ms': 'idle-timeout',
  'tool-wait-remember-ms': 'tool-wait-remember',
};

function canonical(raw: string): string {
  const k = raw.replace(/^--?/, '');
  return ALIASES[k] ?? k;
}

function parseBoolToken(raw: string | undefined): boolean | null {
  if (raw === undefined) return null;
  const t = raw.trim().toLowerCase();
  if (['true', '1', 'yes', 'on'].includes(t)) return true;
  if (['false', '0', 'no', 'off'].includes(t)) return false;
  return null;
}

function putPatch(patch: Record<string, unknown>, section: string | null, field: string, value: unknown): void {
  if (!section || section === 'root') { patch[field] = value; return; }
  const cur = (patch[section] && typeof patch[section] === 'object' ? patch[section] : {}) as Record<string, unknown>;
  cur[field] = value;
  patch[section] = cur;
}

function applySpec(patch: Record<string, unknown>, spec: Spec, raw: string | boolean, errors: string[]): void {
  const label = spec.sensitive ? `--${spec.key}(敏感值不回显)` : `--${spec.key}`;
  if (spec.kind === 'number') {
    const s = typeof raw === 'string' ? raw.trim() : '';
    if (spec.field === 'maxContextTokens' || spec.field === 'outputCapTokens') {
      if (['none', 'null', 'off', '0', ''].includes(s.toLowerCase())) { putPatch(patch, spec.section, spec.field, null); return; }
    }
    if (!/^-?\d+(\.\d+)?$/.test(s) || !Number.isFinite(Number(s))) {
      errors.push(`${label} 需要数字`);
      return;
    }
    putPatch(patch, spec.section, spec.field, Number(s));
    return;
  }
  if (spec.kind === 'bool') {
    if (typeof raw === 'boolean') { putPatch(patch, spec.section, spec.field, raw); return; }
    const b = parseBoolToken(raw);
    if (b === null) { errors.push(`${label} 需要 true/false`); return; }
    putPatch(patch, spec.section, spec.field, b);
    return;
  }
  const val = String(raw).trim();
  if (spec.field === 'model') {
    putPatch(patch, spec.section, spec.field, ['none', 'null', ''].includes(val.toLowerCase()) ? null : val);
    return;
  }
  if (!val && spec.key !== 'api-key') { errors.push(`${label} 不能为空`); return; }
  putPatch(patch, spec.section, spec.field, val);
}

/** 解析 --client-key 列表：支持重复传入、逗号分隔、name=key 或裸 key */
export function parseClientKeys(raws: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  let seq = 0;
  for (const rawItem of raws) {
    for (const piece of String(rawItem).split(',')) {
      const item = piece.trim();
      if (!item) continue;
      seq += 1;
      const eq = item.indexOf('=');
      if (eq > 0) {
        const name = item.slice(0, eq).trim();
        const key = item.slice(eq + 1).trim();
        if (name && key) out[name] = key;
      } else {
        out[`cli${seq}`] = item;
      }
    }
  }
  return out;
}

const ENV_MAP: Array<{ env: string; section: string | null; field: string; kind: 'string' | 'number' }> = [
  { env: 'AIFS_HOST', section: 'root', field: 'listenHost', kind: 'string' },
  { env: 'AIFS_PORT', section: 'root', field: 'listenPort', kind: 'number' },
  { env: 'AIFS_UPSTREAM', section: 'upstream', field: 'baseUrl', kind: 'string' },
  { env: 'AIFS_UPSTREAM_URL', section: 'upstream', field: 'baseUrl', kind: 'string' },
  { env: 'AIFS_API_KEY', section: 'upstream', field: 'apiKey', kind: 'string' },
  { env: 'AIFS_API_KEY_ENV', section: 'upstream', field: 'apiKeyEnv', kind: 'string' },
  { env: 'AIFS_MODEL', section: 'upstream', field: 'model', kind: 'string' },
  { env: 'AIFS_CONCURRENCY', section: 'scheduler', field: 'concurrency', kind: 'number' },
  { env: 'AIFS_ADMIN_TOKEN', section: 'root', field: 'adminToken', kind: 'string' },
];

export function parseCliArgs(argv: string[], env: NodeJS.ProcessEnv = process.env): CliOptions {
  const out: CliOptions = { help: false, version: false, printConfig: false, saveConfig: false, configPath: null, envPatch: {}, cliPatch: {}, errors: [] };

  for (const m of ENV_MAP) {
    const v = env[m.env];
    if (v === undefined || v === '') continue;
    if (m.kind === 'number' && !/^-?\d+(\.\d+)?$/.test(v.trim())) { out.errors.push(`环境变量 ${m.env} 需要数字`); continue; }
    putPatch(out.envPatch, m.section, m.field, m.kind === 'number' ? Number(v.trim()) : v.trim());
  }
  const envCk = env['AIFS_CLIENT_KEY'];
  if (envCk && envCk.trim()) out.envPatch['clientKeys'] = parseClientKeys([envCk]);

  const byKey = new Map(SPECS.map((s) => [s.key, s]));
  const cliClientKeyRaws: string[] = [];
  let sawClientKeyFlag = false;

  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]!;
    if (token === '--') break;
    if (!token.startsWith('-') || token === '-') {
      out.errors.push(`第 ${i + 1} 个参数位置出现多余的非选项值（内容已隐藏以防泄露密钥）`);
      continue;
    }
    const eq = token.indexOf('=');
    const headRaw = eq > 0 ? token.slice(0, eq) : token;
    const inlineVal = eq > 0 ? token.slice(eq + 1) : undefined;
    const k = canonical(headRaw);

    if (k === 'help') { out.help = true; continue; }
    if (k === 'version') { out.version = true; continue; }
    if (k === 'print-config') { out.printConfig = true; continue; }
    if (k === 'save-config') { out.saveConfig = true; continue; }

    if (k === 'config') {
      const v = inlineVal !== undefined ? inlineVal : argv[i + 1];
      if (v === undefined || v === '' || (inlineVal === undefined && v.startsWith('-') && v !== '-')) {
        out.errors.push('--config 需要一个文件路径');
      } else {
        out.configPath = v;
        if (inlineVal === undefined) i++;
      }
      continue;
    }

    if (k === 'client-key') {
      sawClientKeyFlag = true;
      const v = inlineVal !== undefined ? inlineVal : argv[i + 1];
      if (v === undefined || v === '' || (inlineVal === undefined && v.startsWith('-') && v !== '-')) {
        out.errors.push('--client-key 需要一个密钥（可用 名称=密钥 形式，可重复传入）');
      } else {
        cliClientKeyRaws.push(v);
        if (inlineVal === undefined) i++;
      }
      continue;
    }

    let negated = false;
    let lookupKey = k;
    if (k.startsWith('no-') && byKey.get(k.slice(3))?.kind === 'bool') {
      negated = true;
      lookupKey = k.slice(3);
    }
    const spec = byKey.get(lookupKey);
    if (!spec) {
      const safeName = headRaw.replace(/^--?/, '').split(/[^a-zA-Z0-9_-]/)[0] || 'unknown';
      out.errors.push(`未知参数: --${safeName}（用 --help 查看全部参数）`);
      continue;
    }

    if (negated) {
      if (inlineVal !== undefined) { out.errors.push(`--no-${lookupKey} 不接参数值`); continue; }
      applySpec(out.cliPatch, spec, false, out.errors);
      continue;
    }

    if (spec.kind === 'bool') {
      let raw: string | boolean = true;
      if (inlineVal !== undefined) raw = inlineVal;
      else if (i + 1 < argv.length && parseBoolToken(argv[i + 1]) !== null) { raw = argv[i + 1]!; i++; }
      applySpec(out.cliPatch, spec, raw, out.errors);
      continue;
    }

    const next = argv[i + 1];
    const v = inlineVal !== undefined ? inlineVal : next;
    const isNegativeNumber = next !== undefined && /^-\d+(\.\d+)?$/.test(next);
    if (v === undefined || (inlineVal === undefined && next!.startsWith('-') && next !== '-' && !(spec.kind === 'number' && isNegativeNumber))) {
      out.errors.push(spec.sensitive ? `--${lookupKey} 缺少参数值（敏感值不回显）` : `--${lookupKey} 缺少参数值`);
      continue;
    }
    if (inlineVal === undefined) i++;
    applySpec(out.cliPatch, spec, v, out.errors);
  }

  if (sawClientKeyFlag) out.cliPatch['clientKeys'] = parseClientKeys(cliClientKeyRaws);
  return out;
}
