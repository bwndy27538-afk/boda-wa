import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ChatMemory } from '../src/memory.js';

function tmp() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'boda-mem-'));
}

test('chats never see each other', async () => {
  const dir = tmp();
  const mem = new ChatMemory(dir);
  await mem.addTurn('a@s.whatsapp.net', 'user', 'سر خاص بأحمد');
  await mem.addTurn('b@s.whatsapp.net', 'user', 'كلام مع حد تاني');
  const a = mem.promptBlock('a@s.whatsapp.net');
  const b = mem.promptBlock('b@s.whatsapp.net');
  assert.ok(a.turns.some((t) => t.content.includes('أحمد')));
  assert.ok(!b.turns.some((t) => t.content.includes('أحمد')));
});

test('history survives a restart', async () => {
  const dir = tmp();
  const mem = new ChatMemory(dir);
  await mem.addTurn('a@s.whatsapp.net', 'user', 'ازيك');
  await mem.addTurn('a@s.whatsapp.net', 'assistant', 'تمام وانت');
  mem.setName('a@s.whatsapp.net', 'محمود');

  const reopened = new ChatMemory(dir);
  const block = reopened.promptBlock('a@s.whatsapp.net');
  assert.equal(block.turns.length, 2);
  assert.ok(block.context.includes('محمود'));
});

test('the window is capped and older turns fold into a summary', async () => {
  const dir = tmp();
  const engine = { complete: async () => ({ text: 'ملخص قصير', route: 'fake' }) };
  const mem = new ChatMemory(dir, { maxTurns: 6, engine });
  for (let i = 0; i < 10; i += 1) {
    await mem.addTurn('a@s.whatsapp.net', 'user', `رسالة رقم ${i}`);
  }
  const data = mem.load('a@s.whatsapp.net');
  assert.ok(data.turns.length <= 6, `window is ${data.turns.length}`);
  assert.equal(data.summary, 'ملخص قصير');
});

test('a failing summariser keeps the old summary and does not throw', async () => {
  const dir = tmp();
  const engine = { complete: async () => ({ text: null, route: null }) };
  const mem = new ChatMemory(dir, { maxTurns: 4, engine });
  for (let i = 0; i < 8; i += 1) await mem.addTurn('a@s.whatsapp.net', 'user', `م ${i}`);
  const data = mem.load('a@s.whatsapp.net');
  assert.ok(data.turns.length <= 4);
  assert.equal(data.summary, '');
});
