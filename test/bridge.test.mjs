import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { jidNormalizedUser } from '@whiskeysockets/baileys';
import { Store } from '../src/store.js';
import { Bridge } from '../src/bot.js';

const OWNER = '201000000000@s.whatsapp.net';
const FRIEND = '201111111111@s.whatsapp.net';
const GROUP = '120363000000000000@g.us';

function makeBridge({ autoReply = false, engine = null } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'boda-bridge-'));
  const store = new Store(dir);
  const bridge = new Bridge(store, {
    dataDir: dir,
    signature: '— بودا',
    dryRun: true,
    autoReply,
    engine: engine || { complete: async () => ({ text: 'تمام يسطا', route: 'fake' }) },
    persona: 'persona',
  });
  bridge.selfJids = new Set([jidNormalizedUser(OWNER)]);
  bridge.sock = { groupMetadata: async () => ({ subject: 'الشلة' }) };
  return { store, bridge, dir };
}

function msg({ jid, text, fromMe = false, id = Math.random().toString(36).slice(2), pushName = 'Ali', ts = Math.floor(Date.now() / 1000), type = 'conversation' }) {
  return {
    key: { remoteJid: jid, fromMe, id, participant: jid },
    message: type === 'conversation' ? { conversation: text } : { [type]: { text } },
    pushName,
    messageTimestamp: ts,
  };
}

test('logs an incoming message with number, name, chat id and text', async () => {
  const { store, bridge } = makeBridge();
  await bridge.handleMessage(msg({ jid: FRIEND, text: 'ازيك يا بودا', pushName: 'محمود' }));
  const [event] = store.listEvents(0, 10);
  assert.equal(event.kind, 'inbound');
  assert.equal(event.chat_id, FRIEND);
  assert.equal(event.sender_number, '+201111111111');
  assert.equal(event.sender_name, 'محمود');
  assert.equal(event.text, 'ازيك يا بودا');
  assert.equal(event.type, 'text');
  assert.ok(event.ts);
});

test('does not log his own outgoing messages to other people', async () => {
  const { store, bridge } = makeBridge();
  await bridge.handleMessage(msg({ jid: FRIEND, text: 'تمام', fromMe: true }));
  assert.equal(store.listEvents(0, 10).length, 0);
});

test('mute in a chat stops that chat only and survives a restart', async () => {
  const { store, bridge, dir } = makeBridge();
  await bridge.handleMessage(msg({ jid: FRIEND, text: 'اسكت ي بودا', fromMe: true }));
  assert.equal(store.isMuted(FRIEND), true);
  assert.equal(store.isMuted(GROUP), false);

  const reopened = new Store(dir);
  assert.equal(reopened.isMuted(FRIEND), true);

  await bridge.handleMessage(msg({ jid: FRIEND, text: 'رسالة جديدة' }));
  const inbound = store.listEvents(0, 20).filter((e) => e.kind === 'inbound').pop();
  assert.equal(inbound.muted, true);

  await bridge.handleMessage(msg({ jid: '201222222222@s.whatsapp.net', text: 'رسالة من حد تاني' }));
  const other = store.listEvents(0, 20).filter((e) => e.kind === 'inbound').pop();
  assert.equal(other.muted, false);
});

test('unmute brings the chat back', async () => {
  const { store, bridge } = makeBridge();
  await bridge.handleMessage(msg({ jid: FRIEND, text: 'اسكت ي بودا', fromMe: true }));
  await bridge.handleMessage(msg({ jid: FRIEND, text: 'اتكلم ي بودا', fromMe: true }));
  assert.equal(store.isMuted(FRIEND), false);
});

test('owner self-chat messages reach the log', async () => {
  const { store, bridge } = makeBridge();
  await bridge.handleMessage(msg({ jid: OWNER, text: 'فكرني ارد على محمود', fromMe: true }));
  const [event] = store.listEvents(0, 10);
  assert.equal(event.kind, 'inbound');
  assert.equal(event.from_owner, true);
  assert.equal(event.text, 'فكرني ارد على محمود');
});

test('group messages are logged but marked as group', async () => {
  const { store, bridge } = makeBridge();
  await bridge.handleMessage(msg({ jid: GROUP, text: 'السلام عليكم' }));
  const [event] = store.listEvents(0, 10);
  assert.equal(event.is_group, true);
  assert.equal(event.chat_name, 'الشلة');
});

test('old backlog messages are flagged stale', async () => {
  const { store, bridge } = makeBridge();
  await bridge.handleMessage(msg({ jid: FRIEND, text: 'من امبارح', ts: Math.floor(Date.now() / 1000) - 3600 }));
  const [event] = store.listEvents(0, 10);
  assert.equal(event.stale, true);
});

test('duplicate delivery is logged once', async () => {
  const { store, bridge } = makeBridge();
  const m = msg({ jid: FRIEND, text: 'مرة واحدة', id: 'DUP1' });
  await bridge.handleMessage(m);
  await bridge.handleMessage(m);
  assert.equal(store.listEvents(0, 10).length, 1);
});

test('reactions and protocol messages are ignored', async () => {
  const { store, bridge } = makeBridge();
  await bridge.handleMessage({ key: { remoteJid: FRIEND, id: 'R1', fromMe: false }, message: { reactionMessage: { text: '❤️' } }, messageTimestamp: Math.floor(Date.now() / 1000) });
  assert.equal(store.listEvents(0, 10).length, 0);
});

test('queue drains through the bridge and adds the signature', async () => {
  const { store, bridge } = makeBridge();
  bridge.connected = true;
  const job = store.enqueue({ chat_id: FRIEND, text: 'هرد عليك بعد شوية' });
  await bridge.flush();
  const row = store.listEvents(0, 20).find((e) => e.kind === 'outbound');
  assert.ok(row);
  assert.ok(row.text.endsWith('— بودا'));
  assert.equal(row.job_id, job.id);
  assert.equal(store.queueDepth(), 0);
});

test('a muted chat refuses to send', async () => {
  const { store, bridge } = makeBridge();
  bridge.connected = true;
  store.mute(FRIEND);
  store.enqueue({ chat_id: FRIEND, text: 'مش المفروض تتبعت' });
  await bridge.flush();
  assert.equal(store.queueDepth(), 0);
  assert.equal(store.listEvents(0, 20).filter((e) => e.kind === 'outbound').length, 0);
});

test('groups are not sent to by default', async () => {
  const { store, bridge } = makeBridge();
  bridge.connected = true;
  store.enqueue({ chat_id: GROUP, text: 'رسالة جروب' });
  await bridge.flush();
  assert.equal(store.listEvents(0, 20).filter((e) => e.kind === 'outbound').length, 0);
});

// ---- automatic replies ----

function fakeEngine(reply = 'تمام يسطا') {
  return { complete: async () => ({ text: reply, route: 'fake' }), status: () => [] };
}

test('auto replies in his voice with the signature, in the same turn', async () => {
  const { store, bridge } = makeBridge({ autoReply: true, engine: fakeEngine('تمام يسطا وانت') });
  await bridge.handleMessage(msg({ jid: FRIEND, text: 'ازيك يا بودا' }));
  const out = store.listEvents(0, 50).find((e) => e.kind === 'outbound');
  assert.ok(out, 'a reply was sent');
  assert.equal(out.chat_id, FRIEND);
  assert.ok(out.text.startsWith('تمام يسطا وانت'));
  assert.ok(out.text.endsWith('— بودا'));
  assert.equal(out.route, 'fake');
});

test('money and meeting questions are answered now that topic blocking is off', async () => {
  let called = 0;
  const engine = { complete: async () => { called += 1; return { text: 'هبعتلك بكرة', route: 'fake' }; }, status: () => [] };
  const { store, bridge } = makeBridge({ autoReply: true, engine });
  await bridge.handleMessage(msg({ jid: FRIEND, text: 'هبعتلك الفلوس امتى؟' }));
  const out = store.listEvents(0, 50).find((e) => e.kind === 'outbound');
  assert.equal(called, 1);
  assert.ok(out.text.startsWith('هبعتلك بكرة'));
});

test('a muted chat is still read into memory, it just is not answered', async () => {
  const { store, bridge } = makeBridge({ autoReply: true });
  await bridge.handleMessage(msg({ jid: FRIEND, text: 'اسكت ي بودا', fromMe: true }));
  await bridge.handleMessage(msg({ jid: FRIEND, text: 'انا ساكن في الزقازيق' }));
  const block = bridge.memory.promptBlock(FRIEND);
  assert.ok(block.turns.some((t) => t.content.includes('الزقازيق')), JSON.stringify(block.turns));
  assert.equal(store.listEvents(0, 60).filter((e) => e.kind === 'outbound' && e.chat_id === FRIEND && !e.text.includes('سكتت')).length, 0);
});

test('a muted chat gets logged but not answered', async () => {
  const { store, bridge } = makeBridge({ autoReply: true });
  await bridge.handleMessage(msg({ jid: FRIEND, text: 'اسكت ي بودا', fromMe: true }));
  await bridge.handleMessage(msg({ jid: FRIEND, text: 'هتيجي؟' }));
  const replies = store.listEvents(0, 50).filter((e) => e.kind === 'outbound' && e.chat_id === FRIEND);
  // the only thing that may go out in a muted chat is the mute confirmation itself
  assert.ok(replies.every((e) => e.text.includes('سكتت ي روحي')), JSON.stringify(replies.map((r) => r.text)));
  assert.ok(!replies.some((e) => e.text.includes('هتيجي')));
  const inbound = store.listEvents(0, 50).filter((e) => e.kind === 'inbound').pop();
  assert.equal(inbound.muted, true);
});

test('other chats keep answering while one is muted', async () => {
  const { store, bridge } = makeBridge({ autoReply: true });
  await bridge.handleMessage(msg({ jid: FRIEND, text: 'اسكت ي بودا', fromMe: true }));
  await bridge.handleMessage(msg({ jid: '201333333333@s.whatsapp.net', text: 'ازيك' }));
  const reply = store.listEvents(0, 50).find((e) => e.kind === 'outbound' && e.chat_id === '201333333333@s.whatsapp.net');
  assert.ok(reply);
});

test('unmute lets the chat be answered again', async () => {
  const { store, bridge } = makeBridge({ autoReply: true });
  await bridge.handleMessage(msg({ jid: FRIEND, text: 'اسكت ي بودا', fromMe: true }));
  await bridge.handleMessage(msg({ jid: FRIEND, text: 'اتكلم ي بودا', fromMe: true }));
  await bridge.handleMessage(msg({ jid: FRIEND, text: 'ازيك' }));
  const out = store.listEvents(0, 50).filter((e) => e.kind === 'outbound' && e.chat_id === FRIEND);
  assert.ok(out.some((e) => e.text.includes('حاضر ي روحي')));
  assert.ok(out.some((e) => e.text.startsWith('تمام يسطا')));
});

test('"اشتغل ي بودا" unmutes and answers with the exact confirmation line', async () => {
  const { store, bridge } = makeBridge({ autoReply: true });
  await bridge.handleMessage(msg({ jid: FRIEND, text: 'اسكت ي بودا', fromMe: true }));
  await bridge.handleMessage(msg({ jid: FRIEND, text: 'اشتغل ي بودا', fromMe: true }));
  const out = store.listEvents(0, 50).filter((e) => e.kind === 'outbound' && e.chat_id === FRIEND);
  assert.equal(store.isMuted(FRIEND), false);
  assert.ok(out.some((e) => e.text.split('\n')[0] === 'حاضر ي روحي'));
  assert.ok(out.some((e) => e.text.split('\n')[0] === 'سكتت ي روحي'));
});

test('the typing indicator targets the chat and any alternate jid', async () => {
  const { bridge } = makeBridge({ autoReply: false });
  bridge.cfg.dryRun = false;
  const seen = [];
  bridge.sock = {
    groupMetadata: async () => ({ subject: 'x' }),
    presenceSubscribe: async (j) => { seen.push(`sub:${j}`); },
    sendPresenceUpdate: async (s, j) => { seen.push(`${s}:${j}`); },
  };
  const typing = bridge.startTyping([FRIEND, '201111111111@lid']);
  await typing.stop();
  assert.ok(seen.includes(`composing:${FRIEND}`));
  assert.ok(seen.includes('composing:201111111111@lid'));
  assert.ok(seen.includes(`paused:${FRIEND}`));
});

test('his own self-chat messages get answered', async () => {
  const { store, bridge } = makeBridge({ autoReply: true, engine: fakeEngine('ماشي يا بودا') });
  await bridge.handleMessage(msg({ jid: OWNER, text: 'فكرني اكلم محمود', fromMe: true }));
  const reply = store.listEvents(0, 50).find((e) => e.kind === 'outbound' && e.chat_id === OWNER);
  assert.ok(reply);
  assert.ok(reply.text.startsWith('ماشي يا بودا'));
});

test('groups are never answered', async () => {
  const { store, bridge } = makeBridge({ autoReply: true });
  await bridge.handleMessage(msg({ jid: GROUP, text: 'السلام عليكم' }));
  assert.equal(store.listEvents(0, 50).filter((e) => e.kind === 'outbound').length, 0);
});

test('old backlog is logged but not answered', async () => {
  const { store, bridge } = makeBridge({ autoReply: true });
  await bridge.handleMessage(msg({ jid: FRIEND, text: 'من امبارح', ts: Math.floor(Date.now() / 1000) - 3600 }));
  assert.equal(store.listEvents(0, 50).filter((e) => e.kind === 'outbound').length, 0);
});

test('when every route is down a holding line goes out and an alert is logged', async () => {
  const deadEngine = { complete: async () => ({ text: null, route: null }), status: () => [] };
  const { store, bridge } = makeBridge({ autoReply: true, engine: deadEngine });
  await bridge.handleMessage(msg({ jid: FRIEND, text: 'عامل ايه' }));
  const out = store.listEvents(0, 50).find((e) => e.kind === 'outbound');
  assert.ok(out.text.includes('معلش مش متاح دلوقتي'));
  assert.ok(store.listEvents(0, 50).some((e) => e.kind === 'alert'));
});

test('the loading bubble fills, then turns into the reply', async () => {
  const { bridge } = makeBridge({ autoReply: false });
  bridge.cfg.dryRun = false;
  const sent = [];
  bridge.sock = {
    groupMetadata: async () => ({ subject: 'x' }),
    presenceSubscribe: async () => {},
    sendPresenceUpdate: async () => {},
    sendMessage: async (jid, payload) => {
      sent.push(payload);
      return { key: { id: 'MSG1', remoteJid: jid, fromMe: true } };
    },
  };
  const progress = await bridge.startProgress(FRIEND);
  assert.equal(sent[0].text, 'بيكتب ▰▱▱▱▱');
  assert.equal(progress.key.id, 'MSG1');
  await new Promise((r) => setTimeout(r, 1400));
  progress.stop();
  const bars = sent.filter((p) => p.text && p.text.startsWith('بيكتب'));
  assert.ok(bars.length >= 2, `bar advanced ${bars.length}`);
  assert.ok(bars.some((p) => p.text.includes('▰▰▱▱▱')), JSON.stringify(bars.map((b) => b.text)));
  assert.ok(bars.every((p) => p.edit?.id === 'MSG1' || p.edit === undefined));

  const ok = await bridge.editPlaceholder(FRIEND, progress.key, 'تمام يسطا\n\n*𝐵𝑜𝑑𝑎*');
  assert.equal(ok, true);
  const last = sent[sent.length - 1];
  assert.equal(last.edit.id, 'MSG1');
  assert.ok(last.text.endsWith('*𝐵𝑜𝑑𝑎*'));
});
