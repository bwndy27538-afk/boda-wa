/**
 * Owner control phrases, matched only on messages the owner sends himself.
 *   "اسكت ي بودا"   -> stop replying in that chat only
 *   "اشتغل ي بودا" / "اتكلم ي بودا" -> resume in that chat only
 * Spelling variants (يا/ي, بودا/بوده, ة/ه, alef forms, extra spaces) all match.
 */

const DIACRITICS = /[\u0610-\u061A\u064B-\u065F\u0670\u06D6-\u06ED\u0640]/g;

export function normalizeArabic(input) {
  return String(input || '')
    .replace(DIACRITICS, '')
    .replace(/[أإآٱ]/g, 'ا')
    .replace(/ى/g, 'ي')
    .replace(/ؤ/g, 'و')
    .replace(/ئ/g, 'ي')
    .replace(/ة/g, 'ه')
    .replace(/[\u200c-\u200f]/g, '')
    .replace(/[^\p{L}\p{N}\s]/gu, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

const MUTE_WORDS = ['اسكت', 'اسكتي', 'اسكتو', 'اسكتوا', 'اخرس', 'اخرسي'];
const UNMUTE_WORDS = ['اتكلم', 'اتكلمي', 'اتكلمو', 'اتكلموا', 'تكلم', 'تكلمي', 'ارجع اتكلم', 'كمل', 'اشتغل', 'اشتغلي', 'اشتغلو'];
const NAME_WORDS = ['بودا', 'بوده', 'boda'];

function tokens(norm) {
  return norm.split(' ').filter(Boolean);
}

function hasName(parts) {
  return parts.some((p) => NAME_WORDS.some((n) => p === n || p.replace(/^ي/, '') === n));
}

/**
 * @returns {'mute'|'unmute'|null}
 */
export function parseControl(text) {
  const norm = normalizeArabic(text);
  if (!norm || norm.length > 40) return null;
  const parts = tokens(norm);
  if (parts.length > 5) return null;
  if (!hasName(parts)) return null;
  if (MUTE_WORDS.some((w) => parts.includes(w))) return 'mute';
  if (UNMUTE_WORDS.some((w) => parts.includes(w))) return 'unmute';
  return null;
}
