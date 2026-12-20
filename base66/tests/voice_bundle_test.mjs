// Base66, 2026-12-20. Run after grunt build, before packaging the candidate.
import assert from 'node:assert/strict';
import {readFileSync, readdirSync} from 'node:fs';
import {brotliDecompressSync} from 'node:zlib';
import {renderA3Plus} from '../../client/app/workers/base66/voice_a3plus.mjs';
const build = new URL('../../client/build/', import.meta.url);
const worker = new URL('workers/base66-a3plus.worker.js', build);
const read = (file) => readFileSync(new URL(file,build));
for (const name of ['js/main.js','workers/crypto.worker.js','workers/base66-a3plus.worker.js','viewer/index.html']) {
  assert.ok(read(name).length > 0);
  if(name.endsWith('.js')) assert.deepEqual(brotliDecompressSync(read(name+'.br')),read(name));
}
assert.ok(read('index.html').includes('randomCspNonce'));
assert.ok(readdirSync(new URL('js/',build)).some(file =>
  file.endsWith('.js') && read('js/'+file).includes('/workers/base66-a3plus.worker.js')));
const response = [];
globalThis.self={postMessage:(data,transfer=[])=>response.push(structuredClone(data,{transfer})),close(){}};
await import(worker);
const x=Float32Array.from({length:48000},(_,i)=>.1*Math.sin(i*.13)*(1+Math.cos(i*Math.PI/2400)));
const expected=renderA3Plus(x.slice(),24000);
self.onmessage({data:{sampleRate:24000,samples:x.buffer}});
assert.equal(response.length,1);
assert.ok(response[0].ok);
assert.deepEqual(new Float32Array(response[0].samples),expected);
console.log('PASS: packaged client, worker, compressed assets and synthetic A3+ output.');
