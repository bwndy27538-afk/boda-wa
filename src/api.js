import http from 'node:http';
import crypto from 'node:crypto';

const MAX_BODY = 64 * 1024;

function safeEqual(a, b) {
  const ha = crypto.createHash('sha256').update(String(a || '')).digest();
  const hb = crypto.createHash('sha256').update(String(b || '')).digest();
  return crypto.timingSafeEqual(ha, hb);
}

function send(res, code, obj) {
  const body = typeof obj === 'string' ? obj : JSON.stringify(obj);
  res.writeHead(code, {
    'content-type': typeof obj === 'string' ? 'text/plain; charset=utf-8' : 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) {
        reject(new Error('body too large'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new Error('invalid json'));
      }
    });
    req.on('error', reject);
  });
}

/**
 * Private log + reply endpoint.
 * Every /api route needs the key. Nothing here is public.
 */
export function createApi({ store, bot, apiKey }) {
  if (!apiKey || apiKey.length < 16) {
    throw new Error('API_KEY must be set (16+ chars)');
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const path = url.pathname.replace(/\/+$/, '') || '/';

    // Public: uptime ping only, reveals nothing.
    if (path === '/' || path === '/health') {
      return send(res, 200, 'ok');
    }

    const key = req.headers['x-api-key'] || url.searchParams.get('key') || '';
    if (!safeEqual(key, apiKey)) {
      return send(res, 401, { error: 'unauthorized' });
    }

    try {
      if (req.method === 'GET' && path === '/api/status') {
        return send(res, 200, {
          connected: bot.isConnected(),
          phone: bot.getPhone(),
          paused: Boolean(store.state.paused),
          muted: store.mutedList(),
          queue: store.queueDepth(),
          cursor: store.latestId(),
          pairing: store.getPairing(),
          uptime_s: Math.round(process.uptime()),
        });
      }

      if (req.method === 'GET' && path === '/api/pair') {
        return send(res, 200, store.getPairing());
      }

      if (req.method === 'GET' && path === '/api/messages') {
        const since = Number(url.searchParams.get('since') || 0) || 0;
        const limit = Number(url.searchParams.get('limit') || 100) || 100;
        const events = store.listEvents(since, limit);
        return send(res, 200, { events, cursor: store.latestId(), count: events.length });
      }

      if (req.method === 'POST' && path === '/api/reply') {
        const body = await readBody(req);
        const chatId = String(body.chat_id || '').trim();
        const text = String(body.text || '').trim();
        if (!chatId || !text) return send(res, 400, { error: 'chat_id and text are required' });
        if (text.length > 4000) return send(res, 400, { error: 'text too long' });
        if (store.state.paused) return send(res, 409, { error: 'bridge is paused' });
        if (store.isMuted(chatId) && !body.force) {
          return send(res, 409, { error: 'chat is muted by owner', chat_id: chatId });
        }
        const row = store.enqueue({
          chat_id: chatId,
          text,
          quoted_id: body.quoted_id || null,
          no_signature: Boolean(body.no_signature),
          source: 'api',
        });
        return send(res, 202, { id: row.id, status: 'queued', chat_id: chatId });
      }

      if (req.method === 'POST' && path === '/api/mute') {
        const body = await readBody(req);
        const chatId = String(body.chat_id || '').trim();
        if (!chatId) return send(res, 400, { error: 'chat_id required' });
        store.mute(chatId, 'api');
        return send(res, 200, { chat_id: chatId, muted: true });
      }

      if (req.method === 'POST' && path === '/api/unmute') {
        const body = await readBody(req);
        const chatId = String(body.chat_id || '').trim();
        if (!chatId) return send(res, 400, { error: 'chat_id required' });
        store.unmute(chatId);
        return send(res, 200, { chat_id: chatId, muted: false });
      }

      if (req.method === 'POST' && path === '/api/pause') {
        const body = await readBody(req);
        store.state.paused = Boolean(body.paused);
        store.saveState();
        return send(res, 200, { paused: store.state.paused });
      }

      // For a split deployment: another process can push an inbound event in.
      if (req.method === 'POST' && path === '/api/in') {
        const body = await readBody(req);
        if (!body.chat_id) return send(res, 400, { error: 'chat_id required' });
        const event = store.addEvent({
          kind: body.kind || 'inbound',
          chat_id: body.chat_id,
          chat_name: body.chat_name || null,
          sender_number: body.sender_number || null,
          sender_name: body.sender_name || null,
          text: body.text || '',
          type: body.type || 'text',
          muted: store.isMuted(body.chat_id),
          external_id: body.external_id || null,
          ts_source: body.ts || null,
        });
        return send(res, 201, { id: event.id });
      }

      return send(res, 404, { error: 'not found' });
    } catch (err) {
      return send(res, 400, { error: String(err.message || err) });
    }
  });

  return {
    listen(port = Number(process.env.PORT || 8080), host = process.env.HOST || '0.0.0.0') {
      return new Promise((resolve) => server.listen(port, host, () => resolve(server)));
    },
    server,
  };
}
