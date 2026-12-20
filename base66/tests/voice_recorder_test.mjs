// Base66, 2026-12-20. Node 24. Synthetic integration test of the actual component
// methods and worker with stand-ins for Angular, Web Audio, MediaRecorder and Flow.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {stripTypeScriptTypes} from 'node:module';
import {setImmediate as tick} from 'node:timers/promises';
const root = new URL('../../client/app/', import.meta.url);
const dir = new URL('src/shared/partials/voice-recorder/', root);
const ts = readFileSync(new URL('voice-recorder.component.ts',dir),'utf8');
const helper = readFileSync(new URL('voice-a3plus.ts',dir),'utf8');
const policy = readFileSync(new URL('src/services/helper/trusted-types.service.ts',root),'utf8');
const path = '/workers/base66-a3plus.worker.js';
assert.ok(policy.includes("'"+path+"'"));
assert.ok(readFileSync(new URL('../Gruntfile.js',root),'utf8').includes("filename: '"+path.split('/').pop()+"'"));
assert.doesNotMatch(ts+helper,/SpeechRecognition|sendBeacon|XMLHttpRequest|localStorage|fetch\(/);
const source = helper.replace('export async','async') + '\n' +
  ts.slice(ts.indexOf('const VOCODER_BAND_MIN_HZ'),ts.indexOf('@Component')) +
  'class Recorder {\n' + ts.slice(ts.indexOf('  _fakeModel =')).replace(/^  readonly .*$/gm,'');
const Recorder = new Function(stripTypeScriptTypes(source)+'\nreturn Recorder;')();
const track = () => ({stopped:false, stop(){this.stopped=true;},addEventListener(){}});
const micTrack=track(), mic={getTracks:()=>[micTrack],getAudioTracks:()=>[micTrack]};
const destination={getTracks:()=>[]};
globalThis.window = new EventTarget();
Object.defineProperty(navigator,'mediaDevices',{value:{getUserMedia:async()=>mic}});
function node() {
  return {gain:{},Q:{},frequency:{},threshold:{},knee:{},ratio:{},attack:{},release:{},
    connect(){},start(){},setPeriodicWave(){}};
}
globalThis.AudioContext = class {
  sampleRate=48000;
  createGain=node; createDynamicsCompressor=node; createOscillator=node; createPeriodicWave=node;
  createBufferSource=node; createBiquadFilter=node; createWaveShaper=node;
  createMediaStreamSource(s){assert.equal(s,mic);return node();}
  createMediaStreamDestination(){return {stream:destination};}
  createBuffer(){return {duration:2,getChannelData:()=>new Float32Array(96000)};}
  close(){}
};
globalThis.MediaRecorder=class {
  static isTypeSupported(){return true;}
  constructor(stream){assert.equal(stream,destination);this.stream=stream;}
  start(){this.state='recording';}
  stop(){
    this.state='inactive';
    queueMicrotask(()=>{
      for(const chunk of ['first','last']) this.ondataavailable?.({data:new Blob([chunk])});
      this.onstop?.();
    });
  }
};
let mode, lastWorker,workerCount=0;
globalThis.OfflineAudioContext=class {
  decodeAudioData(bytes){
    assert.equal(new TextDecoder().decode(bytes),'firstlast');
    if(mode==='decode')throw Error();
    const pcm=Float32Array.from({length:48000},(_,i)=>
      .1*Math.sin(i*.13)*(1+Math.cos(i*Math.PI/2400)));
    return {getChannelData:()=>pcm,numberOfChannels:1,length:pcm.length,sampleRate:24000};
  }
};
globalThis.Worker=class {
  constructor(url){
    assert.equal(url,path);workerCount++;
    if(mode==='blocked')throw Error();
    lastWorker=this;
  }
  terminate(){this.done=true;}
  postMessage(message,transfer){
    const data=structuredClone(message,{transfer});
    if(mode==='pending')return;
    if(mode==='invalid')return this.onmessage({data:{ok:true,samples:data.samples,sampleRate:0}});
    if(mode==='worker')return this.onerror();
    globalThis.self={close(){},postMessage:(output,buffers=[])=>{
      this.onmessage({data:structuredClone(output,{transfer:buffers})});
    }};
    this.run=import(new URL('workers/base66/voice_a3plus_worker.mjs?run='+workerCount,root))
      .then(()=>self.onmessage({data}));
  }
};
function setup(test) {
  mode=test;
  const uploads={},shared=[];
  const r=new Recorder();
  Object.assign(r,{
    field:()=>({id:'voice',attrs:{min_len:{value:'0'},max_len:{value:'600'}}}),
    fileUploadUrl:()=>'/existing',uploads:()=>uploads,viewerFrame:()=>null,
    appData:{public:{node:{maximum_filesize:test==='size'?.001:30}}},
    sanitizer:{bypassSecurityTrustResourceUrl:url=>url},cd:{markForCheck(){}},renderScheduler:{schedule(){}},
    submissionService:{setSharedData:f=>shared.push(f),getSharedData:()=>shared},
    notifyFileUpload:{emit:x=>assert.equal(x,uploads)},
    utilsService:{getFlowInstance(opts){
      assert.deepEqual(opts,{target:'/existing',singleFile:true,query:{type:'audio.wav',reference_id:'voice'}});
      return {files:[],addFile(f){if(test!=='flow')this.files.push(f);},cancel(){this.files=[];}};
    }}
  });
  r.ngOnInit();
  return {r,uploads,shared};
}
for(const t of ['success','worker','blocked','decode','invalid','size','flow','cancel','pending','destroy']){
  const {r,uploads,shared}=setup(t);
  await r.triggerRecording('voice');
  assert.equal(r.activeButton,'record');
  r.onStop();
  assert.ok(r.isRecording && r.processing && micTrack.stopped);
  assert.equal(r._fakeModel,'');
  if(t==='cancel')r.deleteRecording();
  if(t==='destroy')r.ngOnDestroy();
  await tick();
  if(t==='pending'){r.deleteRecording();assert.ok(lastWorker.done);}
  await lastWorker?.run;
  await tick();
  if(t==='success'){
    assert.equal(r._fakeModel,'audio');assert.equal(shared[0],uploads.voice);
    const file=uploads.voice.files[0];
    assert.equal(file.name,'audio.wav');assert.equal(file.type,'audio/wav');
    const buf=Buffer.from(await file.arrayBuffer());
    assert.equal(buf.toString('ascii',0,4),'RIFF');assert.equal(buf.readUInt32LE(24),24000);
    assert.equal(buf.readUInt32LE(40),buf.length-44);assert.ok(buf.length>48000);
    let preview;
    const frame={postMessage:msg=>{preview=msg.blob;}};
    r.viewerFrame=()=>({nativeElement:{contentWindow:frame}});
    for(const src of [{},frame]){
      const e=new Event('message');e.source=src;window.dispatchEvent(e);
      assert.equal(preview,src===frame?file:undefined);
    }
    r.deleteRecording();
  } else if(!['cancel','destroy','pending'].includes(t))assert.ok(r.error,t);
  assert.ok(!r.isRecording && !r._fakeModel && !uploads.voice && !shared.length,t);
  r.ngOnDestroy();
}
const {r}=setup('late');
let grant;
navigator.mediaDevices.getUserMedia=()=>new Promise(resolve=>{grant=resolve;});
micTrack.stopped=false;
const starting=r.triggerRecording('voice');
r.ngOnDestroy();grant(mic);await starting;assert.ok(micTrack.stopped && !r.isRecording);
console.log('PASS: final WAV only, preview, removal, size, failure paths, cancellation and late permission.');
