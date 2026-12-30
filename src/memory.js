import fs from 'node:fs';
import path from 'node:path';

const SAFE = /[^a-zA-Z0-9._@-]/g;

/**
 * Per-chat memory on disk.
 * One file per chat, never shared: a chat's history cannot leak into another.
 * Keeps a short rolling window plus a short summary of what fell out of it.
 */
export class ChatMemory {
  constructor(dir, { maxTurns = 12, engine = null, maxChats = 300 } = {}) {
    this.dir = dir;
    fs.mkdirSync(dir, { recursive: true });
    this.maxTurns = maxTurns;
    this.engine = engine;
    this.maxChats = maxChats;
    this.cache = new Map();
  }

  #file(chatId) {
    return path.join(this.dir, `${String(chatId).replace(SAFE, '_')}.json`);
  }

  load(chatId) {
    if (this.cache.has(chatId)) return this.cache.get(chatId);
    let data = null;
    try {
      data = JSON.parse(fs.readFileSync(this.#file(chatId), 'utf8'));
    } catch {
      /* new chat */
    }
    if (!data || typeof data !== 'object') data = { chat_id: chatId, name: null, summary: '', turns: [], updated: null };
    if (!Array.isArray(data.turns)) data.turns = [];
    this.cache.set(chatId, data);
    if (this.cache.size > this.maxChats) {
      const oldest = [...this.cache.entries()].sort((a, b) => String(a[1].updated || '').localeCompare(String(b[1].updated || '')))[0];
      if (oldest && oldest[0] !== chatId) this.cache.delete(oldest[0]);
    }
    return data;
  }

  save(chatId) {
    const data = this.load(chatId);
    data.updated = new Date().toISOString();
    const file = this.#file(chatId);
    const tmp = `${file}.tmp`;
    try {
      fs.writeFileSync(tmp, JSON.stringify(data));
      fs.renameSync(tmp, file);
    } catch (e) {
      console.error('[memory] save failed', e?.message || e);
    }
  }

  setName(chatId, name) {
    const clean = String(name || '').replace(/\s+/g, ' ').trim().slice(0, 60);
    if (!clean) return;
    const data = this.load(chatId);
    if (data.name !== clean) {
      data.name = clean;
      this.save(chatId);
    }
  }

  async addTurn(chatId, role, content) {
    const data = this.load(chatId);
    const text = String(content || '').replace(/\s+/g, ' ').trim().slice(0, 500);
    if (!text) return;
    data.turns.push({ role, content: text, ts: new Date().toISOString() });
    if (data.turns.length > this.maxTurns) await this.compact(chatId);
    else this.save(chatId);
  }

  /** Fold the oldest turns into the summary so the window stays small. */
  async compact(chatId) {
    const data = this.load(chatId);
    const drop = data.turns.splice(0, Math.max(2, Math.floor(this.maxTurns / 2)));
    const transcript = drop.map((t) => `${t.role === 'user' ? 'هو' : 'أنا'}: ${t.content}`).join('\n');
    if (this.engine) {
      try {
        const res = await this.engine.complete(
          [
            {
              role: 'system',
              content:
                'لخص المحادثة دي في سطرين بالمصري: مين اللي بيكلم، محتاج ايه، وأي حاجة اتوعدت أو اترفضت أو رقم/ميعاد اتقال. من غير مقدمات.',
            },
            { role: 'user', content: `${data.summary ? `${data.summary}\n` : ''}${transcript}` },
          ],
          { maxTokens: 220, temperature: 0.3 },
        );
        if (res.text) data.summary = res.text.replace(/\s+/g, ' ').trim().slice(0, 700);
      } catch {
        /* keep the old summary */
      }
    }
    this.save(chatId);
  }

  /** What this chat contributes to the prompt. */
  promptBlock(chatId, window = 8) {
    const data = this.load(chatId);
    const lines = [];
    if (data.name) lines.push(`اللي بيكلمك اسمه: ${data.name}`);
    if (data.summary) lines.push(`ملخص الكلام اللي فات مع الشخص ده: ${data.summary}`);
    return {
      context: lines.join('\n'),
      turns: data.turns.slice(-window).map((t) => ({ role: t.role, content: t.content })),
    };
  }

  stats(chatId) {
    const d = this.load(chatId);
    return { turns: d.turns.length, summary_chars: (d.summary || '').length, name: d.name };
  }
}
