import crypto from 'node:crypto';

export function sha16(text: string): string {
  return crypto.createHash('sha1').update(text, 'utf8').digest('hex').slice(0, 16);
}

export function shortId(key: string): string {
  return String(key).slice(0, 8);
}

function textOfContent(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.map((p) => {
      if (typeof p === 'string') return p;
      if (p && typeof p === 'object' && typeof (p as Record<string, unknown>)['text'] === 'string') return (p as Record<string, unknown>)['text'] as string;
      return '';
    }).join('');
  }
  return '';
}

/** 判断消息里是否包含工具结果（OpenAI 协议中 role:"tool" 的消息）——工具调用回来的直接信号 */
export function hasToolMessages(body: Record<string, unknown>): boolean {
  const msgs = Array.isArray(body['messages']) ? body['messages'] : [];
  for (let i = msgs.length - 1; i >= 0; i--) {
    const m = msgs[i];
    if (m && typeof m === 'object' && (m as Record<string, unknown>)['role'] === 'tool') return true;
  }
  return false;
}

export function resolveIdentity(
  headers: Record<string, string | string[] | undefined>,
  remoteIp: string,
  body: Record<string, unknown>,
  headerNames: string[],
): { key: string; source: string } {
  for (const h of headerNames) {
    const v = headers[h.toLowerCase()];
    const val = Array.isArray(v) ? v[0] : v;
    if (val && String(val).trim()) return { key: sha16(String(val).trim()), source: 'header' };
  }
  const msgs = Array.isArray(body['messages']) ? body['messages'] : [];
  for (const m of msgs) {
    if (!m || typeof m !== 'object') continue;
    const rec = m as Record<string, unknown>;
    const role = typeof rec['role'] === 'string' ? rec['role'] : '';
    if (role === 'system') continue;
    const sig = `${role}:${textOfContent(rec['content']).slice(0, 512)}`;
    if (sig.length > 1) return { key: sha16('pfx:' + sha16(sig)), source: 'prompt' };
  }
  return { key: sha16('rt:' + remoteIp), source: 'ip' };
}

export function isLoopbackIp(ip: string | undefined): boolean {
  if (!ip) return false;
  return ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1' || ip.startsWith('127.');
}
