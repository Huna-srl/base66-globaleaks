// Base66 voice pilot, 2026-12-20. No recorded samples or external dependencies.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { renderA3Plus, profileA } from '../../client/app/workers/base66/voice_a3plus.mjs';
assert.deepEqual(profileA,{bands:24,warp:.16,cutoff:30});
function testSignal(sr,duration) {
  const pattern=[.08,.27,.39,.59,.78,1.02,1.24,1.38,1.59,1.78];
  const unit=new Float32Array(2*sr);
  for (const t of pattern) {
    for(let i=Math.round((t-.05)*sr);i<Math.round((t+.05)*sr);i++){
      const carrier=Math.sin(2*Math.PI*320*i/sr)+.32*Math.sin(2*Math.PI*640*i/sr);
      unit[i]=.08*(1+Math.cos(Math.PI*(i/sr-t)/.05))*carrier;
    }
  }
  const input=new Float32Array(sr*duration);
  for(let i=0;i<input.length;i+=unit.length)input.set(unit.subarray(0,input.length-i),i);
  return input;
}
function compare(x,sr) {
  const a=renderA3Plus(x.slice(),sr);
  const b=renderA3Plus(x,sr);
  assert.deepEqual(a,b);assert.ok(x.every(v=>v===0));
  assert.ok(a.every(v=>Number.isFinite(v)&&Math.abs(v)<.941));
  const energy=f=>{
    let re=0,im=0;
    for(let i=0;i<a.length;i++){const phi=i*2*Math.PI*f/sr;re+=a[i]*Math.cos(phi);im+=a[i]*Math.sin(phi);}
    return Math.hypot(re,im);
  };
  assert.ok(energy(165)>5*Math.max(energy(100),energy(240)));
  return a;
}
for(const sr of [8000,16000,24000,44100,48000]) compare(testSignal(sr,2),sr);
for(const [x,sr] of [[new Float32Array(8000),8000],[testSignal(48000,1),96000],
 [new Float32Array(100).fill(.2),48000],[new Float32Array(8000).fill(NaN),8000],
 [new Float32Array(8000*600+1).fill(.2),8000]]){
  assert.throws(()=>renderA3Plus(x,sr));assert.ok(x.every(v=>v===0));
}
const src=readFileSync(new URL('../../client/app/workers/base66/voice_a3plus.mjs',import.meta.url),'utf8');
assert.doesNotMatch(src,/\b(fetch|XMLHttpRequest|sendBeacon|WebSocket|localStorage|indexedDB|sessionStorage|getUserMedia|SpeechRecognition)\b/);
console.log("PASS: fixed profile A3+, five rates, signal checks, invalid input, input clearing.");
if(process.argv.includes('--long')){
  const sr=process.argv.includes("--24k")?24000:48000,input=testSignal(sr,600),start=performance.now();
  const out=renderA3Plus(input,sr);
  assert.ok(input.every(v=>v===0)&&out.every(v=>Number.isFinite(v)&&Math.abs(v)<.941));
  console.log({inputSeconds:600,outputSeconds:out.length/sr,elapsedMs:Math.round(performance.now()-start),peakRSSMiB:Math.round(process.resourceUsage().maxRSS/1024)});
}
// Simulate the worker's transfer list. No browser, client or server required.
for (const valid of [true,false]){
  const sr=24000,input=valid?testSignal(sr,2):new Float32Array(sr);
  const responses=[];
  let closed=false;
  globalThis.self={postMessage:(message,transfer=[])=>responses.push(structuredClone(message,{transfer})),close:()=>{closed=true;}};
  await import('../../client/app/workers/base66/voice_a3plus_worker.mjs?valid='+valid);
  const data=structuredClone({samples:input.buffer,sampleRate:sr},{transfer:[input.buffer]});
  assert.equal(input.byteLength,0);
  globalThis.self.onmessage({data});
  assert.equal(responses.length,1);assert.ok(closed);assert.equal(globalThis.self.onmessage,null);
  if(valid) {
    assert.equal(responses[0].ok,true);assert.equal(responses[0].sampleRate,sr);
    assert.deepEqual(new Float32Array(responses[0].samples),renderA3Plus(testSignal(sr,2),sr));
  } else assert.deepEqual(responses[0],{ok:false});
  delete globalThis.self;
}
console.log("PASS: simulated single-use worker, transferable PCM and failure without audio.");
