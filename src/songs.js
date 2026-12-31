// Songs for Boda: search SoundCloud, download the track, hand back an audio file.
// SoundCloud is the source because it carries Egyptian mahraganat and pop
// (عصام صاصا, حمو بيكا, ماهر زين ...) and YouTube blocks datacenter IPs.
// No paid keys, no ffmpeg: SoundCloud serves AAC as HLS, and an init segment
// plus its media segments concatenated in order is a valid m4a file.

const UA =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';

const TIMEOUT = Number(process.env.SONG_TIMEOUT_MS || 30000);
const MAX_BYTES = Number(process.env.SONG_MAX_BYTES || 24 * 1024 * 1024);

let cidCache = { id: '', at: 0 };

async function getText(url) {
  const res = await fetch(url, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(TIMEOUT) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.text();
}

async function getBuffer(url) {
  const res = await fetch(url, {
    headers: { 'User-Agent': UA, Referer: 'https://soundcloud.com/', Accept: '*/*' },
    signal: AbortSignal.timeout(TIMEOUT),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} ${String(url).slice(0, 60)}`);
  return Buffer.from(await res.arrayBuffer());
}

/** SoundCloud's public client_id, read from their own JS bundle and cached. */
export async function clientId() {
  if (cidCache.id && Date.now() - cidCache.at < 30 * 60 * 1000) return cidCache.id;
  const html = await getText('https://soundcloud.com/');
  const scripts = [...html.matchAll(/src="(https:\/\/a-v2\.sndcdn\.com\/assets\/[^"]+\.js)"/g)]
    .map((m) => m[1])
    .slice(-8);
  for (const src of scripts) {
    try {
      const js = await getText(src);
      const hit = js.match(/client_id:"([A-Za-z0-9]{32})"/);
      if (hit) {
        cidCache = { id: hit[1], at: Date.now() };
        return hit[1];
      }
    } catch {
      // try the next bundle
    }
  }
  throw new Error('soundcloud client_id not found');
}

/** Search tracks and return the useful fields only. */
export async function searchTracks(query, limit = 10) {
  const cid = await clientId();
  const url =
    'https://api-v2.soundcloud.com/search/tracks?q=' +
    encodeURIComponent(query) +
    `&client_id=${cid}&limit=${limit}`;
  const data = JSON.parse(await getText(url));
  return (data.collection || [])
    .filter((t) => t && t.id && (t.duration || 0) > 30000 && t.policy !== 'BLOCK')
    .map((t) => ({
      id: String(t.id),
      title: String(t.title || '').trim(),
      artist: String((t.user && t.user.username) || '').trim(),
      seconds: Math.round((t.duration || 0) / 1000),
      artwork: String(t.artwork_url || '').replace('-large', '-t500x500'),
      plays: t.playback_count || 0,
      url: t.permalink_url || '',
    }));
}

/** Download one track as a playable m4a buffer. */
export async function downloadTrack(id, onProgress = null) {
  const cid = await clientId();
  const track = JSON.parse(await getText(`https://api-v2.soundcloud.com/tracks/${id}?client_id=${cid}`));
  const transcodings = ((track.media && track.media.transcodings) || []).filter((x) => x && x.url);
  if (!transcodings.length) throw new Error('no transcoding');
  const pick =
    transcodings.find((x) => /aac_160k/.test(x.preset || '')) ||
    transcodings.find((x) => /aac/.test(x.preset || '')) ||
    transcodings[0];
  const resolved = JSON.parse(
    await getText(pick.url + (pick.url.includes('?') ? '&' : '?') + `client_id=${cid}`),
  );
  if (!resolved.url) throw new Error('no stream url');

  const playlist = await getText(resolved.url);
  if (!playlist.includes('#EXTM3U')) {
    // A plain file: take it as it is.
    const buf = await getBuffer(resolved.url);
    return { buffer: buf, mime: 'audio/mpeg', ext: 'mp3' };
  }

  const base = resolved.url.slice(0, resolved.url.lastIndexOf('/') + 1);
  const absolute = (u) => (/^https?:/i.test(u) ? u : new URL(u, base).href);
  const mapUri = (playlist.match(/#EXT-X-MAP:URI="([^"]+)"/) || [])[1];
  const segments = [...playlist.matchAll(/^(https?:\/\/\S+\.(?:m4s|ts|mp4|aac)(?:\?\S*)?)$/gm)].map((m) => m[1]);
  if (!segments.length) throw new Error('no segments');

  const parts = [];
  if (mapUri) parts.push(await getBuffer(absolute(mapUri)));
  let total = parts.reduce((n, b) => n + b.length, 0);
  let done = 0;
  for (const seg of segments) {
    const chunk = await getBuffer(absolute(seg));
    total += chunk.length;
    if (total > MAX_BYTES) throw new Error('track too large');
    parts.push(chunk);
    done += 1;
    if (typeof onProgress === 'function') {
      try {
        onProgress(done / segments.length);
      } catch {
        // a broken progress hook must never break the download
      }
    }
  }
  return { buffer: Buffer.concat(parts), mime: 'audio/mp4', ext: 'm4a' };
}

/** Pull the song request out of a message, or null when it is not one. */
export function parseSongRequest(text) {
  const raw = String(text || '').replace(/\s+/g, ' ').trim();
  if (!raw) return null;
  const hit = raw.match(/(?:^|\s)(?:يا\s*)?بودا\s*,?\s*هات\s*(?:لي\s*)?(?:اغنيه|أغنيه|اغنية|أغنية|اغني|أغني|مهرجان)?\s*(.*)$/i);
  if (hit) return { query: hit[1].trim(), direct: true };
  const loose = raw.match(/^(?:هات|عايز|عاوز)\s*(?:لي\s*)?(?:اغنيه|أغنية|اغنية|أغني|اغني)\S*\s*(.*)$/i);
  if (loose) return { query: loose[1].trim(), direct: false };
  return null;
}

export function formatDuration(seconds) {
  const s = Math.max(0, Math.round(Number(seconds) || 0));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

/** Best guess at the track he means: title and artist words both count. */
export function pickBest(results, query) {
  if (!results || !results.length) return null;
  const words = String(query || '')
    .toLowerCase()
    .split(/\s+/)
    .filter((w) => w.length > 1);
  let best = results[0];
  let bestScore = -1;
  for (const track of results) {
    const hay = `${track.title} ${track.artist}`.toLowerCase();
    let score = 0;
    for (const w of words) if (hay.includes(w)) score += 2;
    if (track.seconds >= 45) score += 1;
    score += Math.min(3, Math.log10((track.plays || 0) + 1));
    if (score > bestScore) {
      bestScore = score;
      best = track;
    }
  }
  return best;
}
