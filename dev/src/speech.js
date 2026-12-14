// Read aloud with the system's voices (Windows "Natural" voices in Edge sound best).
let speaking = false;
let cancelToken = 0;

function pickVoice() {
  const vs = speechSynthesis.getVoices().filter((v) => /^en/i.test(v.lang));
  return vs.find((v) => /natural/i.test(v.name) && /en-US/i.test(v.lang))
    || vs.find((v) => /natural/i.test(v.name))
    || vs.find((v) => v.default) || vs[0] || null;
}

function chunks(text) {
  const parts = text.replace(/\s+/g, ' ').match(/[^.!?;:]+[.!?;:]*\s*/g) || [];
  const out = []; let cur = '';
  for (const p of parts) {
    if ((cur + p).length > 220 && cur) { out.push(cur); cur = ''; }
    cur += p;
  }
  if (cur.trim()) out.push(cur);
  return out;
}

function say(text, voice) {
  return new Promise((resolve) => {
    const u = new SpeechSynthesisUtterance(text);
    if (voice) { u.voice = voice; u.lang = voice.lang; }
    u.rate = 1; u.onend = resolve; u.onerror = resolve;
    speechSynthesis.speak(u);
  });
}

export const isSpeaking = () => speaking;

export function stopSpeaking() {
  cancelToken++;
  speaking = false;
  speechSynthesis.cancel();
}

/**
 * pages: async generator yielding { pageNumber, text }. onPage called as each page starts.
 */
export async function speak(source, { onPage, onEnd } = {}) {
  if (!('speechSynthesis' in window)) throw new Error('unsupported');
  stopSpeaking();
  const token = ++cancelToken;
  speaking = true;
  if (!speechSynthesis.getVoices().length) await new Promise((r) => { speechSynthesis.onvoiceschanged = r; setTimeout(r, 800); });
  const voice = pickVoice();
  try {
    for await (const { pageNumber, text } of source) {
      if (token !== cancelToken) return;
      onPage?.(pageNumber);
      for (const c of chunks(text)) {
        if (token !== cancelToken) return;
        await say(c, voice);
      }
    }
  } finally {
    if (token === cancelToken) { speaking = false; onEnd?.(); }
  }
}
