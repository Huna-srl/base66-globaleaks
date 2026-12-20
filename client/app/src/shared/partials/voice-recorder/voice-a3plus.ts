// SPDX-License-Identifier: AGPL-3.0-only
// Base66, 2026-12-20. Input is the output of the live vocoder, never the microphone.
const RATE = 24000;
const MAX_FRAMES = RATE * 600;

export async function finalizeVoice(filtered: Blob, signal: AbortSignal, maxBytes: number): Promise<File> {
  const decoder = new OfflineAudioContext(1, 1, RATE);
  const bytes = await filtered.arrayBuffer();
  signal.throwIfAborted();
  const audio = await decoder.decodeAudioData(bytes);
  signal.throwIfAborted();
  if (audio.sampleRate !== RATE || audio.length > MAX_FRAMES || !audio.length) {
    throw new Error('Unsupported duration');
  }
  // The graph supplies a mono mix. Some MediaRecorder implementations duplicate it.
  const pcm = audio.getChannelData(0).slice();
  for (let i = 0; i < audio.numberOfChannels; i++) audio.getChannelData(i).fill(0);
  const output = await new Promise<ArrayBuffer>((resolve, reject) => {
    const worker = new Worker('/workers/base66-a3plus.worker.js', {type: 'module'});
    const cleanup = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', fail);
      worker.terminate();
    };
    const fail = () => {
      cleanup();
      reject(new Error('Voice processing stopped'));
    };
    const timer = setTimeout(fail, 120000);
    signal.addEventListener('abort', fail, {once: true});
    worker.onerror = worker.onmessageerror = fail;
    worker.onmessage = ({data}) => {
      if (data?.ok !== true || data.sampleRate !== RATE || !(data.samples instanceof ArrayBuffer) ||
          !data.samples.byteLength || data.samples.byteLength % 4) {
        fail();
        return;
      }
      cleanup();
      resolve(data.samples);
    };
    try {
      worker.postMessage({samples: pcm.buffer, sampleRate: RATE}, [pcm.buffer]);
    } catch {
      pcm.fill(0);
      fail();
    }
  });
  const result = new Float32Array(output);
  try {
    signal.throwIfAborted();
    if (!(44 + 2 * result.length <= maxBytes)) throw new RangeError('File limit');
    return wav(result);
  } finally {
    result.fill(0);
  }
}

// Only the final A3+ samples enter this file. No metadata or source filename.
function wav(pcm: Float32Array): File {
  const length = pcm.length * 2;
  const bytes = new ArrayBuffer(44 + length);
  const view = new DataView(bytes);
  view.setUint32(0, 0x52494646); // RIFF
  view.setUint32(4, length + 36, true);
  view.setUint32(8, 0x57415645); // WAVE
  view.setUint32(12, 0x666d7420); // fmt
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, RATE, true);
  view.setUint32(28, RATE * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  view.setUint32(36, 0x64617461); // data
  view.setUint32(40, length, true);
  let audible = false;
  for (let i = 0; i < pcm.length; i++) {
    if (!Number.isFinite(pcm[i]) || Math.abs(pcm[i]) > 1) throw new Error('Invalid PCM');
    const sample = Math.round(pcm[i] * 32767);
    if (sample) audible = true;
    view.setInt16(44 + 2 * i, sample, true);
  }
  if (!audible) throw new Error('Empty output');
  return new File([bytes], 'audio.wav', {type: 'audio/wav', lastModified: 0});
}
