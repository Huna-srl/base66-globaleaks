// Base66, 2026-12-20. Single-use module worker for prefiltered A, never raw mic data.
// Terminate the worker on cancellation, permission changes and component destruction.
// Use an owned ArrayBuffer, transferred rather than cloned. Never echo failed inputs.
import { renderA3Plus } from './voice_a3plus.mjs';
self.onmessage = event => {
  self.onmessage = null;
  try {
    const {samples, sampleRate} = event.data;
    if (!(samples instanceof ArrayBuffer))throw new Error();
    const out=renderA3Plus(new Float32Array(samples),sampleRate);
    self.postMessage({ok:true,sampleRate,samples:out.buffer},[out.buffer]);
  } catch {
    self.postMessage({ok:false});
  } finally {
    self.close();
  }
};
