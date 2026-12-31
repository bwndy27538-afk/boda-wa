/**
 * Multi-route LLM failover.
 *
 * Routes are OpenAI-compatible chat-completion endpoints. They are tried in
 * order; a route that fails twice in a row is benched for a while so one dead
 * key or exhausted quota cannot keep costing latency on every message.
 *
 * Configure with LLM_ROUTES (JSON array) or rely on the built-in free route
 * plus any provider key present in the environment.
 */

import https from 'node:https';

const BENCH_MS = 5 * 60 * 1000;
// One keep-alive agent for every route: the TLS handshake is what makes the
// first reply after a quiet spell slow (measured 3s cold, 0.4s warm on the host).
const AGENT = new https.Agent({ keepAlive: true, keepAliveMsecs: 120000, maxSockets: 8 });

function postJson(url, headers, payload, timeoutMs) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const body = JSON.stringify(payload);
    const req = https.request(
      {
        hostname: u.hostname,
        path: `${u.pathname}${u.search}`,
        method: 'POST',
        headers: { ...headers, 'content-length': Buffer.byteLength(body) },
        agent: AGENT,
        timeout: timeoutMs,
      },
      (res) => {
        let data = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => (data += chunk));
        res.on('end', () => {
          if (res.statusCode < 200 || res.statusCode >= 300) return reject(new Error(`HTTP ${res.statusCode}`));
          try {
            resolve(JSON.parse(data));
          } catch {
            reject(new Error('bad json'));
          }
        });
      },
    );
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
    req.end(body);
  });
}
const TIMEOUT_MS = Number(process.env.LLM_TIMEOUT_MS || 14000);
const ATTEMPTS = Number(process.env.LLM_ATTEMPTS || 3);

function builtinRoutes() {
  // Keyed providers first: they answer, pollinations is only a last resort.
  const routes = [];
  const env = process.env;
  if (env.GROQ_API_KEY) {
    routes.push({ name: 'groq', url: 'https://api.groq.com/openai/v1/chat/completions', model: env.GROQ_MODEL || 'openai/gpt-oss-120b', key: env.GROQ_API_KEY });
    // a second Groq model on the same key: a model that is busy or retired must not silence the bot
    routes.push({ name: 'groq-backup', url: 'https://api.groq.com/openai/v1/chat/completions', model: env.GROQ_BACKUP_MODEL || 'openai/gpt-oss-20b', key: env.GROQ_API_KEY });
    routes.push({ name: 'groq-qwen', url: 'https://api.groq.com/openai/v1/chat/completions', model: env.GROQ_THIRD_MODEL || 'qwen/qwen3.8-27b', key: env.GROQ_API_KEY });
  }
  if (env.CEREBRAS_API_KEY) {
    routes.push({ name: 'cerebras', url: 'https://api.cerebras.ai/v1/chat/completions', model: env.CEREBRAS_MODEL || 'llama3.1-8b', key: env.CEREBRAS_API_KEY });
  }
  if (env.OPENROUTER_API_KEY) {
    routes.push({ name: 'openrouter', url: 'https://openrouter.ai/api/v1/chat/completions', model: env.OPENROUTER_MODEL || 'meta-llama/llama-3.3-70b-instruct:free', key: env.OPENROUTER_API_KEY });
  }
  if (env.GEMINI_API_KEY) {
    routes.push({ name: 'gemini', url: 'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions', model: env.GEMINI_MODEL || 'gemini-2.0-flash', key: env.GEMINI_API_KEY });
  }
  if (env.OPENAI_API_KEY) {
    routes.push({ name: 'openai', url: 'https://api.openai.com/v1/chat/completions', model: env.OPENAI_MODEL || 'gpt-4o-mini', key: env.OPENAI_API_KEY });
  }
  routes.push({ name: 'pollinations-openai', url: 'https://text.pollinations.ai/openai', model: 'openai', key: null });
  routes.push({ name: 'pollinations-mistral', url: 'https://text.pollinations.ai/openai', model: 'mistral', key: null });
  return routes;
}

function configuredRoutes() {
  if (process.env.LLM_ROUTES) {
    try {
      const parsed = JSON.parse(process.env.LLM_ROUTES);
      if (Array.isArray(parsed) && parsed.length) return parsed;
    } catch {
      console.error('[providers] LLM_ROUTES is not valid JSON, using built-ins');
    }
  }
  return builtinRoutes();
}

export class ReplyEngine {
  constructor({ routes, fetchImpl = null, timeoutMs = TIMEOUT_MS } = {}) {
    this.routes = (routes || configuredRoutes()).map((r) => ({ ...r, failures: 0, benchedUntil: 0, ok: 0 }));
    this.fetch = fetchImpl;
    this.timeoutMs = timeoutMs;
    this.lastGood = null;
  }

  status() {
    return this.routes.map((r) => ({ name: r.name, model: r.model, ok: r.ok, failures: r.failures, benched: r.benchedUntil > Date.now() }));
  }

  /**
   * Ask every route in order; each route gets a few attempts before the next
   * one is tried, so a single blip never reaches the person as a holding line.
   */
  async complete(messages, { maxTokens = 120, temperature = 0.7, attempts = ATTEMPTS } = {}) {
    const now = Date.now();
    const order = [
      ...this.routes.filter((r) => r.benchedUntil <= now),
      ...this.routes.filter((r) => r.benchedUntil > now),
    ];

    for (const route of order) {
      for (let attempt = 1; attempt <= attempts; attempt += 1) {
        try {
          const text = await this.#call(route, messages, { maxTokens, temperature });
          if (!text) throw new Error('empty completion');
          route.failures = 0;
          route.ok += 1;
          this.lastGood = route.name;
          return { text, route: route.name };
        } catch (err) {
          const message = err?.message || String(err);
          console.error(`[providers] ${route.name} attempt ${attempt}/${attempts} failed: ${message}`);
          const retryable = !/HTTP 4(00|01|03|04)/.test(message);
          if (attempt === attempts || !retryable) break;
          await new Promise((r) => setTimeout(r, 300 * attempt));
        }
      }
      route.failures += 1;
      if (route.failures >= 2) route.benchedUntil = Date.now() + BENCH_MS;
    }
    return { text: null, route: null };
  }

  async #call(route, messages, { maxTokens, temperature }) {
    const headers = { 'content-type': 'application/json' };
    if (route.key) headers.authorization = `Bearer ${route.key}`;
    if (this.fetch) {
      // injected transport (tests, or a caller that wants its own fetch)
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), this.timeoutMs);
      try {
        const res = await this.fetch(route.url, {
          method: 'POST',
          headers,
          signal: controller.signal,
          body: JSON.stringify({
            model: route.model,
            messages,
            max_tokens: maxTokens,
            temperature,
            ...(route.extra || {}),
          }),
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const body = await res.json();
        const choice = body?.choices?.[0]?.message?.content;
        if (typeof choice !== 'string') throw new Error('no content in response');
        return choice.trim();
      } finally {
        clearTimeout(timer);
      }
    }
    const data = await postJson(
      route.url,
      headers,
      {
        model: route.model,
        messages,
        max_tokens: maxTokens,
        temperature,
        ...(route.extra || {}),
      },
      this.timeoutMs,
    );
    const choice = data?.choices?.[0]?.message?.content;
    if (typeof choice !== 'string') throw new Error('no content in response');
    return choice.trim();
  }

  /** Keep the connection to the model warm so the first reply is not a cold start. */
  async warm() {
    const route = this.routes.find((r) => r.benchedUntil <= Date.now());
    if (!route) return false;
    try {
      await this.#call(route, [{ role: 'user', content: 'ping' }], { maxTokens: 1, temperature: 0 });
      return true;
    } catch {
      return false;
    }
  }
}
