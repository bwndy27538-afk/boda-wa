import test from 'node:test';
import assert from 'node:assert/strict';
import { parseControl, normalizeArabic } from '../src/commands.js';

test('normalizes arabic variants', () => {
  assert.equal(normalizeArabic('إسكت  يا  بُودا'), 'اسكت يا بودا');
});

test('mute variants', () => {
  for (const t of ['اسكت ي بودا', 'اسكت يا بودا', 'اسكت ي بوده', 'أسكت يا بودا', 'اسكت ي بودا.', '  اسكت   ي   بودا ']) {
    assert.equal(parseControl(t), 'mute', t);
  }
});

test('unmute variants', () => {
  for (const t of ['اتكلم ي بودا', 'اتكلمي يا بودا', 'تكلم ي بودا', 'اتكلم ي بوده']) {
    assert.equal(parseControl(t), 'unmute', t);
  }
});

test('normal talk is not a command', () => {
  for (const t of ['اسكت', 'اتكلم', 'بودا عامل ايه', 'انا هتكلم مع بودا بعدين', 'ماشي يا بودا', '']) {
    assert.equal(parseControl(t), null, t);
  }
});

test('long text is not a command', () => {
  assert.equal(parseControl(`اسكت ي بودا ${'ك'.repeat(40)}`), null);
});
