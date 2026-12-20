// SPDX-License-Identifier: AGPL-3.0-only
// Base66, 2026-12-20. Experimental A3+ candidate extracted from the voice lab.
// Retain upstream GlobaLeaks notices and additional terms when integrating.
// Only for mono PCM already filtered with profile A. No device or network access.
export const profileA = Object.freeze({bands:24,warp:.16,cutoff:30});

// A3, experimental offline post-processing. Input: already vocoded mono A.
// The time landmarks are acoustic energy peaks, not a linguistic syllabification.
function clamp(x,a,b){return Math.max(a,Math.min(x,b));}
function percentile(a,p){const b=Array.from(a).sort((x,y)=>x-y);return b.length?b[Math.floor(p*(b.length-1))]:0;}
function a3Landmarks(x,sr){
  const step=Math.round(.005*sr),n=Math.ceil(x.length/step);
  if(!Number.isFinite(sr)||sr<8000||sr>192000||x.length<sr*.45)throw Error("Registra una frase più lunga.");
  const low=1-Math.exp(-2*Math.PI*180/sr),high=1-Math.exp(-2*Math.PI*3200/sr);
  let u=0,v=0;
  const power=new Float64Array(n);
  for(let i=0;i<x.length;i++){
    const s=x[i];if(!Number.isFinite(s))throw Error("Campione audio non valido.");
    u+=low*(s-u);v+=high*(s-v);
    power[Math.floor(i/step)]+=(v-u)*(v-u)/step;
  }
  // 5 ms frames, Gaussian smoothing in amplitude, ~15 ms standard deviation.
  const amp=power.map(Math.sqrt),db=new Float64Array(n);
  for(let k=0;k<n;k++){
    let total=0,weight=0;
    for(let d=-9;d<=9;d++){const w=Math.exp(-d*d/18);total+=amp[clamp(k+d,0,n-1)]*w;weight+=w;}
    db[k]=20*Math.log10(total/weight+1e-10);
  }
  const ceiling=percentile(db,.97),floor=percentile(db,.12);
  if(ceiling < -90)throw Error("Audio troppo debole per stimare il ritmo.");
  const gate=Math.max(ceiling-28,Math.min(ceiling-13,floor+8)),peaks=[];
  for(let k=1;k+1<n;k++){
    if(db[k]<gate||db[k]<=db[k-1]||db[k]<db[k+1])continue;
    let l=db[k],r=db[k];
    for(let j=1;j<=33;j++){l=Math.min(l,db[Math.max(0,k-j)]);r=Math.min(r,db[Math.min(n-1,k+j)]);}
    const prominence=db[k]-Math.max(l,r);
    if(prominence>=2.2)peaks.push({k,level:db[k],score:db[k]+.35*Math.min(15,prominence)});
  }
  const chosen=[];
  for(const p of peaks.sort((a,b)=>b.score-a.score)){
    if(!chosen.some(q=>Math.abs(p.k-q.k)*step<sr*.095))chosen.push(p);
  }
  chosen.sort((a,b)=>a.k-b.k);
  return {chosen,step,db,gate};
}
function a3Plan(x,sr){
  const {chosen,step,db,gate}=a3Landmarks(x,sr);
  const target=.19*sr,goal=percentile(chosen.map(t=>t.level),.5);
  const anchors=[{src:0,dst:0,level:0}],deltas=[];
  let previous=null,offset=0;
  for(const p of chosen){
    const src=Math.round((p.k+.5)*step);
    if(previous){
      const span=src-previous.src;
      let silent=0,longest=0;
      for(let k=previous.k;k<=p.k;k++){silent=db[k]<gate-2?silent+1:0;longest=Math.max(longest,silent);}
      // Leave inter-phrase gaps intact. Bound the changes applied within phrases.
      if(span<=.43*sr&&longest*step<.135*sr){
        const adjusted=Math.round(clamp(span+.8*(target-span),.72*span,1.42*span));
        offset+=adjusted-span;deltas.push({before:span/sr,after:adjusted/sr});
      }
    }
    const a={src,dst:src+offset,level:clamp(.65*(goal-p.level),-5,5),k:p.k};
    anchors.push(a);previous=a;
  }
  if(deltas.length<2)throw Error("Troppo pochi intervalli utili. Prova con una frase continua di almeno 5 secondi.");
  anchors.push({src:x.length,dst:x.length+offset,level:0});
  return {anchors,deltas};
}
function a3Level(x,anchors,sr){
  const out=new Float32Array(x.length);let q=0;
  for(let i=0;i<x.length;i++){
    while(i>=anchors[q+1].src&&q<anchors.length-2)q++;
    const a=anchors[q],b=anchors[q+1],gap=b.src-a.src;
    let dB;
    if(gap>sr*.43||!q||q===anchors.length-2){
      const ramp=Math.min(.13*sr,gap/2);
      dB=a.level*Math.max(0,1-(i-a.src)/ramp)+b.level*Math.max(0,1-(b.src-i)/ramp);
    }else{
      const t=(i-a.src)/gap;dB=a.level+(b.level-a.level)*t*t*(3-2*t);
    }
    out[i]=x[i]*Math.pow(10,dB/20);
  }
  return out;
}
// Windowed overlap-add with local correlation search, driven by the monotone time map.
function a3Stretch(x,sr,anchors){
  const hop=Math.round(sr*.010),frame=hop*3,search=Math.round(sr*.004);
  const outLen=anchors[anchors.length-1].dst;
  const sum=new Float32Array(outLen),weight=new Float32Array(outLen);
  const win=Float32Array.from({length:frame},(_,i)=>Math.max(.0001,.5-.5*Math.cos(2*Math.PI*i/(frame-1))));
  const stride=Math.max(1,Math.round(sr/6000)),scan=Math.max(1,Math.round(sr/12000));
  let seg=0,last=-1;
  for(let pos=0;;pos=Math.min(pos+hop,outLen-frame)){
    const mid=pos+frame/2;
    while(seg+2<anchors.length&&anchors[seg+1].dst<=mid)seg++;
    const a=anchors[seg],b=anchors[seg+1];
    const center=Math.round(a.src+(mid-a.dst)*(b.src-a.src)/(b.dst-a.dst)-frame/2);
    const nominal=clamp(center,0,x.length-frame);
    let at=nominal;
    if(pos===0)at=0;
    else if(pos===outLen-frame)at=x.length-frame;
    else{
      const lo=Math.max(0,nominal-search,last+1),hi=Math.min(x.length-frame,nominal+search,last+frame-1);
      if(hi<lo)throw Error("Mappa temporale non valida.");
      let best=-Infinity;
      function consider(t){
        let ab=0,aa=0,bb=0;
        for(let j=0;j<frame-hop;j+=stride){
          const w=weight[pos+j];if(w<.03)continue;
          const y=sum[pos+j]/w,v=x[t+j];aa+=y*y;bb+=v*v;ab+=y*v;
        }
        const corr=aa>1e-12&&bb>1e-12?ab/Math.sqrt(aa*bb):0;
        const score=corr-.055*Math.abs(t-nominal)/search;
        if(score>best){best=score;at=t;}
      }
      consider(clamp(nominal,lo,hi));
      for(let t=lo;t<=hi;t+=scan)consider(t);
      const coarse=at;
      for(let t=Math.max(lo,coarse-scan+1);t<=Math.min(hi,coarse+scan-1);t++)consider(t);
    }
    if(at<last||at>last+frame||at<0||at+frame>x.length)throw Error("Intervallo audio non coperto.");
    last=at;
    for(let j=0;j<frame;j++){sum[pos+j]+=x[at+j]*win[j];weight[pos+j]+=win[j];}
    if(pos===outLen-frame)break;
  }
  for(let i=0;i<outLen;i++){
    if(!(weight[i]>0))throw Error("Errore di sovrapposizione.");
    sum[i]/=weight[i];
  }
  return sum;
}
function a3Measure(x){
  let power=0,peak=0;
  for(let i=0;i<x.length;i++){const s=x[i];if(!Number.isFinite(s))throw Error("Campioni non validi.");power+=s*s;peak=Math.max(peak,Math.abs(s));}
  return {peak,rms:Math.sqrt(power/x.length)};
}
function a3Process(x,sr){
  const {anchors,deltas}=a3Plan(x,sr);
  const y=a3Stretch(a3Level(x,anchors,sr),sr,anchors);
  const a=a3Measure(x),b=a3Measure(y);
  if(!(Math.min(a.rms,b.rms)>1e-7))throw Error("Audio troppo debole.");
  const scale=Math.min(a.rms/b.rms,.98/b.peak);
  for(let i=0;i<y.length;i++)y[i]*=scale;
  return {data:y,anchors,deltas};
}
// Harmonic resynthesis of the processed A3 waveform only. No F0 tracking
// of the speaker, speech recognition or model download. One common analysis.
function dynAnalyze(x,sr) {
  const meter=a3Measure(x);
  if(x.length<sr*.45||meter.rms<1e-7||sr<8000||sr>192000)throw Error("Audio troppo breve o troppo debole per il confronto.");
  const step=Math.round(.005*sr),n=Math.ceil(x.length/step);
  const upper=Math.min(8000,sr*.46),lo=135,bandCount=24;
  const ratio=Math.log(upper/lo)/(bandCount-1),bands=[];
  const weight=new Float64Array(n),dry=new Float32Array(x.length);
  for(let i=0;i<x.length;i++)weight[Math.floor(i/step)]+=x[i]*x[i]/step;
  // 24 log-spaced resonators estimate the spectrum. Smooth band power
  // symmetrically in time so all syntheses share the same landmarks.
  for(let j=0;j<bandCount;j++) {
    const center=lo*Math.exp(j*ratio),width=Math.max(115,center*ratio*1.40);
    const w=2*Math.PI*center/sr,alpha=Math.sin(w)*width/(2*center);
    const b0=alpha/(1+alpha),a1=2*Math.cos(w)/(1+alpha),a2=(alpha-1)/(1+alpha);
    let s1=0,s2=0,t1=0,t2=0;
    const power=new Float64Array(n),mag=new Float32Array(n);
    for(let i=0,k=0;k<n;k++){
      const end=Math.min(x.length,i+step);let p=0;
      for(;i<end;i++){
        const s=b0*(x[i]-(i>1?x[i-2]:0))+a1*s1+a2*s2;
        const t=b0*(s-s2)+a1*t1+a2*t2;
        s2=s1;s1=s;t2=t1;t1=t;p+=t*t;
      }
      power[k]=p/(width*step);
    }
    for(let k=0;k<n;k++){
      let total=0;
      for(let d=-3;d<=3;d++)total+=power[clamp(k+d,0,n-1)]*(4-Math.abs(d));
      mag[k]=Math.sqrt(total/16);
    }
    bands.push(mag);
  }
  // Retain high-frequency consonant detail from A3 above the harmonic region.
  const split=Math.min(4650,sr*.365),omega=2*Math.PI*Math.min(2450,sr*.30)/sr;
  const alpha=Math.sin(omega)/Math.SQRT2,b=(1+Math.cos(omega))/(2*(1+alpha));
  const c1=2*Math.cos(omega)/(1+alpha),c2=(alpha-1)/(1+alpha);
  for(let pass=0;pass<2;pass++){
    let p1=0,p2=0,y1=0,y2=0;
    for(let i=0;i<x.length;i++){
      const p=pass?dry[i]:x[i],y=b*(p-2*p1+p2)+c1*y1+c2*y2;
      p2=p1;p1=p;y2=y1;y1=y;dry[i]=y;
    }
  }
  const upperPower=new Float64Array(n);
  for(let i=0;i<dry.length;i++)upperPower[Math.floor(i/step)]+=dry[i]*dry[i]/step;
  const rms=weight.map((_,k)=>{
    let a=0;
    for(let j=-2;j<=2;j++){const ix=clamp(k+j,0,n-1);a+=Math.max(.02*weight[ix],weight[ix]-1.08*upperPower[ix])*(3-Math.abs(j));};
    return Math.sqrt(a/9);
  });
  return {step,n,sr,bands,lo,ratio,split,dry,rms,length:x.length};
}
function synthesizePlus(analysis) {
  const {step,n,sr,bands,lo,ratio,split,dry,rms,length}=analysis;
  const y=new Float32Array(length),top=Math.min(sr*.445,split*1.12);
  const maxH=Math.floor(top/165),old=new Float64Array(maxH+1),next=new Float64Array(maxH+1);
  const table=new Float32Array(16384);
  for(let i=0;i<table.length;i++)table[i]=Math.sin(i*2*Math.PI/table.length);
  const phases=Float64Array.from({length:maxH+1},(_,h)=>((h*h*.061803398875)%1)*16384);
  function amplitudes(k,ctrl,dest){
    const row=Math.min(n-1,k);
    let energy=0;
    for(let h=1;h<=maxH;h++){
      const f=ctrl.hz*h;
      if(f>=top){dest[h]=0;continue;}
      const pos=clamp(Math.log(f/(ctrl.scale*lo))/ratio,0,bands.length-1.00001);
      const ix=Math.floor(pos),mix=pos-ix;
      const mag=bands[ix][row]*(1-mix)+bands[ix+1][row]*mix;
      const taper=clamp((top-f)/(top*.24),0,1);
      const amp=mag*taper*(.7+Math.min(1.4,f/1450));
      dest[h]=amp;energy+=amp*amp;
    }
    const gain=energy>1e-22?rms[row]*Math.SQRT2/Math.sqrt(energy):0;
    for(let h=1;h<=maxH;h++)dest[h]*=gain;
  }
  let phase=0;
  const ctrl={hz:165,scale:1.06};
  amplitudes(0,ctrl,old);
  for(let k=0;k<n;k++){
    const start=k*step,end=Math.min(length,start+step);
    amplitudes(k+1,ctrl,next);
    const active=maxH;
    const denom=end-start;
    for(let i=start;i<end;i++){
      const t=(i-start)/denom;
      let s=0;
      for(let h=1;h<=active;h++){
        const pos=(h*phase+phases[h])&16383;
        s+=(old[h]+(next[h]-old[h])*t)*table[pos];
      }
      y[i]=s+1.24*dry[i];
      phase+=ctrl.hz*16384/sr;
      if(phase>=16384)phase-=16384;
    }
    old.set(next);
  }
  return y;
}

/**
 * Post-process a disposable mono copy of A's output. The caller must pass a
 * dedicated buffer, never a microphone source. Clears the input even on error.
 * Only A3+ is returned. A failure must stop the upload, with no audio fallback.
 */
export function renderA3Plus(input,sampleRate) {
  if(!(input instanceof Float32Array))throw new TypeError("Expected mono Float32Array");
  let a3,analysis;
  try {
    if(!Number.isInteger(sampleRate)||sampleRate<8000||sampleRate>48000||
       input.length>600*sampleRate||input.length<sampleRate*.45)
      throw new RangeError("Unsupported duration or sample rate");
    a3=a3Process(input,sampleRate).data;
    analysis=dynAnalyze(a3,sampleRate);
    const out=synthesizePlus(analysis);
    const {peak,rms}=a3Measure(out);
    if(!(peak>0&&rms>1e-8))throw new Error("Unusable signal");
    const factor=Math.min(.94/peak,.06/rms,8*a3Measure(a3).rms/rms);
    for(let i=0;i<out.length;i++)out[i]*=factor;
    return out;
  } finally {
    input.fill(0);
    if(a3)a3.fill(0);
    if(analysis){analysis.dry.fill(0);analysis.rms.fill(0);for(const band of analysis.bands)band.fill(0);}
  }
}
