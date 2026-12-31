import makeWASocket, {
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion,
  isJidGroup,
  isJidBroadcast,
  isJidNewsletter,
  jidNormalizedUser,
  delay,
} from '@whiskeysockets/baileys';
import pino from 'pino';
import path from 'node:path';
import fs from 'node:fs';
import { extractContent, phoneFromJid, jidDomain } from './text.js';
import { parseControl } from './commands.js';
import { generateReply, loadPersona, loadFacts } from './reply.js';
import { ReplyEngine } from './providers.js';
import { ChatMemory } from './memory.js';
import { parseSongRequest, searchTracks, downloadTrack, pickBest, formatDuration } from './songs.js';

const MAX_AGE_SECONDS = Number(process.env.MAX_AGE_SECONDS || 150);
const MIN_GAP_MS = Number(process.env.MIN_GAP_MS || 5000);
const MAX_PER_HOUR = Number(process.env.MAX_PER_HOUR || 40);
// Every DM is copied into his own chat so he sees who wrote and what they said.
// The prefix marks our own copy so the bridge never answers it as if he wrote it.
const FORWARD_PREFIX = '\u{1F4E9} رسالة ليك من';

export class Bridge {
  constructor(store, config = {}) {
    this.store = store;
    const dataDir = config.dataDir || process.env.DATA_DIR || './data';
    this.cfg = {
      ownerNumber: String(config.ownerNumber || process.env.OWNER_NUMBER || '').replace(/\D/g, ''),
      signature: config.signature ?? process.env.SIGNATURE ?? '*𝐵𝑜𝑑𝑎*',
      allowGroups: String(config.allowGroups ?? process.env.ALLOW_GROUPS ?? 'false') === 'true',
      dryRun: String(config.dryRun ?? process.env.DRY_RUN ?? 'false') === 'true',
      autoReply: String(config.autoReply ?? process.env.AUTO_REPLY ?? 'true') === 'true',
      placeholder: String(config.placeholder ?? process.env.PLACEHOLDER ?? 'true') === 'true',
      forward: String(config.forward ?? process.env.FORWARD ?? 'true') === 'true',
      dataDir,
      authDir: config.authDir || path.join(dataDir, 'auth'),
    };
    this.engine = config.engine || new ReplyEngine();
    this.persona = config.persona || loadPersona();
    this.facts = config.facts ?? loadFacts();
    this.sock = null;
    this.connected = false;
    this.phone = null;
    this.selfJids = new Set();
    this.seen = new Set();
    this.sentIds = new Set();
    this.recent = new Map();
    this.groupNames = new Map();
    this.pairAttempts = 0;
    this.stopped = false;
    this.sendTimer = null;
    this.chatState = new Map(); // chatId -> { chain, lastAt, hourStart, hourCount }
    this.memory = new ChatMemory(path.join(dataDir, 'memory'), { maxTurns: 12, engine: this.engine });
  }

  isConnected() {
    return this.connected;
  }

  getPhone() {
    return this.phone;
  }

  engineStatus() {
    return this.engine?.status?.() || [];
  }

  #remember(id) {
    if (!id) return;
    this.seen.add(id);
    if (this.seen.size > 2000) {
      [...this.seen].slice(0, 1000).forEach((d) => this.seen.delete(d));
    }
  }

  async #chatName(jid) {
    if (isJidGroup(jid)) {
      if (this.groupNames.has(jid)) return this.groupNames.get(jid);
      try {
        const meta = await this.sock.groupMetadata(jid);
        this.groupNames.set(jid, meta?.subject || null);
        return meta?.subject || null;
      } catch {
        return null;
      }
    }
    return null;
  }

  #isSelfChat(jid) {
    return this.selfJids.has(jidNormalizedUser(jid));
  }

  async connect() {
    const { state, saveCreds } = await useMultiFileAuthState(this.cfg.authDir);
    let version;
    try {
      ({ version } = await fetchLatestBaileysVersion());
    } catch {
      version = undefined;
    }

    const sock = makeWASocket({
      version,
      auth: state,
      logger: pino({ level: process.env.LOG_LEVEL || 'silent' }),
      printQRInTerminal: false,
      syncFullHistory: false,
      markOnlineOnConnect: false,
      browser: ['Boda Bridge', 'Chrome', '1.0.0'],
      generateHighQualityLinkPreview: false,
      getMessage: async () => undefined,
    });
    this.sock = sock;

    sock.ev.on('creds.update', saveCreds);

    sock.ev.on('connection.update', async (update) => {
      const { connection, lastDisconnect } = update;
      if (connection === 'open') {
        this.connected = true;
        this.phone = phoneFromJid(jidNormalizedUser(sock.user?.id));
        this.selfJids = new Set([jidNormalizedUser(sock.user?.id)].filter(Boolean));
        if (sock.user?.lid) this.selfJids.add(jidNormalizedUser(sock.user.lid));
        this.store.setPairing(null, this.phone);
        this.store.state.meta = { ...(this.store.state.meta || {}), phone: this.phone, connectedAt: new Date().toISOString() };
        this.store.saveState();
        this.store.addEvent({ kind: 'control', event: 'connected', text: `connected as ${this.phone}` });
        console.log(`[bridge] connected as ${this.phone}`);
        this.#startMaintenance();
      }
      if (connection === 'close') {
        this.connected = false;
        const code = lastDisconnect?.error?.output?.statusCode;
        const loggedOut = code === DisconnectReason.loggedOut;
        console.log(`[bridge] connection closed (${code || 'unknown'})`);
        this.store.addEvent({ kind: 'control', event: loggedOut ? 'logged_out' : 'disconnected', text: `code ${code || 'unknown'}` });
        if (loggedOut) {
          console.log('[bridge] logged out - delete data/auth and pair again');
          return;
        }
        if (!this.stopped) {
          await delay(3000);
          this.connect().catch((e) => console.error('[bridge] reconnect failed', e?.message || e));
        }
      }
    });

    sock.ev.on('messages.upsert', async ({ messages, type }) => {
      if (type !== 'notify') return;
      for (const msg of messages) {
        try {
          await this.handleMessage(msg);
        } catch (e) {
          console.error('[bridge] handle error', e?.message || e);
        }
      }
    });

    if (!state.creds.registered) {
      await this.requestPairing();
    }

    return sock;
  }

  async requestPairing() {
    if (!this.cfg.ownerNumber) {
      console.log('[bridge] no OWNER_NUMBER set - cannot request a pairing code');
      return;
    }
    if (this.pairAttempts >= 5) {
      console.log('[bridge] pairing attempts exhausted; restart to try again');
      return;
    }
    this.pairAttempts += 1;
    try {
      await delay(2000);
      const code = await this.sock.requestPairingCode(this.cfg.ownerNumber);
      this.store.setPairing(code, this.cfg.ownerNumber);
      this.store.addEvent({ kind: 'control', event: 'pairing_code', text: String(code) });
      console.log(`[bridge] PAIRING CODE: ${code}`);
    } catch (e) {
      console.log(`[bridge] pairing code failed: ${e?.message || e}`);
    }
  }

  async handleMessage(msg) {
    const key = msg.key || {};
    if (!key.remoteJid || !key.id) return;
    if (this.seen.has(key.id) || this.sentIds.has(key.id)) return;
    this.#remember(key.id);

    const jid = key.remoteJid;
    if (isJidBroadcast(jid) || isJidNewsletter(jid) || jid === 'status@broadcast') return;

    const content = extractContent(msg.message);
    if (!content) return;

    const fromMe = Boolean(key.fromMe);
    const isGroup = isJidGroup(jid);
    const self = this.#isSelfChat(jid);
    const tsSeconds = Number(msg.messageTimestamp || 0);
    const ageSeconds = tsSeconds ? Math.floor(Date.now() / 1000) - tsSeconds : 0;
    const stale = ageSeconds > MAX_AGE_SECONDS;

    this.recent.set(key.id, msg);
    if (this.recent.size > 300) this.recent.delete(this.recent.keys().next().value);

    // Owner control phrases, from his own messages, in any chat.
    if (fromMe) {
      // Our own forward copies must never be answered as if he wrote them.
      if (self && String(content.text || '').trim().startsWith(FORWARD_PREFIX)) return;
      const control = parseControl(content.text);
      if (control) {
        this.applyControl(control, jid, content.text);
        return;
      }
    }
    // His song request counts wherever he types it: his own chat, or a chat with a friend.
    if (fromMe && !isGroup) {
      const want = parseSongRequest(content.text);
      if (want) {
        this.store.addEvent({ kind: 'control', event: 'branch', chat_id: jid, text: `song: ${want.query || '(no name)'}`.slice(0, 90) });
        await this.handleSong(jid, want).catch((e) => console.log(`[song] failed: ${e?.message || e}`));
        return;
      }
    }
    if (fromMe && !self) {
      // Visible in the log so a command typed in a friend's chat is never a mystery.
      if (/بودا|اغني|أغني|اسكت|اتكلم/.test(String(content.text || ''))) {
        this.store.addEvent({ kind: 'control', event: 'branch', chat_id: jid, text: `own message, no handler: ${String(content.text).slice(0, 60)}` });
      }
      return; // his own outgoing message to someone else
    }

    const participant = key.participant || (isGroup ? null : jid);
    const altJid = key.participantAlt || key.remoteJidAlt || null;
    const phoneJid = jidDomain(jid) === 'lid' && altJid ? altJid : participant;
    const senderNumber = phoneFromJid(phoneJid) || (jidDomain(jid) === 's.whatsapp.net' ? phoneFromJid(jid) : null);

    this.memory.setName(jid, msg.pushName);
    // Muted only means "do not answer". Reading and remembering continues, so a
    // muted chat still has full context the moment it is unmuted.
    if (!isGroup) await this.memory.addTurn(jid, 'user', content.text);
    const event = this.store.addEvent({
      kind: 'inbound',
      chat_id: jid,
      chat_name: await this.#chatName(jid),
      sender_number: senderNumber,
      sender_name: (String(msg.pushName || '').replace(/\s+/g, ' ').trim().slice(0, 60)) || null,
      text: content.text,
      type: content.kind,
      is_group: isGroup,
      from_owner: fromMe && self,
      muted: this.store.isMuted(jid),
      stale,
      external_id: key.id,
      ts_source: tsSeconds ? new Date(tsSeconds * 1000).toISOString() : null,
      lid: jidDomain(jid) === 'lid' ? jid : null,
    });
    console.log(`[bridge] in  ${event.id} ${senderNumber || jid} : ${String(content.text).slice(0, 60)}`);

    if (this.cfg.forward && !isGroup && !self && !fromMe) {
      await this.forwardToOwner({ senderName: msg.pushName, senderNumber, text: content.text }).catch(() => {});
    }

    const presenceJids = [jid];
    for (const alt of [key.remoteJidAlt, key.participantAlt]) {
      if (alt && !presenceJids.includes(alt)) presenceJids.push(alt);
    }
    // Someone else asking for a song in a one-to-one chat gets the song, not a chat reply.
    if (!fromMe && !isGroup && !self) {
      const want = parseSongRequest(content.text);
      if (want) {
        this.store.addEvent({ kind: 'control', event: 'branch', chat_id: jid, text: `song (from them): ${want.query || '(no name)'}`.slice(0, 90) });
        await this.handleSong(jid, want).catch((e) => console.log(`[song] failed: ${e?.message || e}`));
        return;
      }
    }

    await this.maybeAutoReply({ jid, content, senderName: msg.pushName, isSelf: self, isGroup, stale, quotedId: key.id, eventId: event.id, presenceJids });
  }

  /** "هات اغنيه ..." in his own chat: find the track and send it as an audio file. */
  async handleSong(jid, { query }) {
    const say = (text) => this.sock.sendMessage(jid, { text: `${text}\n\n${this.cfg.signature}` });
    if (!query) {
      await say('اكتب اسم الأغنية أو المطرب بعد "هات اغنيه"');
      return;
    }
    // A bar that visibly fills while it works, the way Cosmos did it.
    let progress = null;
    let lastEdit = 0;
    const bar = (ratio) => {
      const filled = Math.max(0, Math.min(5, Math.round(ratio * 5)));
      return `🎧 بحمل ${'▰'.repeat(filled)}${'▱'.repeat(5 - filled)} ${Math.round(ratio * 100)}%`;
    };
    const step = async (ratio, note = '', force = false) => {
      const now = Date.now();
      if (!force && now - lastEdit < 700) return;
      lastEdit = now;
      const text = `${bar(ratio)}${note ? `\n${note}` : ''}`;
      try {
        if (!progress) progress = await this.sock.sendMessage(jid, { text });
        else await this.sock.sendMessage(jid, { text, edit: progress.key });
      } catch {
        progress = null;
      }
    };
    await step(0.05, 'بدور عليها', true);
    let results = [];
    try {
      results = await searchTracks(query, 10);
    } catch (e) {
      this.store.addEvent({ kind: 'alert', chat_id: jid, text: `song search failed: ${e?.message || e}` });
    }
    const track = pickBest(results, query);
    if (!track) {
      await step(1, 'مش لاقيها', true);
      await say('مش لاقي الأغنية دي، جرب اسم تاني');
      if (progress) await this.sock.sendMessage(jid, { delete: progress.key }).catch(() => {});
      return;
    }
    await step(0.2, `لاقيتها: ${track.title.slice(0, 40)}`, true);
    this.store.addEvent({ kind: 'control', event: 'song', chat_id: jid, text: `${track.title} — ${track.artist}`.slice(0, 100) });
    let audio;
    try {
      audio = await downloadTrack(track.id, (ratio) => {
        step(0.2 + ratio * 0.75, 'بجيب الملف').catch(() => {});
      });
    } catch (e) {
      this.store.addEvent({ kind: 'alert', chat_id: jid, text: `song download failed: ${e?.message || e}` });
      await say('مش لاقيها تنزل دلوقتي، جرب تاني');
      return;
    }
    await step(0.99, 'خلصت، ببعتلك', true);
    const details = `🎵 ${track.title}\n👤 ${track.artist}\n⏱️ ${formatDuration(track.seconds)}`;
    if (track.artwork) {
      await this.sock
        .sendMessage(jid, { image: { url: track.artwork }, caption: details })
        .catch(() => this.sock.sendMessage(jid, { text: details }));
    } else {
      await this.sock.sendMessage(jid, { text: details });
    }
    const fileName = `${(track.title || 'song').replace(/[\\/:*?"<>|]/g, ' ').trim().slice(0, 60)}.${audio.ext}`;
    await this.sock.sendMessage(jid, {
      audio: audio.buffer,
      mimetype: audio.mime,
      fileName,
      ptt: false,
    });
    if (progress) await this.sock.sendMessage(jid, { delete: progress.key }).catch(() => {});
    this.store.addEvent({ kind: 'control', event: 'song_sent', chat_id: jid, text: `${track.title.slice(0, 50)} ${(audio.buffer.length / 1e6).toFixed(1)}MB` });
  }

  /**
   * Housekeeping that keeps the bot answering.
   * Baileys writes a file per key; left alone the auth folder reached 116k files
   * and filled the host disk, which is what stopped the bot dead this afternoon.
   * The model connection is warmed on the same timer so the first reply after a
   * quiet spell is not a cold start (3s cold vs 0.4s warm, measured on the host).
   */
  #startMaintenance() {
    if (this.maintenance) return;
    const prune = () => {
      try {
        const dir = this.cfg.authDir;
        if (!fs.existsSync(dir)) return 0;
        let removed = 0;
        for (const name of fs.readdirSync(dir)) {
          if (name.startsWith('message-secret-') || name.startsWith('lid-mapping-')) {
            try {
              fs.unlinkSync(path.join(dir, name));
              removed += 1;
            } catch {
              // file already gone
            }
          }
        }
        if (removed) {
          this.store.addEvent({ kind: 'control', event: 'pruned', text: `${removed} session cache files` });
          console.log(`[maint] pruned ${removed} session cache files`);
        }
        return removed;
      } catch (e) {
        console.log(`[maint] prune failed: ${e?.message || e}`);
        return 0;
      }
    };
    prune();
    const pruneTimer = setInterval(prune, 20 * 60 * 1000);
    const warmTimer = setInterval(() => {
      if (this.engine && typeof this.engine.warm === 'function') this.engine.warm().catch(() => {});
    }, 4 * 60 * 1000);
    pruneTimer.unref?.();
    warmTimer.unref?.();
    this.maintenance = { prune, pruneTimer, warmTimer };
  }

  /** Copy an incoming DM into his own chat: who wrote, their number, what they said. */
  async forwardToOwner({ senderName, senderNumber, text }) {
    if (!this.cfg.ownerNumber || !this.sock) return null;
    const target = `${this.cfg.ownerNumber}@s.whatsapp.net`;
    const who = `${String(senderName || 'حد').replace(/\s+/g, ' ').trim().slice(0, 60)}${senderNumber ? ` (+${String(senderNumber).replace(/^\+/, '')})` : ''}`;
    const body = `${FORWARD_PREFIX} ${who}\n${String(text || '').slice(0, 800)}`;
    const sent = await this.sock.sendMessage(target, { text: body });
    if (sent?.key?.id) this.sentIds.add(sent.key.id);
    this.store.addEvent({ kind: 'control', event: 'forwarded', chat_id: target, text: who.slice(0, 80) });
    return sent;
  }

  /** Decide whether this message deserves an automatic answer, then answer it. */
  async maybeAutoReply({ jid, content, senderName, isSelf, isGroup, stale, quotedId, eventId, presenceJids }) {
    if (!this.cfg.autoReply) return;
    if (this.store.state.paused) return;
    if (stale) return;
    if (isGroup && !this.cfg.allowGroups) return;
    if (this.store.isMuted(jid)) return;
    if (!content.text || content.text.trim().length === 0) return;
    if (!['text', 'button', 'image', 'video', 'document'].includes(content.kind)) return;

    const state = this.#chatState(jid);
    const now = Date.now();
    if (now - state.hourStart > 3600_000) {
      state.hourStart = now;
      state.hourCount = 0;
    }
    if (state.hourCount >= MAX_PER_HOUR) {
      this.store.addEvent({ kind: 'alert', chat_id: jid, text: `تجاوز حد الردود في الساعة (${MAX_PER_HOUR}) - مش هرد`, event_ref: eventId });
      return;
    }
    state.hourCount += 1;

    // Serialise replies per chat and keep a human-looking gap.
    state.chain = (state.chain || Promise.resolve()).then(async () => {
      const wait = Math.max(0, state.lastAt + MIN_GAP_MS - Date.now());
      if (wait > 0) await delay(wait);
      state.lastAt = Date.now();

      const memory = this.memory.promptBlock(jid);
      const typing = this.startTyping(presenceJids && presenceJids.length ? presenceJids : [jid]);
      const progress = this.cfg.placeholder ? await this.startProgress(jid) : { key: null, stop: () => {} };
      const placeholder = progress.key;
      let result;
      try {
        result = await generateReply(this.engine, this.persona, {
          text: content.text,
          senderName,
          isSelf,
          recent: memory.turns,
          memory,
          facts: this.facts,
          signature: this.cfg.signature,
        });
      } finally {
        progress.stop();
        await typing.stop();
      }

      let ok = false;
      const body = this.formatBody(result.text);
      if (placeholder && body) {
        ok = await this.editPlaceholder(jid, placeholder, body);
        if (ok) {
          this.store.addEvent({ kind: 'outbound', chat_id: jid, text: body, edited: true, route: result.route, fallback: result.fallback, reason: result.reason });
        } else {
          await this.deleteMessage(jid, placeholder);
        }
      }
      if (!ok) {
        ok = await this.sendNow(jid, result.text, { quotedId, meta: { route: result.route, fallback: result.fallback, reason: result.reason } });
      }
      if (ok) {
        await this.memory.addTurn(jid, 'assistant', result.text);
        if (result.fallback) {
          this.store.addEvent({ kind: 'alert', chat_id: jid, text: `رد تلقائي احتياطي (${result.reason || 'unknown'})`, event_ref: eventId });
        }
      }
    }).catch((e) => console.error('[bridge] auto reply failed', e?.message || e));

    return state.chain;
  }

  #chatState(jid) {
    if (!this.chatState.has(jid)) {
      this.chatState.set(jid, { chain: Promise.resolve(), lastAt: 0, hourStart: Date.now(), hourCount: 0 });
    }
    return this.chatState.get(jid);
  }

  applyControl(control, jid, rawText) {
    if (control === 'mute') this.store.mute(jid);
    else this.store.unmute(jid);

    const event = this.store.addEvent({ kind: 'control', event: control, chat_id: jid, text: rawText, muted: this.store.isMuted(jid) });
    console.log(`[bridge] ${control} -> ${jid}`);

    if (this.cfg.autoReply) {
      const line = control === 'mute' ? 'سكتت ي روحي' : 'حاضر ي روحي';
      this.sendNow(jid, line, { meta: { source: 'control', event_ref: event.id } });
    }
  }

  /** Show the typing bar while the reply is being produced. */
  startTyping(jids) {
    const self = this;
    const targets = (Array.isArray(jids) ? jids : [jids]).filter(Boolean);
    const started = Date.now();
    let timer = null;
    const beat = () => {
      for (const jid of targets) {
        Promise.resolve(this.sock?.sendPresenceUpdate?.('composing', jid)).catch((e) => {
          this.store.addEvent({ kind: 'alert', chat_id: jid, text: `presence failed: ${e?.message || e}` });
        });
      }
    };
    if (this.sock && !this.cfg.dryRun) {
      for (const jid of targets) {
        Promise.resolve(this.sock.presenceSubscribe?.(jid)).catch(() => {});
      }
      if (!this.presenceDiag) this.presenceDiag = new Set();
      if (!this.presenceDiag.has(targets[0])) {
        this.presenceDiag.add(targets[0]);
        this.store.addEvent({ kind: 'control', event: 'presence_start', chat_id: targets[0], text: `composing -> ${targets.join(' , ')}` });
      }
      beat();
      timer = setInterval(beat, 4000);
      if (timer.unref) timer.unref();
    }
    return {
      async stop(minMs = 2000, maxMs = 25000) {
        const elapsed = Date.now() - started;
        const wait = Math.max(0, Math.min(minMs - elapsed, maxMs - elapsed));
        if (wait > 0) await delay(wait);
        if (timer) clearInterval(timer);
        for (const jid of targets) {
          try {
            await self.sock?.sendPresenceUpdate?.('paused', jid);
          } catch {
            /* presence is cosmetic */
          }
        }
      },
    };
  }


  formatBody(text, noSignature = false) {
    let body = String(text || '').trim();
    if (!body) return '';
    if (!noSignature && this.cfg.signature && !body.endsWith(this.cfg.signature)) {
      body = `${body}\n\n${this.cfg.signature}`;
    }
    return body;
  }

  /** A visible placeholder that will turn into the reply, so he can watch it. */
  async sendPlaceholder(jid, text = '…') {
    if (!this.sock || this.cfg.dryRun) return null;
    try {
      const sent = await this.sock.sendMessage(jid, { text });
      if (sent?.key?.id) this.sentIds.add(sent.key.id);
      this.store.addEvent({ kind: 'control', event: 'placeholder', chat_id: jid, text: sent?.key?.id || 'no id' });
      return sent?.key || null;
    } catch (e) {
      this.store.addEvent({ kind: 'alert', chat_id: jid, text: `placeholder failed: ${e?.message || e}` });
      return null;
    }
  }

  /**
   * The loading bubble: one real message whose bar fills, then turns into the
   * answer. He sees it on his own screen, unlike the native typing indicator.
   */
  async startProgress(jid) {
    const steps = ['▰▱▱▱▱', '▰▰▱▱▱', '▰▰▰▱▱', '▰▰▰▰▱', '▰▰▰▰▰'];
    const key = await this.sendPlaceholder(jid, `بيكتب ${steps[0]}`);
    if (!key) return { key: null, stop: () => {} };
    let i = 0;
    const timer = setInterval(() => {
      i = Math.min(i + 1, steps.length - 1);
      this.editPlaceholder(jid, key, `بيكتب ${steps[i]}`).catch(() => {});
    }, 1200);
    if (timer.unref) timer.unref();
    return {
      key,
      stop: () => clearInterval(timer),
    };
  }

  /** Rewrite the placeholder into the real answer. */
  async editPlaceholder(jid, key, text) {
    if (!this.sock || this.cfg.dryRun) return false;
    try {
      await this.sock.sendMessage(jid, { text, edit: key });
      this.store.addEvent({ kind: 'control', event: 'placeholder_edited', chat_id: jid, text: String(text).slice(0, 40) });
      return true;
    } catch (e) {
      this.store.addEvent({ kind: 'alert', chat_id: jid, text: `edit failed: ${e?.message || e}` });
      return false;
    }
  }

  async deleteMessage(jid, key) {
    if (!this.sock || this.cfg.dryRun) return false;
    try {
      await this.sock.sendMessage(jid, { delete: key });
      return true;
    } catch {
      return false;
    }
  }

  /** Send one message right now. Returns true when it went out. */
  async sendNow(jid, text, { quotedId = null, noSignature = false, meta = {} } = {}) {
    let body = String(text || '').trim();
    if (!body) return false;
    if (!noSignature && this.cfg.signature && !body.endsWith(this.cfg.signature)) {
      body = `${body}\n\n${this.cfg.signature}`;
    }
    if (isJidGroup(jid) && !this.cfg.allowGroups) {
      this.store.addEvent({ kind: 'outbound_failed', chat_id: jid, text: body, error: 'groups disabled' });
      return false;
    }
    if (this.cfg.dryRun || !this.sock) {
      this.store.addEvent({ kind: 'outbound', chat_id: jid, text: body, dry_run: true, ...meta });
      console.log(`[bridge] DRY RUN -> ${jid}: ${body}`);
      return true;
    }
    try {
      const quoted = quotedId ? this.recent.get(quotedId) : undefined;
      const sent = await this.sock.sendMessage(jid, { text: body }, quoted ? { quoted } : {});
      if (sent?.key?.id) this.sentIds.add(sent.key.id);
      this.store.addEvent({ kind: 'outbound', chat_id: jid, text: body, wa_id: sent?.key?.id || null, ...meta });
      console.log(`[bridge] out -> ${jid}`);
      return true;
    } catch (e) {
      this.store.addEvent({ kind: 'outbound_failed', chat_id: jid, text: body, error: String(e?.message || e), ...meta });
      console.error(`[bridge] send failed: ${e?.message || e}`);
      return false;
    }
  }

  /** Drain replies queued through the API (manual replies from the owner's agent). */
  async flush() {
    if (!this.connected || this.store.state.paused) return;
    for (;;) {
      const job = this.store.nextQueued();
      if (!job) return;
      if (this.store.isMuted(job.chat_id) && job.source !== 'control') {
        this.store.updateOutbox(job.id, { status: 'failed', error: 'chat muted by owner' });
        continue;
      }
      const ok = await this.sendNow(job.chat_id, job.text, {
        quotedId: job.quoted_id,
        noSignature: job.no_signature,
        meta: { job_id: job.id, source: job.source || 'api' },
      });
      this.store.updateOutbox(job.id, ok ? { status: 'sent', sent_at: new Date().toISOString() } : { status: 'failed', error: 'send failed' });
    }
  }

  startSender(intervalMs = Number(process.env.FLUSH_MS || 2500)) {
    if (this.sendTimer) clearInterval(this.sendTimer);
    this.sendTimer = setInterval(() => {
      this.flush().catch((e) => console.error('[bridge] flush error', e?.message || e));
    }, intervalMs);
  }

  async stop() {
    this.stopped = true;
    if (this.sendTimer) clearInterval(this.sendTimer);
    try {
      await this.sock?.end?.(undefined);
    } catch {
      /* ignore */
    }
  }
}

export function authDirExists(dir) {
  try {
    return fs.existsSync(path.join(dir, 'creds.json'));
  } catch {
    return false;
  }
}
