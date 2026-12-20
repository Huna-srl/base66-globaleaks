import {ChangeDetectorRef, Component, ElementRef, OnDestroy, OnInit, inject, input, viewChild, output} from "@angular/core";
import {RenderSchedulerService} from "@app/shared/services/render-scheduler.service";
import Flow from "@flowjs/flow.js";
import {AuthenticationService} from "@app/services/helper/authentication.service";
import {SubmissionService} from "@app/services/helper/submission.service";
import {AppDataService} from "@app/app-data.service";
import {finalizeVoice} from "./voice-a3plus";
import {Field} from "@app/models/resolvers/field-template-model";
import {DomSanitizer, SafeResourceUrl} from "@angular/platform-browser";
import {UtilsService} from "@app/shared/services/utils.service";
import {ControlContainer, FormsModule, NgForm} from "@angular/forms";

// Base66, 2026-12-20. Profile A first stage, followed by local A3+ only.
// This reduces speaker cues but cannot guarantee anonymity.
const VOCODER_BAND_MIN_HZ = 150;
const VOCODER_BAND_MAX_HZ = 16000;
const VOCODER_BAND_COUNT = 24;
// Above this analysis-band centre speech is mostly noise-like (fricatives and sibilants), so
// those bands use filtered-noise carriers instead of sine carriers. The threshold is set at
// 6kHz so the 4 to 6kHz sibilant-onset region keeps harmonic (sine) carriers: noise there
// dulls consonants or adds hiss while adding no anonymity, since F0 is already destroyed and
// the formants are already warped.
const NOISE_CARRIER_THRESHOLD_HZ = 6000;
const ENVELOPE_LPF_HZ = 30;
const WARP_CONTROL_POINTS = 5;
const WARP_MAX_LOG_SHIFT = 0.16;
// Section quality factors of a 4th-order Butterworth low-pass, realized as two cascaded
// biquads at the same cutoff: maximally flat passband, no resonant peak, 24dB per octave.
const BUTTERWORTH_4TH_ORDER_Q = [0.54119610, 1.30656296];
// Pre-emphasis applied to the analysis (modulator) path only, never the carriers. Speech has a
// roughly -6dB/octave spectral tilt, so the high formants F2-F4 that carry most consonant and
// vowel-identity cues sit well below F1 in energy; their band envelopes come out weak and the
// resynthesis sounds muffled. A high-shelf lift above PRE_EMPHASIS_HZ raises those envelopes, so
// the matching carriers come up and consonants sharpen. It shapes the band envelopes only, not
// the carriers, the warp or F0, so it does not weaken the anonymity. Kept modest because too much
// makes sibilants hiss; no matching de-emphasis is applied, so the output is intentionally a
// little brighter, which reads as clearer.
const PRE_EMPHASIS_HZ = 1500;
const PRE_EMPHASIS_GAIN_DB = 6;

// Builds the log-spaced analysis bands, which approximate the perceptual (Bark/ERB)
// frequency resolution of hearing. The log span is divided by numBands (not numBands - 1)
// so the bands tile [startFreq, endFreq] exactly and the highest band centre stays below
// endFreq and Nyquist; dividing by numBands - 1 lets the last band overshoot and
// BiquadFilterNode would then clamp its frequency to Nyquist. Each band centre is the
// geometric mean of the edges, the natural centre on a log axis, which gives a constant
// fractional bandwidth and therefore a constant Q.
function generateVocoderBands(startFreq: number, endFreq: number, numBands: number): { freq: number; Q: number }[] {
  const vocoderBands: { freq: number; Q: number }[] = [];
  const logStep: number = Math.log(endFreq / startFreq) / numBands;

  for (let i = 0; i < numBands; i++) {
    const lo: number = startFreq * Math.exp(i * logStep);
    const hi: number = startFreq * Math.exp((i + 1) * logStep);
    const fc: number = Math.sqrt(hi * lo);
    const bw: number = hi - lo;
    const Q: number = fc / bw;

    vocoderBands.push({freq: fc, Q: Q});
  }

  return vocoderBands;
}

// Full-wave rectifier curve used by the WaveShaperNode of each band to turn the
// band-limited signal into something the envelope low-pass can smooth into an amplitude.
function generateRectifierCurve(): Float32Array {
  const rectifierCurve = new Float32Array(65536);
  for (let i = -32768; i < 32768; i++)
    rectifierCurve[i + 32768] = ((i > 0) ? i : -i) / 32768;
  return rectifierCurve;
}

// Builds the per-recording carrier-frequency warp described above WARP_CONTROL_POINTS, returning
// a function that maps an analysis-band centre to a warped carrier centre. The warp lives on the
// log-frequency axis (the perceptual axis, where a constant ratio is a constant interval):
// WARP_CONTROL_POINTS control points are spread evenly across the band span, the two endpoints
// pinned to zero shift and each interior point given an independent random log shift in
// +/-WARP_MAX_LOG_SHIFT. Between control points the shift is interpolated with smoothstep
// (3t^2 - 2t^3), which is flat at the knots, so the curve is smooth (C1); with shifts this small
// relative to the control-point spacing the resulting map u -> u + shift(u) stays strictly
// increasing, so adjacent carriers never cross. Pinning the endpoints keeps the lowest and
// highest carriers in place (none pushed below the low edge or past Nyquist) and warps only the
// interior formant region. The map is defined purely in Hz, independent of the sample rate.
function createCarrierWarp(minHz: number, maxHz: number): (freq: number) => number {
  const uMin = Math.log(minHz);
  const uMax = Math.log(maxHz);
  const shifts: number[] = [];
  for (let k = 0; k < WARP_CONTROL_POINTS; k++) {
    const pinned = k === 0 || k === WARP_CONTROL_POINTS - 1;
    shifts.push(pinned ? 0 : (Math.random() * 2 - 1) * WARP_MAX_LOG_SHIFT);
  }
  return (freq: number): number => {
    const u = Math.log(freq);
    let x = (u - uMin) / (uMax - uMin);
    x = x < 0 ? 0 : (x > 1 ? 1 : x);
    const seg = x * (WARP_CONTROL_POINTS - 1);
    let k = Math.floor(seg);
    if (k > WARP_CONTROL_POINTS - 2) {
      k = WARP_CONTROL_POINTS - 2;
    }
    const t = seg - k;
    const s = t * t * (3 - 2 * t);
    const shift = shifts[k] + (shifts[k + 1] - shifts[k]) * s;
    return Math.exp(u + shift);
  };
}

// Single white-noise buffer shared by every noise-carrier band, to avoid allocating one
// buffer per band.
function generateNoiseBuffer(audioContext: AudioContext): AudioBuffer {
  const bufferSize = 2 * audioContext.sampleRate;
  const noiseBuffer = audioContext.createBuffer(1, bufferSize, audioContext.sampleRate);
  const data = noiseBuffer.getChannelData(0);
  for (let s = 0; s < bufferSize; s++) {
    data[s] = Math.random() * 2 - 1;
  }
  return noiseBuffer;
}

// Each noise carrier reads the shared buffer from a different start offset so the carriers
// are mutually decorrelated. Without the offset the overlapping high bands would extract
// the same in-phase noise and sum coherently, colouring the spectrum around the crossovers.
function generateNoiseSource(audioContext: AudioContext, noiseBuffer: AudioBuffer, offset: number): AudioBufferSourceNode {
  const noise = audioContext.createBufferSource();
  noise.buffer = noiseBuffer;
  noise.loop = true;
  noise.start(0, offset);
  return noise;
}

// Sine carrier with a random starting phase. A plain OscillatorNode sine always starts at
// phase 0, so every band's carrier rises through zero together and their crests realign
// periodically; on a broadband transient (a plosive) the bands then sum near-coherently and
// the peak approaches the sum of the band amplitudes (about N) rather than their root-sum-
// square (about sqrt(N)), which is what drives the limiter. Giving each carrier a random
// phase decorrelates the crests and lowers the peak factor, so the limiter engages less and
// the synthesis stays cleaner. Phase is inaudible in steady state (Ohm's phase law), so this
// does not change the timbre or the anonymity, only the crest factor. Web Audio exposes no
// phase on OscillatorNode, so the phase is encoded in a single-harmonic PeriodicWave:
// A*sin(wt + p) = sin(p)*cos(wt) + cos(p)*sin(wt), where the real array multiplies the cosine
// and the imag array the sine. The coefficient magnitude sqrt(sin^2 + cos^2) is 1, so the
// carrier keeps unit amplitude and the sineCarrierRMS used for noise level-matching holds;
// disableNormalization keeps that exact.
function createPhaseRandomizedSineCarrier(audioContext: AudioContext, freq: number): OscillatorNode {
  const phase = Math.random() * 2 * Math.PI;
  const real = new Float32Array([0, Math.sin(phase)]);
  const imag = new Float32Array([0, Math.cos(phase)]);
  const wave = audioContext.createPeriodicWave(real, imag, {disableNormalization: true});
  const osc = audioContext.createOscillator();
  osc.setPeriodicWave(wave);
  osc.frequency.value = freq;
  osc.start();
  return osc;
}

// One 2nd-order (biquad) low-pass section. Two of these in cascade, at the Butterworth
// section Qs, form the 4th-order envelope follower.
function createLowpass(audioContext: AudioContext, freq: number, Q: number): BiquadFilterNode {
  const filter = audioContext.createBiquadFilter();
  filter.type = 'lowpass';
  filter.frequency.value = freq;
  filter.Q.value = Q;
  return filter;
}

// Channel vocoder used for real-time, client-side speaker anonymization.
//
// The method is a classic analysis and synthesis channel vocoder (Dudley, 1939): the input
// is split into frequency bands, the slow amplitude envelope of each band is measured, and
// that envelope is used to drive an independent carrier in the same band. Re-synthesizing
// speech from band envelopes alone discards the fine spectral and temporal structure of the
// original excitation, which is what makes the operation largely one-way.
//
// Per band:
//   Analysis:  input -> bandpass -> full-wave rectifier -> 4th-order Butterworth low-pass,
//              giving the band amplitude envelope
//   Synthesis: a fixed-frequency carrier (a sine below 6kHz, band-limited noise above 6kHz)
//              placed at a frequency-warped band centre
//   Output:    carrier scaled by the envelope, summed across all bands, then limited
//
// Design choices and their rationale:
//   - Pitch (F0) removal. The carriers run at fixed frequencies and the envelope follower
//     cuts off below the human F0 floor (see ENVELOPE_LPF_HZ), so the speaker pitch and the
//     glottal excitation are not reconstructed. This is the main difference from LPC- or
//     McAdams-style methods (Patino et al., 2021), which keep and re-use the original
//     residual and so leak pitch and prosody.
//   - Formant disguise. The analysis filters stay at the original band centres for a correct
//     spectral decomposition; only the carrier centres are warped, which relocates the
//     spectral energy and so moves the formants. The warp is a smooth, monotonic, non-affine
//     curve drawn fresh per recording (see createCarrierWarp and WARP_CONTROL_POINTS), so the
//     formants shift by a frequency-dependent amount that a single-factor VTLN cannot fully
//     undo. It is still a secondary measure: the anonymity comes from the vocoder destroying
//     F0 and excitation, not from relocating the formants.
//   - Carrier choice. Sine carriers below 6kHz preserve a harmonic backbone for
//     intelligibility; decorrelated band-limited noise above 6kHz matches the already
//     noise-like fricatives and sibilants and is level-matched to the sine carriers so the
//     crossover is not audible.
//   - Sample rate and band count are kept modest (see initAudioContext and
//     VOCODER_BAND_COUNT) so the whole graph stays affordable on mobile devices.
//
// Known limitations. This is best-effort signal-processing anonymization and should be
// presented to users as raising the bar, not as a guarantee that the speaker cannot be
// identified. It is effective against human recognition and against naive automatic speaker
// verification, but it is only moderately protective against a strong, informed attacker,
// much like the VoicePrivacy McAdams baseline (system B2 in Tomashenko et al., 2024). The
// non-affine formant warp resists single-factor vocal-tract-length normalization, but an
// attacker fitting a flexible frequency-dependent warp could still partially undo it, and
// speaking rate, rhythm and other prosodic habits still carry identity. Stronger anonymization
// (neural x-vector or ASR-to-TTS pipelines) is not currently feasible in real time in the browser.
//
// References:
//   Dudley (1939), "Remaking Speech", J. Acoust. Soc. Am. 11(2).
//   Shannon, Zeng, Kamath, Wygonski & Ekelid (1995), "Speech Recognition with Primarily
//     Temporal Cues", Science 270(5234).
//   Lee & Rose (1998), "A Frequency Warping Approach to Speaker Normalization", IEEE TSAP 6(1).
//   Patino, Tomashenko, Todisco, Nautsch & Evans (2021), "Speaker Anonymisation Using the
//     McAdams Coefficient", Interspeech.
//   Tomashenko et al. (2024), "The VoicePrivacy 2024 Challenge Evaluation Plan",
//     arXiv:2404.02677.
function anonymizeSpeaker(audioContext: AudioContext) {
  const input: GainNode = audioContext.createGain();
  const outputNode: GainNode = audioContext.createGain();
  input.gain.value = outputNode.gain.value = 1;
  // The bands sum into mixBus and a limiter guards the output against clipping: even with the
  // carriers given random starting phases (see createPhaseRandomizedSineCarrier, which lowers
  // the peak factor), a loud broadband transient can still drive several bands up at once and
  // sum past full scale. It only engages above -3dBFS, so normal levels pass through untouched.
  const mixBus: GainNode = audioContext.createGain();
  const limiter: DynamicsCompressorNode = audioContext.createDynamicsCompressor();
  limiter.threshold.value = -3;
  limiter.knee.value = 0;
  limiter.ratio.value = 20;
  limiter.attack.value = 0.003;
  limiter.release.value = 0.25;
  mixBus.connect(limiter);
  limiter.connect(outputNode);
  const top = Math.min(VOCODER_BAND_MAX_HZ, audioContext.sampleRate * 0.49);
  const vocoderBands = generateVocoderBands(VOCODER_BAND_MIN_HZ, top, VOCODER_BAND_COUNT);
  const noiseBuffer = generateNoiseBuffer(audioContext);
  const noiseBufferRMS = 1 / Math.sqrt(3);
  const sineCarrierRMS = Math.SQRT1_2;
  const rectifierCurve = generateRectifierCurve();
  // One non-affine warp shape, drawn once and shared by every band of this recording.
  const warpCarrier = createCarrierWarp(VOCODER_BAND_MIN_HZ, top);
  // High-shelf pre-emphasis on the analysis path (see PRE_EMPHASIS_HZ): the band filters tap this
  // node, not input directly, so the lift shapes the envelopes that drive the carriers without
  // touching the carriers themselves.
  const preEmphasis: BiquadFilterNode = audioContext.createBiquadFilter();
  preEmphasis.type = 'highshelf';
  preEmphasis.frequency.value = PRE_EMPHASIS_HZ;
  preEmphasis.gain.value = PRE_EMPHASIS_GAIN_DB;
  input.connect(preEmphasis);

  for (let i = 0; i < vocoderBands.length; i++) {
    const Q = vocoderBands[i].Q;
    const warpedFreq = warpCarrier(vocoderBands[i].freq);

    let carrier: AudioNode;
    let carrierLevel: number;
    if (vocoderBands[i].freq > NOISE_CARRIER_THRESHOLD_HZ) {
      const noiseOffset = (i / vocoderBands.length) * noiseBuffer.duration;
      const noiseSource = generateNoiseSource(audioContext, noiseBuffer, noiseOffset);
      const carrierBandFilter: BiquadFilterNode = audioContext.createBiquadFilter();
      carrierBandFilter.type = 'bandpass';
      carrierBandFilter.frequency.value = warpedFreq;
      carrierBandFilter.Q.value = Q;
      noiseSource.connect(carrierBandFilter);
      carrier = carrierBandFilter;
      // Bandpass-filtered noise has RMS = bufferRMS * sqrt(pi*fc/(Q*fs)), the noise-
      // equivalent bandwidth of a biquad; scale it up to the sine level so the sine to
      // noise crossover is seamless. This is an estimate, so fine-tune by ear if the
      // fricatives sound too hot or too dull.
      const noiseRMS = noiseBufferRMS * Math.sqrt(Math.PI * warpedFreq / (Q * audioContext.sampleRate));
      carrierLevel = sineCarrierRMS / noiseRMS;
    } else {
      carrier = createPhaseRandomizedSineCarrier(audioContext, warpedFreq);
      carrierLevel = 1;
    }

    // Modulator: extract the amplitude envelope of the input in this band
    const modulatorBandFilter: BiquadFilterNode = audioContext.createBiquadFilter();
    modulatorBandFilter.type = 'bandpass';
    modulatorBandFilter.frequency.value = vocoderBands[i].freq;
    modulatorBandFilter.Q.value = Q;
    const rectifier: WaveShaperNode = audioContext.createWaveShaper();
    rectifier.curve = rectifierCurve as Float32Array<ArrayBuffer>;
    // Envelope follower: a 4th-order Butterworth low-pass (two cascaded biquads, 24dB per
    // octave) smooths the rectified signal into a clean amplitude envelope. See
    // ENVELOPE_LPF_HZ and BUTTERWORTH_4TH_ORDER_Q for the cutoff and anonymity rationale.
    const envelopeLowpass1 = createLowpass(audioContext, ENVELOPE_LPF_HZ, BUTTERWORTH_4TH_ORDER_Q[0]);
    const envelopeLowpass2 = createLowpass(audioContext, ENVELOPE_LPF_HZ, BUTTERWORTH_4TH_ORDER_Q[1]);
    // bandGain starts at 0; the envelope modulates it through the gain AudioParam
    const bandGain: GainNode = audioContext.createGain();
    bandGain.gain.value = 0;
    // Signal chain: input -> pre-emphasis -> bandpass -> rectifier -> LPF -> LPF -> envelope -> gain control
    preEmphasis.connect(modulatorBandFilter);
    modulatorBandFilter.connect(rectifier);
    rectifier.connect(envelopeLowpass1);
    envelopeLowpass1.connect(envelopeLowpass2);
    // Carrier level normalization: sine carriers are already at unity (carrierLevel === 1),
    // so the envelope drives bandGain.gain directly; only noise carriers need a scaling node
    // to match the sine level, which saves one GainNode per sine band.
    if (carrierLevel !== 1) {
      const postRectifierGain: GainNode = audioContext.createGain();
      postRectifierGain.gain.value = carrierLevel;
      envelopeLowpass2.connect(postRectifierGain);
      postRectifierGain.connect(bandGain.gain);
    } else {
      envelopeLowpass2.connect(bandGain.gain);
    }
    carrier.connect(bandGain);
    bandGain.connect(mixBus);
  }
  return {input: input, output: outputNode};
}

/**
 * VoiceRecorderComponent provides client-side speaker anonymization for the
 * whistleblower voice message feature.
 *
 * Capture, anonymization and encoding all happen in the browser: the microphone
 * signal is passed through a Web Audio channel vocoder and only the processed
 * stream is handed to the MediaRecorder, so the original voice never leaves the
 * device. The vocoder graph is built in anonymizeSpeaker, where the method, the
 * design choices and the known limitations are documented in full.
 */
@Component({
    selector: "src-voice-recorder",
    templateUrl: "./voice-recorder.component.html",
    viewProviders: [{ provide: ControlContainer, useExisting: NgForm }],
    standalone: true,
    imports: [FormsModule]
})
export class VoiceRecorderComponent implements OnInit, OnDestroy {
  private renderScheduler = inject(RenderSchedulerService);
  private cd = inject(ChangeDetectorRef);
  private utilsService = inject(UtilsService);
  private sanitizer = inject(DomSanitizer);
  protected authenticationService = inject(AuthenticationService);
  private submissionService = inject(SubmissionService);

  readonly uploads = input<any>();
  readonly field = input.required<Field>();
  readonly fileUploadUrl = input<string>();
  readonly entryIndex = input<number>();
  readonly fieldEntry = input<string>();
  readonly entry = input<any>();
  private appData = inject(AppDataService);
  _fakeModel = "";
  fileInput: string;
  uploadUrl: string;
  seconds = 0;
  activeButton: string | null = null;
  isRecording = false;
  processing = false;
  error = '';
  audioPlayer = false;
  private recorder: MediaRecorder | null = null;
  private micStream: MediaStream | null = null;
  private flow: Flow | null = null;
  private clock: ReturnType<typeof setInterval> | null = null;
  private limit: ReturnType<typeof setTimeout> | null = null;
  private started = 0;
  private attempt: AbortController | null = null;
  private preview: AbortController | null = null;
  private audioContext: AudioContext | null = null;

  readonly notifyFileUpload = output<any>();
  iframeUrl: SafeResourceUrl;
  readonly viewerFrame = viewChild<ElementRef>("viewer");

  ngOnDestroy(): void {
    // A completed attachment belongs to the form across wizard step changes.
    this.cancelCapture();
    this.preview?.abort();
  }

  ngOnInit(): void {
    this.iframeUrl = this.sanitizer.bypassSecurityTrustResourceUrl("viewer/index.html");
    const field = this.field();
    this.fileInput = field ? field.id : "status_page";
    // Honour the URL provided by the host form (the initial submission posts to
    // submission/attachment, an existing tip's additional questionnaire to wbtip/wbfiles).
    // Hardcoding the submission endpoint sent additional-questionnaire recordings to the wrong
    // handler, where they were buffered for a never-finalized submission instead of attached.
    this.uploadUrl = this.fileUploadUrl() || "api/whistleblower/submission/attachment";

  }

  get maxSeconds(): number {
    const n = Number(this.field().attrs.max_len.value);
    return n > 0 ? Math.min(n, 600) : 600;
  }

  async triggerRecording(fileId: string): Promise<void> {
    if (this.isRecording || this.uploads()[this.fileInput]?.files.length) return;
    this.isRecording = true;
    this._fakeModel = '';
    this.error = '';
    this.seconds = 0;
    const controller = new AbortController();
    this.attempt = controller;
    const signal = controller.signal;
    try {
      // Resume within the user gesture, before awaiting microphone permission.
      const ctx = new AudioContext();
      this.audioContext = ctx;
      if (ctx.state === 'suspended') await ctx.resume();
      if (signal.aborted) return;
      const mic = await navigator.mediaDevices.getUserMedia({
        audio: {autoGainControl: false, echoCancellation: false, noiseSuppression: true}
      });
      if (signal.aborted) {
        mic.getTracks().forEach(track => track.stop());
        return;
      }
      this.micStream = mic;
      for (const track of mic.getAudioTracks()) {
        track.addEventListener('ended', () => this.failed(signal), {signal});
      }
      const destination = ctx.createMediaStreamDestination();
      const vocoder = anonymizeSpeaker(ctx);
      ctx.createMediaStreamSource(mic).connect(vocoder.input);
      vocoder.output.connect(destination);
      const mimeType = 'audio/webm;codecs=opus';
      const recorder = new MediaRecorder(destination.stream,
        MediaRecorder.isTypeSupported(mimeType) ? {mimeType} : undefined);
      this.recorder = recorder;
      const chunks: Blob[] = [];
      recorder.ondataavailable = ({data}) => {
        if (!signal.aborted && data.size) chunks.push(data);
      };
      recorder.onerror = () => this.failed(signal);
      recorder.onstop = () => {
        if (signal.aborted) return;
        if (!this.processing || !chunks.length) {
          this.failed(signal);
          return;
        }
        const blob = new Blob(chunks, {type: recorder.mimeType || chunks[0].type});
        chunks.length = 0;
        this.releaseDevices();
        void this.finish(fileId, blob, signal);
      };
      recorder.start();
      this.started = performance.now();
      this.activeButton = 'record';
      this.clock = setInterval(() => {
        this.seconds = Math.floor((performance.now() - this.started) / 1000);
        this.cd.markForCheck();
      }, 1000);
      // Leave space for codec padding at the DSP's hard ten-minute limit.
      this.limit = setTimeout(() => this.onStop(), Math.min(599700, this.maxSeconds * 1000));
      this.cd.markForCheck();
      this.renderScheduler.schedule();
    } catch {
      this.failed(signal, 'Registrazione non disponibile. Controlla il microfono e le autorizzazioni.');
    }
  }

  onStop(): void {
    const signal = this.attempt?.signal;
    if (!signal || !this.recorder || this.processing) return;
    const elapsed = (performance.now() - this.started) / 1000;
    this.seconds = Math.floor(elapsed);
    if (elapsed < Number(this.field().attrs.min_len.value)) {
      this.failed(signal, 'Messaggio troppo breve. Registra una frase più lunga.');
      return;
    }
    this.processing = true;
    this.activeButton = null;
    this.cd.markForCheck();
    try {
      this.recorder.stop();
      this.stopMic();
      this.limit = setTimeout(() => this.failed(signal), 150000);
    } catch {
      this.failed(signal);
    }
  }

  private async finish(fileId: string, blob: Blob, signal: AbortSignal): Promise<void> {
    try {
      const maxBytes = this.appData.public.node.maximum_filesize * 1024 * 1024;
      const file = await finalizeVoice(blob, signal, maxBytes);
      if (signal.aborted) return;
      const flow = this.utilsService.getFlowInstance({
        target: this.uploadUrl,
        singleFile: !this.field().multi_entry,
        query: {type: file.name, reference_id: fileId}
      });
      this.flow = flow;
      flow.addFile(file);
      if (flow.files.length !== 1) throw new Error('Rejected attachment');
      (flow as any).field = this.field();
      const uploads = this.uploads();
      uploads[this.fileInput] = flow;
      this.preview = new AbortController();
      window.addEventListener('message', (message: MessageEvent) => {
        const iframe = this.viewerFrame()?.nativeElement;
        if (!iframe || message.source !== iframe.contentWindow) return;
        iframe.contentWindow.postMessage({tag: 'audio', blob: file}, '*');
        this.preview?.abort();
      }, {signal: this.preview.signal});
      this.submissionService.setSharedData(flow);
      this._fakeModel = 'audio';
      this.audioPlayer = true;
      this.isRecording = this.processing = false;
      this.notifyFileUpload.emit(uploads);
      this.cancelCapture();
      this.cd.markForCheck();
    } catch (e) {
      this.failed(signal, e instanceof RangeError ? 'Messaggio troppo lungo. Registra un messaggio più breve.' : undefined);
    }
  }

  private failed(signal: AbortSignal, message = 'Elaborazione audio non riuscita. Riprova o usa il canale scritto.'): void {
    if (signal.aborted) return;
    this.deleteRecording();
    this.error = message;
    this.cd.markForCheck();
  }

  private stopMic(): void {
    if (this.clock !== null) clearInterval(this.clock);
    if (this.limit !== null) clearTimeout(this.limit);
    this.clock = this.limit = null;
    this.micStream?.getTracks().forEach(track => track.stop());
    this.micStream = null;
  }

  private releaseDevices(): void {
    const recorder = this.recorder;
    this.recorder = null;
    if (recorder) {
      recorder.ondataavailable = recorder.onstop = recorder.onerror = null;
      if (recorder.state !== 'inactive') recorder.stop();
      recorder.stream.getTracks().forEach(track => track.stop());
    }
    const ctx = this.audioContext;
    this.audioContext = null;
    if (ctx && ctx.state !== 'closed') void ctx.close();
  }

  private cancelCapture(): void {
    this.attempt?.abort();
    this.attempt = null;
    this.stopMic();
    this.releaseDevices();
    this.activeButton = null;
    this.isRecording = this.processing = false;
  }

  deleteRecording(): void {
    this.cancelCapture();
    this.preview?.abort();
    this.preview = null;
    const uploads = this.uploads();
    const flow = this.flow || uploads[this.fileInput];
    if (flow) {
      flow.cancel();
      const shared = this.submissionService.getSharedData();
      const index = shared.indexOf(flow);
      if (index >= 0) shared.splice(index, 1);
      delete uploads[this.fileInput];
      this.notifyFileUpload.emit(uploads);
    }
    this.flow = null;
    this.audioPlayer = false;
    this._fakeModel = '';
    this.seconds = 0;
    this.error = '';
    this.cd.markForCheck();
  }

  protected readonly parseInt = parseInt;
}
