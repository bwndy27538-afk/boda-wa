import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { useSingleFileAuthState, migrateMultiFile } from '../src/authstate.js';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'boda-auth-'));

test('state round-trips through one file', async () => {
  const dir = tmp();
  const file = path.join(dir, 'auth.json');
  const a = await useSingleFileAuthState(file);
  a.state.keys.set({ 'pre-key-1': { public: Buffer.from([1, 2, 3]) } });
  a.saveCreds();

  const b = await useSingleFileAuthState(file);
  const got = b.state.keys.get('pre-key', ['1']);
  assert.ok(got['1']);
  assert.equal(got['1'].public.length, 3);
  assert.ok(b.state.creds.me || b.state.creds.noiseKey);
});

test('message-secret keys are capped so the file cannot explode', async () => {
  const dir = tmp();
  const file = path.join(dir, 'auth.json');
  const s = await useSingleFileAuthState(file);
  for (let i = 0; i < 3500; i += 1) s.state.keys.set({ [`message-secret-${i}`]: { secret: 'x' } });
  s.flush();
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  const count = Object.keys(raw.keys).filter((k) => k.startsWith('message-secret-')).length;
  assert.ok(count <= 3100, `kept ${count}`);
  assert.ok(fs.statSync(file).size < 2_000_000);
});

test('migrates an existing multi-file session instead of forcing a re-link', async () => {
  const dir = tmp();
  const authDir = path.join(dir, 'auth');
  fs.mkdirSync(authDir, { recursive: true });
  const creds = { me: { id: '201000000000:1@s.whatsapp.net' }, noiseKey: { private: { type: 'Buffer', data: [1] }, public: { type: 'Buffer', data: [2] } } };
  fs.writeFileSync(path.join(authDir, 'creds.json'), JSON.stringify(creds));
  fs.writeFileSync(path.join(authDir, 'pre-key-7.json'), JSON.stringify({ public: { type: 'Buffer', data: [9] } }));

  const file = path.join(dir, 'auth.json');
  assert.equal(migrateMultiFile(authDir, file), true);
  const s = await useSingleFileAuthState(file);
  assert.equal(s.state.creds.me.id, '201000000000:1@s.whatsapp.net');
  assert.ok(s.state.keys.get('pre-key', ['7'])['7']);
  assert.equal(migrateMultiFile(authDir, file), false);
});
