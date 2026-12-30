import fs from 'node:fs';
import path from 'node:path';

const MAX_EVENTS_MEMORY = 5000;
const COMPACT_AFTER_LINES = 20000;

function readJsonl(file) {
  if (!fs.existsSync(file)) return [];
  const raw = fs.readFileSync(file, 'utf8');
  const out = [];
  for (const line of raw.split('\n')) {
    const t = line.trim();
    if (!t) continue;
    try {
      out.push(JSON.parse(t));
    } catch {
      /* skip a half-written line */
    }
  }
  return out;
}

function writeAtomic(file, data) {
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, data);
  fs.renameSync(tmp, file);
}

export class Store {
  constructor(dir = process.env.DATA_DIR || './data') {
    this.dir = dir;
    fs.mkdirSync(dir, { recursive: true });
    this.statePath = path.join(dir, 'state.json');
    this.inboxPath = path.join(dir, 'inbox.jsonl');
    this.outboxPath = path.join(dir, 'outbox.jsonl');

    this.state = this.#loadState();
    this.seq = this.state.seq || 0;

    this.events = readJsonl(this.inboxPath).slice(-MAX_EVENTS_MEMORY);
    const byId = new Map();
    for (const row of readJsonl(this.outboxPath)) byId.set(row.id, row); // last write wins
    this.outbox = [...byId.values()].filter((o) => o.status === 'queued').sort((a, b) => a.id - b.id);
    this.pairing = { code: null, requestedAt: null, phone: null };
  }

  #loadState() {
    try {
      return JSON.parse(fs.readFileSync(this.statePath, 'utf8'));
    } catch {
      return { seq: 0, muted: {}, meta: {} };
    }
  }

  saveState() {
    this.state.seq = this.seq;
    writeAtomic(this.statePath, JSON.stringify(this.state, null, 2));
  }

  #nextId() {
    this.seq += 1;
    this.saveState();
    return this.seq;
  }

  #append(file, obj) {
    fs.appendFileSync(file, `${JSON.stringify(obj)}\n`);
  }

  #compact(file) {
    try {
      const lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean);
      if (lines.length > COMPACT_AFTER_LINES) {
        writeAtomic(file, `${lines.slice(-MAX_EVENTS_MEMORY).join('\n')}\n`);
      }
    } catch {
      /* ignore */
    }
  }

  /** Append an event to the readable log (inbound message, control event, sent reply). */
  addEvent(evt) {
    const event = { id: this.#nextId(), ts: new Date().toISOString(), ...evt };
    this.events.push(event);
    if (this.events.length > MAX_EVENTS_MEMORY) this.events.splice(0, this.events.length - MAX_EVENTS_MEMORY);
    this.#append(this.inboxPath, event);
    this.#compact(this.inboxPath);
    return event;
  }

  /** Events newer than a cursor, oldest first. */
  listEvents(since = 0, limit = 100) {
    return this.events.filter((e) => e.id > since).slice(0, Math.max(1, Math.min(500, limit)));
  }

  latestId() {
    return this.seq;
  }

  // ---- mute state (per chat) ----
  isMuted(chatId) {
    return Boolean(this.state.muted?.[chatId]);
  }

  mute(chatId, by = 'owner') {
    this.state.muted = this.state.muted || {};
    this.state.muted[chatId] = { at: new Date().toISOString(), by };
    this.saveState();
  }

  unmute(chatId) {
    if (this.state.muted) delete this.state.muted[chatId];
    this.saveState();
  }

  mutedList() {
    return Object.keys(this.state.muted || {});
  }

  // ---- outbound queue ----
  enqueue(item) {
    const row = {
      id: this.#nextId(),
      ts: new Date().toISOString(),
      status: 'queued',
      ...item,
    };
    this.outbox.push(row);
    this.#append(this.outboxPath, row);
    return row;
  }

  nextQueued() {
    return this.outbox.find((o) => o.status === 'queued') || null;
  }

  updateOutbox(id, patch) {
    const row = this.outbox.find((o) => o.id === id);
    if (!row) return null;
    Object.assign(row, patch);
    this.#append(this.outboxPath, row);
    if (row.status !== 'queued') {
      this.outbox = this.outbox.filter((o) => o.id !== id);
      this.#compact(this.outboxPath);
    }
    return row;
  }

  queueDepth() {
    return this.outbox.filter((o) => o.status === 'queued').length;
  }

  setPairing(code, phone) {
    this.pairing = { code, phone, requestedAt: new Date().toISOString() };
  }

  getPairing() {
    return this.pairing;
  }
}
