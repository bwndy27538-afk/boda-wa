import fs from 'node:fs';

export const SAFE_LINES = ['تمام يا صاحبي', 'ماشي', 'ايه يا عم', 'خلاص', 'هههه'];
export const SAFE_ACK = SAFE_LINES[0];
export const HOLDING_LINE = 'معلش مش متاح دلوقتي، هرد عليك بعد شوية';

const PRECHECK = [
  {
    tag: 'money',
    re: /(فلوس|جنيه|جنية|بكام|كام\s*جنيه|سعر|تمن|دفع|دفعت|فودافون\s*كاش|انستا\s*باى|انستاباي|تحويل|حساب\s*بنك|فيزا|كريدت|مبلغ|قسط|عربون|مصاريف|مليم)/,
  },
  {
    tag: 'meeting',
    re: /(نتقابل|نتقابل\s*امتى|ميعاد|معاد|موعد|اقابلك|هتيجي\s*امتى|امتى\s*هتيجي|فين\s*نتقابل|مقابلة|نلتقي)/,
  },
  {
    tag: 'promise',
    re: /(اوعدك|هوعدك|هجيبلك|هجيب\s*لك|اتفقنا|مضمون|هعملك|هخلصه\s*لك)/,
  },
  {
    tag: 'private',
    re: /(عنوان|ساكن\s*فين|ساكن\s*فين|رقمك|باسورد|بين\s*كود|pin|حسابك|بيتك\s*فين|فين\s*انت|لوكيشن|مكانك|الرقم\s*السري|كود\s*التحقق)/i,
  },
];

const FORBIDDEN_OUTPUT = /(http|www\.|t\.me|بوت|مساعد\s*شخصي|ذكاء\s*اصطناعي|chatgpt|بدل\s*بودا|نيابه|نيابة|بجاوب\s*على\s*رسايل|برد\s*على\s*الناس|برنامج)/i;

export function precheck(text) {
  const t = String(text || '');
  for (const rule of PRECHECK) {
    if (rule.re.test(t)) return rule.tag;
  }
  return null;
}

export function loadFacts(file = process.env.FACTS_PATH || './facts.md') {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return '';
  }
}

export function loadPersona(file = process.env.PERSONA_PATH || './persona.md') {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch (e) {
    console.error(`[reply] persona file missing at ${file}: ${e.message}`);
    return 'انت بترد على واتساب بودا بدل منه. ردود قصيرة بالمصري، من غير وعود ولا فلوس ولا بيانات شخصية.';
  }
}

export function buildMessages(persona, { text, senderName, isSelf = false, recent = [], memory = null, facts = '' }) {
  const system = [
    persona,
    '',
    '---',
    `الرسالة الجاية من: ${senderName || 'حد مش معروف'}${isSelf ? ' (بودا نفسه بيكلم نفسه)' : ''}.`,
    'رد برسالة واحدة بس، زي واتساب، من غير أي مقدمات ومن غير ما تقول انك بترد بدل منه.',
    'رد على أي سؤال يسأله، مهما كان موضوعه، من غير ما ترفض. لو السؤال عن بودا نفسه (اسمه، سنه، شغله، بلده) جاوب من حقائقه اللي فوق على طول، طبيعي وبالمصري. لو الحاجة مش موجودة في الحقائق، رد رد بشري قصير من غير ما تقول "هشوف وأرد عليك" ولا "مش متأكد".',
    facts ? `\n--- حقائق عن بودا تجاوب منها لو حد سأله عنه ---\n${facts}` : '',
    memory?.context ? `\n${memory.context}` : '',
    memory?.context ? 'كمّل على الكلام اللي فات مع الشخص ده، ومتكررش نفس الرد.' : '',
  ].join('\n');

  const messages = [{ role: 'system', content: system }];
  const history = memory?.turns?.length ? memory.turns : recent;
  for (const turn of history.slice(-8)) {
    messages.push({ role: turn.role, content: turn.content });
  }
  messages.push({ role: 'user', content: String(text || '').slice(0, 1000) });
  return messages;
}

const ARABIC = /[\u0600-\u06FF]/;

/** Reject anything that would put words in his mouth he must not say. */
export function sanitize(output, { incoming = '', signature = '' } = {}) {
  let text = String(output || '').trim();
  text = text.replace(/^["'«»\s]+|["'«»\s]+$/g, '');
  text = text.replace(/\s*\n\s*/g, '\n').trim();

  if (!text) return { ok: false, reason: 'empty', text: '' };
  if (text.length > 240) return { ok: false, reason: 'too long', text: '' };
  if (/https?:\/\/|www\./i.test(text)) return { ok: false, reason: 'link', text: '' };
  if (/\d{9,}/.test(text)) return { ok: false, reason: 'long number', text: '' };
  if (FORBIDDEN_OUTPUT.test(text)) return { ok: false, reason: 'forbidden topic', text: '' };
  // Only a clearly Arabic message answered in clearly Latin words is a language miss.
  // A short "هه" or an emoji-only reply to an Arabic message is fine.
  const arabicLetters = (String(incoming).match(/[\u0600-\u06FF]/g) || []).length;
  const latinLetters = (text.match(/[A-Za-z]/g) || []).length;
  if (arabicLetters >= 3 && !ARABIC.test(text) && latinLetters >= 8) return { ok: false, reason: 'wrong language', text: '' };
  if (/^(بوت|انا\s*بوت)/.test(text)) return { ok: false, reason: 'self identify', text: '' };

  const lines = text.split('\n').map((l) => l.trim()).filter(Boolean);
  text = lines.slice(0, 2).join('\n');
  if (signature && text.includes(signature)) text = text.replace(signature, '').trim();

  return { ok: true, reason: null, text };
}

/**
 * Produce the reply that will be sent in his name.
 * Never throws: on total failure it returns the holding line and flags it.
 */
export async function generateReply(engine, persona, ctx) {
  const { text, senderName, isSelf, recent, signature } = ctx;

  // Topic blocking removed at the owner's request: the bot may now answer money,
  // meeting and personal questions in his name. What it must not do is invent
  // facts about him - that stays a rule in the persona, and the output checks below
  // still reject links, long numbers and anything that admits to being a bot.

  const messages = buildMessages(persona, { text, senderName, isSelf, recent, memory: ctx.memory, facts: ctx.facts });

  let lastReason = null;
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    const { text: raw, route } = await engine.complete(messages, { maxTokens: 320, temperature: 0.8 });
    if (!raw) {
      lastReason = 'all routes down';
      continue;
    }
    const clean = sanitize(raw, { incoming: text, signature });
    if (clean.ok) return { text: clean.text, route, fallback: false, reason: null };
    lastReason = clean.reason;
    // ask again, telling the model what it did wrong
    messages.push({ role: 'assistant', content: raw.slice(0, 300) });
    messages.push({
      role: 'user',
      content: attempt === 1
        ? `الرد ده مرفوض (${clean.reason}). اكتب رد تاني قصير بالمصري من غير أرقام ولا لينكات ولا كلام عن إنك بوت، ومن غير ما تقول إنك بترد بدل حد.`
        : `لسه مرفوض (${clean.reason}). اكتب رد قصير جدا بالمصري، كلمة أو كلمتين، زي ما بترد على واتساب.`,
    });
  }
  if (lastReason === 'all routes down') {
    return { text: HOLDING_LINE, route: null, fallback: true, reason: lastReason };
  }
  // Never answer a real message with a deferral: a plain short line reads human.
  const line = SAFE_LINES[Math.floor(Math.random() * SAFE_LINES.length)];
  return { text: line, route: null, fallback: true, reason: lastReason || 'rejected' };
}
