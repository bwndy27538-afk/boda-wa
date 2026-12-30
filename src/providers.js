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

const BENCH_MS = 5 * 60 * 1000;
const TIMEOUT_MS = Number(process.env.LLM_TIMEOUT_MS || 14000);

function builtinRoutes() {
  const routes = [
    {
      name: 'pollinations-openai',
      url: 'https://text.pollinations.ai/openai',
      model: 'openai',
      key: null,
    },
    {
      name: 'pollinations-mistral',
      url: 'https://text.pollinations.ai/openai',
      model: 'mistral',
      key: null,
    },
  ];

  const env = process.env;
  if (env.GROQ_API_KEY) {
    routes.push({ name: 'groq', url: 'https://api.groq.com/openai/v1/chat/completions', model: env.GROQ_MODEL || 'llama-3.3-70b-versatile', key: env.GROQ_API_KEY });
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
  constructor({ routes, fetchImpl = globalThis.fetch, timeoutMs = TIMEOUT_MS } = {}) {
    this.routes = (routes || configuredRoutes()).map((r) => ({ ...r, failures: 0, benchedUntil: 0, ok: 0 }));
    this.fetch = fetchImpl;
    this.timeoutMs = timeoutMs;
    this.lastGood = null;
  }

  status() {
    return this.routes.map((r) => ({ name: r.name, model: r.model, ok: r.ok, failures: r.failures, benched: r.benchedUntil > Date.now() }));
  }

  /** Ask every route in order; return the first usable answer. */
  async complete(messages, { maxTokens = 120, temperature = 0.7 } = {}) {
    const now = Date.now();
    const order = [
      ...this.routes.filter((r) => r.benchedUntil <= now),
      ...this.routes.filter((r) => r.benchedUntil > now),
    ];

    for (const route of order) {
      try {
        const text = await this.#call(route, messages, { maxTokens, temperature });
        if (!text) throw new Error('empty completion');
        route.failures = 0;
        route.ok += 1;
        this.lastGood = route.name;
        return { text, route: route.name };
      } catch (err) {
        route.failures += 1;
        if (route.failures >= 2) route.benchedUntil = Date.now() + BENCH_MS;
        console.error(`[providers] ${route.name} failed: ${err?.message || err}`);
      }
    }
    return { text: null, route: null };
  }

  async #call(route, messages, { maxTokens, temperature }) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const headers = { 'content-type': 'application/json' };
      if (route.key) headers.authorization = `Bearer ${route.key}`;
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
      const data = await res.json();
      const choice = data?.choices?.[0]?.message?.content;
      if (typeof choice !== 'string') throw new Error('no content in response');
      return choice.trim();
    } finally {
      clearTimeout(timer);
    }
  }
}
