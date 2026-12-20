// One shared audio context. Resume it during the user's gesture, before loading models.
let context,
  worker,
  source,
  pending,
  sequence = 0;
export async function unlockChibi() {
  context ??= new AudioContext();
  if (context.state !== 'running') return context.resume();
}

export function stopChibi() {
  if (pending) {
    worker?.postMessage(null);
    pending.resolve(null);
  }
  source?.stop();
  source = null;
}

function fail() {
  worker?.terminate();
  worker = null;
  pending?.reject(new Error('chibi-tts'));
}

function synthesize(text, voice, speed) {
  if (!worker) {
    worker = new Worker('/chibi-worker.js', { type: 'module' });
    worker.onerror = worker.onmessageerror = fail;
    worker.onmessage = ({ data }) => {
      if (pending?.id !== data.id) return;
      if (data.failed) fail();
      else pending.resolve(data);
    };
  }
  const id = ++sequence;
  const ready = unlockChibi();
  // Bound the delay before device speech takes over, even if resume() never settles.
  const timer = setTimeout(fail, 8000);
  return new Promise((resolve, reject) => {
    pending = {
      id,
      resolve(data) {
        if (!data) resolve(null);
        else ready.then(() => resolve(data), reject);
      },
      reject,
    };
    ready.catch(reject);
    worker.postMessage({ id, text, voice, speed });
  }).finally(() => {
    clearTimeout(timer);
    if (pending?.id === id) pending = null;
  });
}

export async function playChibi(text, voice, speed, current) {
  const result = await synthesize(text, voice, speed);
  if (!result || !current()) return;
  const { audio, sampleRate } = result;
  const buffer = context.createBuffer(1, audio.length, sampleRate);
  buffer.copyToChannel(audio, 0);
  const node = context.createBufferSource();
  node.buffer = buffer;
  node.connect(context.destination);
  node.onended = () => {
    if (source === node) source = null;
  };
  source = node;
  node.start();
}
