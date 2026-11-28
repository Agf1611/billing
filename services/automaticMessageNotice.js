'use strict';

const NOTICE = 'Pesan otomatis dari SICKAS';
const NOTICE_LINE = /^[ \t]*_?Pesan otomatis dari SICKAS_?[ \t]*(?:\r?\n|$)/gim;

function withoutNotice(text) {
  return String(text || '').replace(NOTICE_LINE, '').trim();
}

function appendAutomaticNotice(text) {
  const body = withoutNotice(text);
  return body ? `${body}\n\n_${NOTICE}_` : '';
}

// ponytail: label readable messages only; audio, polls and protocol actions keep their native payloads.
function markAutomaticPayload(payload) {
  if (!payload || typeof payload !== 'object' || payload.edit || payload.delete || payload.react) return payload;
  for (const wrapper of ['viewOnceMessage', 'viewOnceMessageV2', 'ephemeralMessage']) {
    if (payload[wrapper]?.message) return {
      ...payload,
      [wrapper]: { ...payload[wrapper], message: markAutomaticPayload(payload[wrapper].message) }
    };
  }
  for (const key of ['interactiveMessage', 'buttonsMessage', 'listMessage']) {
    const rich = payload[key];
    if (!rich) continue;
    const field = key === 'buttonsMessage' ? 'contentText' : 'description';
    const body = key === 'interactiveMessage' ? rich.body?.text : rich[field];
    const footer = withoutNotice(key === 'interactiveMessage' ? rich.footer?.text : rich.footerText);
    const combinedFooter = footer ? `${footer}\n${NOTICE}` : NOTICE;
    const nextBody = [withoutNotice(body), combinedFooter.length > 60 ? footer : ''].filter(Boolean).join('\n\n');
    const nextFooter = combinedFooter.length > 60 ? NOTICE : combinedFooter;
    return { ...payload, [key]: key === 'interactiveMessage'
      ? { ...rich, body: { ...rich.body, text: nextBody }, footer: { ...rich.footer, text: nextFooter } }
      : { ...rich, [field]: nextBody, footerText: nextFooter } };
  }
  for (const key of ['extendedTextMessage', 'imageMessage', 'videoMessage', 'documentMessage']) {
    if (payload[key]) return { ...payload, [key]: markAutomaticPayload(payload[key]) };
  }
  if (typeof payload.conversation === 'string') return { ...payload, conversation: appendAutomaticNotice(payload.conversation) };
  if (typeof payload.text === 'string') return { ...payload, text: appendAutomaticNotice(payload.text) };
  if (typeof payload.caption === 'string' || payload.image || payload.video || payload.document) {
    return { ...payload, caption: appendAutomaticNotice(payload.caption || 'Lampiran informasi layanan.') };
  }
  return payload;
}

module.exports = { NOTICE, appendAutomaticNotice, markAutomaticPayload };
