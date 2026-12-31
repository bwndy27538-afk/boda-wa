import test from 'node:test';
import assert from 'node:assert/strict';
import { parseSongRequest, pickBest, formatDuration } from '../src/songs.js';

test('recognises the song request shapes he uses', () => {
  assert.deepEqual(parseSongRequest('ي بودا هات اغنيه عصام صاصا'), { query: 'عصام صاصا', direct: true });
  assert.deepEqual(parseSongRequest('هات اغنيه حمو بيكا'), { query: 'حمو بيكا', direct: false });
  assert.deepEqual(parseSongRequest('هات اغنية ماهر زين'), { query: 'ماهر زين', direct: false });
  assert.equal(parseSongRequest('هات اغنيه').query, '');
  assert.equal(parseSongRequest('ازيك يا بودا'), null);
  assert.equal(parseSongRequest(''), null);
});

test('formats a duration the way a player shows it', () => {
  assert.equal(formatDuration(269), '4:29');
  assert.equal(formatDuration(59), '0:59');
  assert.equal(formatDuration(0), '0:00');
});

test('picks the track whose title and artist match the request', () => {
  const results = [
    { title: 'حاجة تانية خالص', artist: 'حد تاني', seconds: 200, plays: 99999 },
    { title: 'مهرجان عصام صاصا الجديد', artist: 'عصام صاصا', seconds: 210, plays: 100 },
  ];
  assert.equal(pickBest(results, 'عصام صاصا').artist, 'عصام صاصا');
  assert.equal(pickBest([], 'عصام صاصا'), null);
});
