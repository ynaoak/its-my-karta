import { load } from './vendor/chibi/js/tts.mjs';

// While the models load, only keep the most recent card.
let speaker, latest;
self.onmessage = async ({ data }) => {
  latest = data;
  if (!data) return;
  try {
    speaker ??= load('chibi-tts', { base: '/chibi-models' });
    const model = await speaker;
    if (latest !== data) return;
    const { audio, sampleRate } = model.speak(data.text, { voice: data.voice, speed: data.speed });
    if (!audio.length) throw new Error('empty speech');
    self.postMessage({ id: data.id, audio, sampleRate }, [audio.buffer]);
  } catch {
    if (latest === data) self.postMessage({ id: data.id, failed: true });
  }
};
