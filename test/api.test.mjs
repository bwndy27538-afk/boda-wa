import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/store.js';
import { createApi } from '../src/api.js';

const KEY = 'test-key-0123456789';

async function start() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'boda-api-'));
  const store = new Store(dir);
  const bot = { isConnected: () => true, getPhone: () => '+201000000000' };
  const api = createApi({ store, bot, apiKey: KEY });
  await api.listen(0, '127.0.0.1');
  const port = api.server.address().port;
  const base = `http://127.0.0.1:${port}`;
  return { store, base, close: () => new Promise((r) => api.server.close(r)) };
}

test('health is public, api is not', async () => {
  const { base, close } = await start();
  try {
    const health = await fetch(`${base}/`);
    assert.equal(health.status, 200);
    const noKey = await fetch(`${base}/api/status`);
    assert.equal(noKey.status, 401);
    const wrong = await fetch(`${base}/api/status`, { headers: { 'x-api-key': 'nope' } });
    assert.equal(wrong.status, 401);
    const ok = await fetch(`${base}/api/status`, { headers: { 'x-api-key': KEY } });
    assert.equal(ok.status, 200);
    const body = await ok.json();
    assert.equal(body.connected, true);
    assert.equal(body.phone, '+201000000000');
  } finally {
    await close();
  }
});

test('read the log with a cursor', async () => {
  const { store, base, close } = await start();
  try {
    store.addEvent({ kind: 'inbound', chat_id: '1@s.whatsapp.net', sender_number: '+2011', text: 'الاول' });
    const first = await (await fetch(`${base}/api/messages?since=0`, { headers: { 'x-api-key': KEY } })).json();
    assert.equal(first.count, 1);
    const cursor = first.cursor;

    store.addEvent({ kind: 'inbound', chat_id: '1@s.whatsapp.net', sender_number: '+2011', text: 'التاني' });
    const second = await (await fetch(`${base}/api/messages?since=${cursor}`, { headers: { 'x-api-key': KEY } })).json();
    assert.equal(second.count, 1);
    assert.equal(second.events[0].text, 'التاني');
  } finally {
    await close();
  }
});

test('queue a reply, then refuse one into a muted chat', async () => {
  const { store, base, close } = await start();
  try {
    const queued = await fetch(`${base}/api/reply`, {
      method: 'POST',
      headers: { 'x-api-key': KEY, 'content-type': 'application/json' },
      body: JSON.stringify({ chat_id: '1@s.whatsapp.net', text: 'هرد عليك' }),
    });
    assert.equal(queued.status, 202);
    const job = await queued.json();
    assert.equal(job.status, 'queued');
    assert.equal(store.nextQueued().text, 'هرد عليك');

    await fetch(`${base}/api/mute`, {
      method: 'POST',
      headers: { 'x-api-key': KEY, 'content-type': 'application/json' },
      body: JSON.stringify({ chat_id: '1@s.whatsapp.net' }),
    });
    const blocked = await fetch(`${base}/api/reply`, {
      method: 'POST',
      headers: { 'x-api-key': KEY, 'content-type': 'application/json' },
      body: JSON.stringify({ chat_id: '1@s.whatsapp.net', text: 'تاني' }),
    });
    assert.equal(blocked.status, 409);
  } finally {
    await close();
  }
});

test('pause stops replies', async () => {
  const { base, close } = await start();
  try {
    await fetch(`${base}/api/pause`, {
      method: 'POST',
      headers: { 'x-api-key': KEY, 'content-type': 'application/json' },
      body: JSON.stringify({ paused: true }),
    });
    const res = await fetch(`${base}/api/reply`, {
      method: 'POST',
      headers: { 'x-api-key': KEY, 'content-type': 'application/json' },
      body: JSON.stringify({ chat_id: '1@s.whatsapp.net', text: 'x' }),
    });
    assert.equal(res.status, 409);
  } finally {
    await close();
  }
});

test('bad payloads are rejected', async () => {
  const { base, close } = await start();
  try {
    const missing = await fetch(`${base}/api/reply`, {
      method: 'POST',
      headers: { 'x-api-key': KEY, 'content-type': 'application/json' },
      body: JSON.stringify({ chat_id: '1@s.whatsapp.net' }),
    });
    assert.equal(missing.status, 400);
    const broken = await fetch(`${base}/api/reply`, {
      method: 'POST',
      headers: { 'x-api-key': KEY, 'content-type': 'application/json' },
      body: '{not json',
    });
    assert.equal(broken.status, 400);
  } finally {
    await close();
  }
});
