import http from 'node:http';
import type { AddressInfo } from 'node:net';

export interface MockRequestRecord {
  model: string | null;
  maxTokens: unknown;
  mct: unknown;
  prompt: string;
  tag: string;
  startAt: number;
  endAt: number | null;
  ticketHeader: string | null;
  levelHeader: string | null;
}

export interface MockUpstream {
  url: string;
  port: number;
  state: {
    active: number;
    maxActive: number;
    rejected429: number;
    totalRequests: number;
    upstreamClientAborts: number;
    requests: MockRequestRecord[];
  };
  close(): Promise<void>;
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export async function startMockUpstream(opts: { limit?: number; defaultDelayMs?: number } = {}): Promise<MockUpstream> {
  const limit = opts.limit || 0;
  const defaultDelayMs = opts.defaultDelayMs ?? 60;
  const sockets = new Set<import('node:net').Socket>();

  const state: MockUpstream['state'] = {
    active: 0,
    maxActive: 0,
    rejected429: 0,
    totalRequests: 0,
    upstreamClientAborts: 0,
    requests: [],
  };

  const server = http.createServer((req, res) => {
    void (async () => {
      if (req.method === 'GET' && req.url === '/v1/models') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          object: 'list',
          data: [{
            id: 'mock-model-1',
            object: 'model',
            status: { value: 'loaded' },
            meta: { n_ctx: 131072 },
            architecture: { input_modalities: ['text', 'image'], output_modalities: ['text'] },
          }],
        }));
        return;
      }
      if (req.method !== 'POST' || req.url !== '/v1/chat/completions') {
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end('{"error":"not found"}');
        return;
      }

      // 模拟订阅套餐并发闸：达到 limit 直接 429 拒绝，不占用槽位
      if (limit > 0 && state.active >= limit) {
        state.rejected429 += 1;
        res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '1' });
        res.end(JSON.stringify({ error: { message: 'subscription concurrency exceeded', code: 'rate_limit_exceeded' } }));
        return;
      }

      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
      const msgs = (body['messages'] as Array<Record<string, unknown>>) || [];
      const prompt = msgs.map((m) => (typeof m['content'] === 'string' ? m['content'] : JSON.stringify(m['content'] || ''))).join('\n');
      const tagM = prompt.match(/TAG:([A-Za-z0-9_-]+)/);
      const tag = tagM ? tagM[1]! : 't0';
      const delayM = prompt.match(/DELAY:(\d+)/);
      const delayMs = delayM ? Number(delayM[1]) : defaultDelayMs;

      state.totalRequests += 1;
      state.active += 1;
      state.maxActive = Math.max(state.maxActive, state.active);
      const rec: MockRequestRecord = {
        model: typeof body['model'] === 'string' ? body['model'] : null,
        maxTokens: body['max_tokens'],
        mct: body['max_completion_tokens'],
        prompt,
        tag,
        startAt: Date.now(),
        endAt: null,
        ticketHeader: (req.headers['x-aifs-ticket'] as string) || null,
        levelHeader: (req.headers['x-aifs-level'] as string) || null,
      };
      state.requests.push(rec);

      let released = false;
      const release = () => {
        if (released) return;
        released = true;
        state.active -= 1;
        rec.endAt = Date.now();
      };
      res.on('close', () => {
        if (!res.writableEnded) state.upstreamClientAborts += 1;
        release();
      });

      if (prompt.includes('MODE:429')) {
        await sleep(20);
        release();
        res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '7' });
        res.end(JSON.stringify({ error: { message: 'mock explicit 429', code: 'rate_limit_exceeded' } }));
        return;
      }

      if (prompt.includes('MODE:HANG')) {
        // 永不返回头与数据，直到对端断开（测空闲超时 / 断连传导）
        return;
      }

      const isTool = prompt.includes('MODE:TOOL');
      const isStream = body['stream'] === true;
      const finishReason = isTool ? 'tool_calls' : 'stop';
      const usage = { prompt_tokens: 20, completion_tokens: 6, total_tokens: 26 };

      if (isStream) {
        res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache' });
        await sleep(Math.max(10, Math.floor(delayMs / 2)));
        if (res.writableEnded || res.destroyed) return;
        res.write(`data: ${JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', model: body['model'], choices: [{ index: 0, delta: { role: 'assistant', content: isTool ? '' : 'OK ' }, finish_reason: null }] })}\n\n`);
        await sleep(Math.max(10, Math.ceil(delayMs / 2)));
        if (res.writableEnded || res.destroyed) return;
        const finalDelta = isTool
          ? { tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'demo_tool', arguments: '{"x":1}' } }] }
          : { content: tag };
        res.write(`data: ${JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', model: body['model'], choices: [{ index: 0, delta: finalDelta, finish_reason: null }] })}\n\n`);
        res.write(`data: ${JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', model: body['model'], choices: [{ index: 0, delta: {}, finish_reason: finishReason }], usage })}\n\n`);
        res.write('data: [DONE]\n\n');
        res.end();
      } else {
        await sleep(delayMs);
        if (res.writableEnded || res.destroyed) return;
        const message = isTool
          ? { role: 'assistant', content: null, tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'demo_tool', arguments: '{"x":1}' } }] }
          : { role: 'assistant', content: `OK ${tag}` };
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          id: 'c1', object: 'chat.completion', created: Math.floor(Date.now() / 1000), model: body['model'],
          choices: [{ index: 0, message, finish_reason: finishReason }],
          usage,
        }));
      }
      release();
    })().catch(() => {
      try { if (!res.writableEnded) res.destroy(); } catch { /* ignore */ }
    });
  });

  server.on('connection', (s) => {
    sockets.add(s);
    s.on('close', () => sockets.delete(s));
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const port = (server.address() as AddressInfo).port;

  return {
    url: `http://127.0.0.1:${port}/v1`,
    port,
    state,
    async close(): Promise<void> {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        for (const s of sockets) s.destroy();
      });
    },
  };
}
