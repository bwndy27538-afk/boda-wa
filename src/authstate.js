import fs from 'node:fs';
import path from 'node:path';
import { initAuthCreds } from '@whiskeysockets/baileys';

// Deterministic binary <-> JSON mapping. Baileys' own BufferJSON depends on
// Buffer.toJSON() running before the replacer, which corrupts nested keys.
const toJSON = (k, v) => {
  if (Buffer.isBuffer(v) || v instanceof Uint8Array) return { type: 'Buffer', data: Array.from(v) };
  return v;
};
const fromJSON = (k, v) => (v && v.type === 'Buffer' && Array.isArray(v.data) ? Buffer.from(v.data) : v);

const MAX_KEYS = { 'message-secret': 3000, 'lid-mapping': 5000, 'pre-key': 800, session: 2000, 'sender-key': 500 };

/**
 * Single-file auth state.
 *
 * Baileys' multi-file state writes one file per key: on a real account that
 * reached 90k files and filled a 512 MB disk, which then made every state write
 * fail and the bot stop answering. Here everything lives in memory and is
 * flushed to one small JSON file, with the noisy key types capped.
 */
export async function useSingleFileAuthState(file) {
  let raw = { creds: null, keys: {} };
  if (fs.existsSync(file)) {
    try {
      raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (e) {
      console.error('[auth] could not read auth file', e?.message || e);
    }
  }
  // Keys stay in their serialized form in memory and are revived on read;
  // creds are revived once here because Baileys reads them directly.
  const creds = raw.creds ? JSON.parse(JSON.stringify(raw.creds), fromJSON) : initAuthCreds();
  const keys = raw.keys && typeof raw.keys === 'object' ? raw.keys : {};

  let timer = null;
  let dirty = false;

  const persist = (immediate = false) => {
    dirty = true;
    if (immediate) {
      dirty = false;
      const tmp = `${file}.tmp`;
      try {
        fs.writeFileSync(tmp, JSON.stringify({ creds, keys }, toJSON));
        fs.renameSync(tmp, file);
      } catch (e) {
        console.error('[auth] save failed', e?.message || e);
      }
      return;
    }
    if (timer) return;
    timer = setTimeout(() => {
      timer = null;
      if (dirty) persist(true);
    }, 3000);
    if (timer.unref) timer.unref();
  };

  const pruneType = (type) => {
    const cap = MAX_KEYS[type];
    if (!cap) return;
    const prefix = `${type}-`;
    const ids = Object.keys(keys).filter((k) => k.startsWith(prefix));
    if (ids.length <= cap) return;
    for (const id of ids.slice(0, ids.length - cap)) delete keys[id];
  };

  const store = {
    creds,
    keys: {
      get: (type, ids) => {
        const out = {};
        for (const id of ids) {
          const v = keys[`${type}-${id}`];
          if (v !== undefined) out[id] = JSON.parse(JSON.stringify(v), fromJSON);
        }
        return out;
      },
      set: (d) => {
        const touched = new Set();
        for (const [k, v] of Object.entries(d)) {
          keys[k] = JSON.parse(JSON.stringify(v, toJSON));
          touched.add(k.slice(0, k.lastIndexOf('-')));
        }
        for (const t of touched) pruneType(t);
        persist();
      },
    },
  };

  return {
    state: store,
    saveCreds: () => persist(true),
    flush: () => persist(true),
  };
}

/** One-time move from Baileys' multi-file layout, so nobody has to re-link. */
export function migrateMultiFile(authDir, file) {
  if (fs.existsSync(file)) return false;
  const credsPath = path.join(authDir, 'creds.json');
  if (!fs.existsSync(credsPath)) return false;
  try {
    const creds = JSON.parse(fs.readFileSync(credsPath, 'utf8'), fromJSON);
    const keys = {};
    for (const name of fs.readdirSync(authDir)) {
      if (name === 'creds.json' || !name.endsWith('.json')) continue;
      const type = name.replace(/-\d+\.json$/, '').replace(/\.json$/, '');
      const id = name.slice(type.length + 1, -'.json'.length);
      if (!id) continue;
      try {
        keys[`${type}-${id}`] = JSON.parse(fs.readFileSync(path.join(authDir, name), 'utf8'), toJSON);
      } catch {
        /* skip a bad key */
      }
    }
    fs.writeFileSync(file, JSON.stringify({ creds, keys }, toJSON));
    console.log(`[auth] migrated ${Object.keys(keys).length} keys to a single file`);
    return true;
  } catch (e) {
    console.error('[auth] migration failed', e?.message || e);
    return false;
  }
}
