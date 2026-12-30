import test from 'node:test';
import assert from 'node:assert/strict';
import { ReplyEngine } from '../src/providers.js';
import { sanitize, precheck, generateReply, SAFE_ACK, SAFE_LINES, HOLDING_LINE, buildMessages } from '../src/reply.js';

const ok = (text) => async () => ({ ok: true, json: async () => ({ choices: [{ message: { content: text } }] }) });
const bad = (status = 500) => async () => ({ ok: false, status, json: async () => ({}) });

test('retries the same route before moving on', async () => {
  let calls = 0;
  const engine = new ReplyEngine({
    routes: [{ name: 'a', url: 'x', model: 'm1' }],
    fetchImpl: async () => { calls += 1; return calls === 1 ? bad(503)() : ok('تمام يسطا')(); },
  });
  const res = await engine.complete([{ role: 'user', content: 'hi' }]);
  assert.equal(res.text, 'تمام يسطا');
  assert.equal(res.route, 'a');
  assert.equal(calls, 2);
});

test('a route that never answers falls through to the next one', async () => {
  const calls = [];
  const engine = new ReplyEngine({
    routes: [{ name: 'a', url: 'x', model: 'm1' }, { name: 'b', url: 'x', model: 'm2' }],
    fetchImpl: async (url, opts) => { const m = JSON.parse(opts.body).model; calls.push(m); return m === 'm1' ? bad(503)() : ok('تمام يسطا')(); },
  });
  const res = await engine.complete([{ role: 'user', content: 'hi' }]);
  assert.equal(res.text, 'تمام يسطا');
  assert.equal(res.route, 'b');
  assert.ok(calls.filter((c) => c === 'm1').length >= 2, 'first route was retried');
});

test('a route that keeps failing is benched', async () => {
  const engine = new ReplyEngine({
    routes: [{ name: 'a', url: 'x', model: 'm1' }, { name: 'b', url: 'x', model: 'm2' }],
    fetchImpl: async (url, opts) => (JSON.parse(opts.body).model === 'm1' ? bad(500)() : ok('اهلا')()),
  });
  await engine.complete([{ role: 'user', content: '1' }]);
  await engine.complete([{ role: 'user', content: '2' }]);
  const status = engine.status();
  assert.equal(status.find((r) => r.name === 'a').benched, true);
});

test('all routes down returns null', async () => {
  const engine = new ReplyEngine({ routes: [{ name: 'a', url: 'x', model: 'm1' }], fetchImpl: bad(503) });
  const res = await engine.complete([{ role: 'user', content: 'hi' }]);
  assert.equal(res.text, null);
});

test('sanitizer blocks what must never be sent', () => {
  assert.equal(sanitize('تمام يسطا').ok, true);
  assert.equal(sanitize('تعالى https://x.com').ok, false);
  assert.equal(sanitize('رقمي 01012345678').ok, false);
  assert.equal(sanitize('ابعت ٥٠٠ جنيه').ok, true);
  assert.equal(sanitize('انا بوت بيحاول يساعدك').ok, false);
  assert.equal(sanitize('x'.repeat(300)).ok, false);
  assert.equal(sanitize('ok sure thing', { incoming: 'ازيك' }).ok, false);
  assert.equal(sanitize('سطر اول\nسطر تاني\nسطر تالت').text.split('\n').length, 2);
});

test('sanitizer drops a signature the model repeated', () => {
  const res = sanitize('تمام يسطا\n— بودا', { signature: '— بودا' });
  assert.equal(res.text, 'تمام يسطا');
});

test('money, meeting and private questions are caught before the model', () => {
  assert.equal(precheck('هبعتلك الفلوس بكرة'), 'money');
  assert.equal(precheck('نتقابل امتى؟'), 'meeting');
  assert.equal(precheck('ابعتلي عنوانك'), 'private');
  assert.equal(precheck('عامل ايه يا صاحبي'), null);
});

test('a money question reaches the model and is answered', async () => {
  let called = 0;
  const engine = { complete: async () => { called += 1; return { text: 'هبعتلك بكرة', route: 'x' }; }, status: () => [] };
  const res = await generateReply(engine, 'persona', { text: 'الفلوس امتى؟', senderName: 'Ali' });
  assert.equal(called, 1);
  assert.equal(res.text, 'هبعتلك بكرة');
  assert.equal(res.fallback, false);
});

test('a bad model answer is replaced by a plain short line, never a deferral', async () => {
  const engine = { complete: async () => ({ text: 'روح على https://scam.example', route: 'x' }), status: () => [] };
  const res = await generateReply(engine, 'persona', { text: 'في حاجة جديدة؟', senderName: 'Ali' });
  assert.ok(SAFE_LINES.includes(res.text));
  assert.ok(!/هشوف|مش متأكد/.test(res.text));
  assert.equal(res.fallback, true);
  assert.equal(res.reason, 'link');
});

test('total outage produces the holding line', async () => {
  const engine = { complete: async () => ({ text: null, route: null }), status: () => [] };
  const res = await generateReply(engine, 'persona', { text: 'عامل ايه', senderName: 'Ali' });
  assert.equal(res.text, HOLDING_LINE);
});

test('prompt carries the persona and the sender name', () => {
  const messages = buildMessages('PERSONA-TEXT', { text: 'ازيك', senderName: 'محمود' });
  assert.equal(messages[0].role, 'system');
  assert.ok(messages[0].content.includes('PERSONA-TEXT'));
  assert.ok(messages[0].content.includes('محمود'));
  assert.equal(messages.at(-1).content, 'ازيك');
});
