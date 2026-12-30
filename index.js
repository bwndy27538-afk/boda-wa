import { Store } from './src/store.js';
import { createApi } from './src/api.js';
import { Bridge } from './src/bot.js';
import { ReplyEngine } from './src/providers.js';
import { loadPersona } from './src/reply.js';

const MOCK = ['1', 'true', 'yes'].includes(String(process.env.MOCK || 'false').toLowerCase());
const PORT = Number(process.env.PORT || 8080);
const API_KEY = process.env.API_KEY || '';
const DATA_DIR = process.env.DATA_DIR || './data';

async function main() {
  const store = new Store(DATA_DIR);
  console.log(`[bridge] data dir ${DATA_DIR}, mock=${MOCK}, autoReply=${process.env.AUTO_REPLY ?? 'true'}`);

  const engine = new ReplyEngine();
  console.log(`[bridge] routes: ${engine.status().map((r) => `${r.name}(${r.model})`).join(', ')}`);

  let bot;
  if (MOCK) {
    bot = {
      isConnected: () => true,
      getPhone: () => 'mock',
      engineStatus: () => engine.status(),
      stop: async () => {},
    };
    store.setPairing('MOCK-CODE', 'mock');
  } else {
    bot = new Bridge(store, { engine, persona: loadPersona() });
  }

  const api = createApi({ store, bot, apiKey: API_KEY });
  await api.listen(PORT);
  console.log(`[bridge] api listening on :${PORT}`);

  if (!MOCK) {
    bot.startSender();
    await bot.connect();
  } else {
    setInterval(() => {
      for (;;) {
        const job = store.nextQueued();
        if (!job) break;
        store.updateOutbox(job.id, { status: 'sent', dry_run: true, sent_at: new Date().toISOString() });
        store.addEvent({ kind: 'outbound', chat_id: job.chat_id, text: job.text, dry_run: true, job_id: job.id });
      }
    }, 1500);
  }

  const shutdown = async () => {
    console.log('[bridge] shutting down');
    try {
      await bot.stop?.();
    } catch {
      /* ignore */
    }
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch((e) => {
  console.error('[bridge] fatal', e);
  process.exit(1);
});
