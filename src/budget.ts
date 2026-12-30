import type { BudgetConfig } from './types.js';

function textOfContent(content: unknown): string {
  if (content == null) return '';
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    let out = '';
    for (const part of content) {
      if (typeof part === 'string') out += part;
      else if (part && typeof part === 'object' && typeof (part as Record<string, unknown>)['text'] === 'string') {
        out += (part as Record<string, unknown>)['text'] as string;
      }
    }
    return out;
  }
  if (typeof content === 'object' && typeof (content as Record<string, unknown>)['text'] === 'string') {
    return (content as Record<string, unknown>)['text'] as string;
  }
  return '';
}

export function promptChars(body: Record<string, unknown>): number {
  const msgs = Array.isArray(body['messages']) ? body['messages'] : [];
  let len = 0;
  for (const m of msgs) {
    if (!m || typeof m !== 'object') continue;
    const rec = m as Record<string, unknown>;
    len += textOfContent(rec['content']).length;
    if (typeof rec['role'] === 'string') len += rec['role'].length;
  }
  let toolsLen = 0;
  try { toolsLen = JSON.stringify(body['tools'] || []).length; } catch { toolsLen = 2; }
  return len + toolsLen;
}

export function estimatePromptTokens(body: Record<string, unknown>, cpt: number): number {
  return Math.ceil(promptChars(body) / Math.max(0.1, cpt));
}

export interface CalibEntry { ema: number; n: number }

export function calibrationCpt(store: Map<string, CalibEntry>, sessionKey: string, globalCpt: number): number {
  const rec = store.get(sessionKey);
  return rec && rec.n >= 1 && Number.isFinite(rec.ema) && rec.ema > 0.1 ? rec.ema : globalCpt;
}

export function updateCalibration(store: Map<string, CalibEntry>, sessionKey: string, chars: number, promptTokens: number, enabled: boolean): void {
  if (!enabled || !promptTokens || promptTokens <= 0) return;
  const actual = chars / promptTokens;
  if (!Number.isFinite(actual) || actual <= 0) return;
  const rec = store.get(sessionKey);
  if (!rec) store.set(sessionKey, { ema: actual, n: 1 });
  else { rec.ema = 0.3 * actual + 0.7 * rec.ema; rec.n += 1; }
}

export function checkBudget(est: number, maxContextTokens: number | null, reserveTokens: number): { reject: boolean } {
  if (maxContextTokens == null) return { reject: false };
  return { reject: est + reserveTokens > maxContextTokens };
}

export interface ClampInfo {
  beforeMax: number | undefined;
  beforeMct: number | undefined;
  afterMax: number | undefined;
  afterMct: number | undefined;
  applied: boolean;
}

export function clampOutput(
  body: Record<string, unknown>,
  est: number,
  budget: BudgetConfig,
): { body: Record<string, unknown>; clamp: ClampInfo } {
  const out = { ...body };
  const beforeMax = typeof out['max_tokens'] === 'number' ? out['max_tokens'] : undefined;
  const beforeMct = typeof out['max_completion_tokens'] === 'number' ? out['max_completion_tokens'] : undefined;
  let afterMax = beforeMax;
  let afterMct = beforeMct;
  let applied = false;

  const limit = budget.maxContextTokens;
  if (limit != null && (beforeMax !== undefined || beforeMct !== undefined)) {
    const cur = beforeMct ?? beforeMax ?? 0;
    if (est + cur + budget.reserveTokens > limit) {
      const nv = Math.max(1, limit - est - budget.reserveTokens);
      out['max_tokens'] = nv;
      out['max_completion_tokens'] = nv;
      afterMax = nv;
      afterMct = nv;
      applied = true;
    }
  }
  const cap = budget.outputCapTokens;
  if (cap != null && cap > 0) {
    const cur = afterMct ?? afterMax ?? Infinity;
    if (cur > cap) {
      out['max_tokens'] = cap;
      out['max_completion_tokens'] = cap;
      afterMax = cap;
      afterMct = cap;
      applied = true;
    }
  }
  return { body: out, clamp: { beforeMax, beforeMct, afterMax, afterMct, applied } };
}
