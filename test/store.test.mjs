import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/store.js';

function tmpStore() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'boda-store-'));
  return { store: new Store(dir), dir };
}

test('events get increasing ids and survive reload', () => {
  const { store, dir } = tmpStore();
  const a = store.addEvent({ kind: 'inbound', chat_id: '1@s.whatsapp.net', text: 'hi' });
  const b = store.addEvent({ kind: 'inbound', chat_id: '1@s.whatsapp.net', text: 'yo' });
  assert.ok(b.id > a.id);

  const reopened = new Store(dir);
  const list = reopened.listEvents(0, 10);
  assert.equal(list.length, 2);
  assert.equal(list[1].text, 'yo');
  assert.equal(reopened.latestId(), b.id);
});

test('cursor returns only newer events', () => {
  const { store } = tmpStore();
  const a = store.addEvent({ kind: 'inbound', text: 'one' });
  store.addEvent({ kind: 'inbound', text: 'two' });
  const newer = store.listEvents(a.id, 10);
  assert.deepEqual(newer.map((e) => e.text), ['two']);
});

test('mute is per chat and persists', () => {
  const { store, dir } = tmpStore();
  store.mute('a@s.whatsapp.net');
  assert.equal(store.isMuted('a@s.whatsapp.net'), true);
  assert.equal(store.isMuted('b@s.whatsapp.net'), false);

  const reopened = new Store(dir);
  assert.equal(reopened.isMuted('a@s.whatsapp.net'), true);
  reopened.unmute('a@s.whatsapp.net');
  assert.equal(reopened.isMuted('a@s.whatsapp.net'), false);
});

test('outbound queue drains in order', () => {
  const { store } = tmpStore();
  const one = store.enqueue({ chat_id: 'a@s.whatsapp.net', text: 'first' });
  const two = store.enqueue({ chat_id: 'a@s.whatsapp.net', text: 'second' });
  assert.equal(store.queueDepth(), 2);
  assert.equal(store.nextQueued().id, one.id);
  store.updateOutbox(one.id, { status: 'sent' });
  assert.equal(store.nextQueued().id, two.id);
  store.updateOutbox(two.id, { status: 'sent' });
  assert.equal(store.nextQueued(), null);
  assert.equal(store.queueDepth(), 0);
});

test('queued replies survive a restart, sent ones do not', () => {
  const { store, dir } = tmpStore();
  const keep = store.enqueue({ chat_id: 'a@s.whatsapp.net', text: 'still queued' });
  const gone = store.enqueue({ chat_id: 'a@s.whatsapp.net', text: 'already sent' });
  store.updateOutbox(gone.id, { status: 'sent' });

  const reopened = new Store(dir);
  const next = reopened.nextQueued();
  assert.equal(next.id, keep.id);
  assert.equal(reopened.queueDepth(), 1);
});
