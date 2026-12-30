import { getContentType } from '@whiskeysockets/baileys';

const WRAPPERS = [
  'ephemeralMessage',
  'viewOnceMessage',
  'viewOnceMessageV2',
  'viewOnceMessageV2Extension',
  'documentWithCaptionMessage',
  'editedMessage',
];

/** Peel WhatsApp's wrapper messages so the real content is reachable. */
export function unwrap(message) {
  let msg = message;
  for (let i = 0; i < 4 && msg; i += 1) {
    const type = getContentType(msg);
    if (type && WRAPPERS.includes(type)) {
      msg = msg[type]?.message;
    } else {
      break;
    }
  }
  return msg;
}

const IGNORED = new Set([
  'protocolMessage',
  'senderKeyDistributionMessage',
  'reactionMessage',
  'pollUpdateMessage',
  'pollCreationMessage',
  'pollCreationMessageV2',
  'pollCreationMessageV3',
  'messageContextInfo',
  'keepInChatMessage',
  'pinInChatMessage',
  'requestPhoneNumberMessage',
  'interactiveResponseMessage',
]);

/**
 * Turn a raw WhatsApp message into { text, kind }.
 * kind is a short human label used in the log, e.g. text / image / voice.
 */
export function extractContent(rawMessage) {
  const msg = unwrap(rawMessage);
  if (!msg) return { text: '', kind: 'unknown' };
  const type = getContentType(msg);
  if (!type) return { text: '', kind: 'unknown' };
  if (IGNORED.has(type)) return null;
  const body = msg[type] || {};

  switch (type) {
    case 'conversation':
      return { text: String(body || ''), kind: 'text' };
    case 'extendedTextMessage':
      return { text: String(body.text || ''), kind: 'text' };
    case 'imageMessage':
      return { text: String(body.caption || ''), kind: 'image' };
    case 'videoMessage':
      return { text: String(body.caption || ''), kind: 'video' };
    case 'ptvMessage':
      return { text: String(body.caption || ''), kind: 'video' };
    case 'audioMessage':
      return { text: '', kind: body.ptt ? 'voice' : 'audio' };
    case 'stickerMessage':
      return { text: '', kind: 'sticker' };
    case 'documentMessage':
      return { text: String(body.caption || body.fileName || ''), kind: 'document' };
    case 'locationMessage':
      return { text: body.degreesLatitude != null ? `(${body.degreesLatitude}, ${body.degreesLongitude})` : '', kind: 'location' };
    case 'liveLocationMessage':
      return { text: '', kind: 'location' };
    case 'contactMessage':
    case 'contactsArrayMessage':
      return { text: body.displayName || '', kind: 'contact' };
    case 'buttonsResponseMessage':
      return { text: String(body.selectedButtonId || ''), kind: 'button' };
    case 'listResponseMessage':
      return { text: String(body.singleSelectReply?.selectedRowId || ''), kind: 'button' };
    case 'templateButtonReplyMessage':
      return { text: String(body.selectedId || ''), kind: 'button' };
    default:
      return { text: '', kind: type.replace(/Message$/, '').toLowerCase() || 'unknown' };
  }
}

/** "201234567890:12@s.whatsapp.net" -> "+201234567890"; LIDs keep their digits. */
export function phoneFromJid(jid) {
  if (!jid) return null;
  const user = String(jid).split('@')[0].split(':')[0];
  if (!/^\d+$/.test(user)) return null;
  return `+${user}`;
}

export function jidDomain(jid) {
  return String(jid || '').split('@')[1] || '';
}
