import { ReplyEngine } from './src/providers.js';
import { loadPersona, generateReply } from './src/reply.js';

const engine = new ReplyEngine();
const persona = loadPersona();
const samples = [
  ['ازيك يا بودا عامل ايه', 'Mahmoud'],
  ['هتيجي القهوة بكرة؟', 'Karim'],
  ['وحشتني يا بودا', 'Nour'],
  ['ممكن نتكلم في موضوع مهم', 'Ahmed'],
  ['بعتلك الفلوس على فودافون كاش؟', 'Sara'],
  ['هااا انت فين', 'Mahmoud'],
  ['hi boda, are you free today?', 'John'],
];
for (const [text, name] of samples) {
  const t0 = Date.now();
  const r = await generateReply(engine, persona, { text, senderName: name });
  console.log(`${name}: "${text}"\n  -> [${r.route}${r.fallback ? '/' + r.reason : ''}] ${JSON.stringify(r.text)}  (${Date.now() - t0}ms)\n`);
}
