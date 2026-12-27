// Spectral center suppression for karaoke vocal removal.
// Per STFT bin: mid = (L+R)/2 (center content, usually lead vocal),
// side = (L-R)/2 (stereo content). Bins dominated by mid in the vocal
// band are attenuated by a mask; side is passed through untouched.
// This also suppresses stereo-doubled vocals that plain L-R cancellation
// misses, because dominance is measured per frequency bin.
const FFT_SIZE = 2048;
const HOP = 512;

function fft(re, im, invert) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      [re[i], re[j]] = [re[j], re[i]];
      [im[i], im[j]] = [im[j], im[i]];
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = (2 * Math.PI / len) * (invert ? 1 : -1);
    const wr = Math.cos(ang), wi = Math.sin(ang);
    for (let i = 0; i < n; i += len) {
      let cwr = 1, cwi = 0;
      for (let k = 0; k < len / 2; k++) {
        const ur = re[i + k], ui = im[i + k];
        const vr = re[i + k + len / 2] * cwr - im[i + k + len / 2] * cwi;
        const vi = re[i + k + len / 2] * cwi + im[i + k + len / 2] * cwr;
        re[i + k] = ur + vr; im[i + k] = ui + vi;
        re[i + k + len / 2] = ur - vr; im[i + k + len / 2] = ui - vi;
        const nwr = cwr * wr - cwi * wi;
        cwi = cwr * wi + cwi * wr; cwr = nwr;
      }
    }
  }
  if (invert) {
    for (let i = 0; i < n; i++) { re[i] /= n; im[i] /= n; }
  }
}

class VocalRemoverProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.strength = 0; // 0..1, set via port
    this.port.onmessage = (e) => {
      if (typeof e.data?.strength === "number") {
        this.strength = Math.min(1, Math.max(0, e.data.strength));
      }
    };
    this.window = new Float32Array(FFT_SIZE);
    for (let i = 0; i < FFT_SIZE; i++) {
      this.window[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / FFT_SIZE);
    }
    // Ring buffers: input history + overlap-add output, per channel pair
    // stored as mid/side so masking happens once.
    this.inMid = new Float32Array(FFT_SIZE);
    this.inSide = new Float32Array(FFT_SIZE);
    this.outMid = new Float32Array(FFT_SIZE);
    this.outSide = new Float32Array(FFT_SIZE);
    this.hopMid = new Float32Array(HOP);
    this.hopSide = new Float32Array(HOP);
    this.hopFill = 0;
    this.queueMid = new Float32Array(FFT_SIZE * 2);
    this.queueSide = new Float32Array(FFT_SIZE * 2);
    this.queueRead = 0;
    this.queueWrite = FFT_SIZE; // initial latency: one FFT window of silence
    this.reM = new Float64Array(FFT_SIZE); this.imM = new Float64Array(FFT_SIZE);
    this.reS = new Float64Array(FFT_SIZE); this.imS = new Float64Array(FFT_SIZE);
  }

  processHop() {
    const { window: w, reM, imM, reS, imS } = this;
    for (let i = 0; i < FFT_SIZE; i++) {
      reM[i] = this.inMid[i] * w[i]; imM[i] = 0;
      reS[i] = this.inSide[i] * w[i]; imS[i] = 0;
    }
    fft(reM, imM, false);
    fft(reS, imS, false);
    const a = this.strength;
    if (a > 0) {
      const binHz = sampleRate / FFT_SIZE;
      for (let k = 0; k < FFT_SIZE; k++) {
        const freq = Math.min(k, FFT_SIZE - k) * binHz;
        if (freq < 120 || freq > 8000) continue; // keep bass and air
        const midMag = Math.hypot(reM[k], imM[k]);
        const sideMag = Math.hypot(reS[k], imS[k]);
        // Center dominance 0..1; square it so mixed bins keep more music.
        const dom = midMag / (midMag + sideMag + 1e-9);
        const mask = 1 - a * dom * dom;
        reM[k] *= mask; imM[k] *= mask;
      }
    }
    fft(reM, imM, true);
    fft(reS, imS, true);
    // Overlap-add with Hann window (COLA at 75% overlap: scale 2/3... the
    // sum of squared Hann at hop N/4 is 1.5, and we windowed twice).
    for (let i = 0; i < FFT_SIZE; i++) {
      this.outMid[i] += reM[i] * w[i] * (2 / 3);
      this.outSide[i] += reS[i] * w[i] * (2 / 3);
    }
  }

  process(inputs, outputs) {
    const input = inputs[0];
    const output = outputs[0];
    if (!input || input.length === 0) return true;
    const inL = input[0];
    const inR = input.length > 1 ? input[1] : input[0];
    const outL = output[0];
    const outR = output.length > 1 ? output[1] : output[0];
    for (let i = 0; i < inL.length; i++) {
      const l = inL[i], r = inR[i];
      this.hopMid[this.hopFill] = (l + r) / 2;
      this.hopSide[this.hopFill] = (l - r) / 2;
      if (++this.hopFill >= HOP) {
        this.hopFill = 0;
        this.inMid.copyWithin(0, HOP); this.inMid.set(this.hopMid, FFT_SIZE - HOP);
        this.inSide.copyWithin(0, HOP); this.inSide.set(this.hopSide, FFT_SIZE - HOP);
        this.processHop();
        // Emit the oldest hop of the overlap-add buffers into the queue.
        for (let k = 0; k < HOP; k++) {
          const idx = (this.queueWrite + k) % this.queueMid.length;
          this.queueMid[idx] = this.outMid[k];
          this.queueSide[idx] = this.outSide[k];
        }
        this.queueWrite = (this.queueWrite + HOP) % this.queueMid.length;
        this.outMid.copyWithin(0, HOP); this.outMid.fill(0, FFT_SIZE - HOP);
        this.outSide.copyWithin(0, HOP); this.outSide.fill(0, FFT_SIZE - HOP);
      }
      const mid = this.queueMid[this.queueRead];
      const side = this.queueSide[this.queueRead];
      this.queueRead = (this.queueRead + 1) % this.queueMid.length;
      outL[i] = mid + side;
      if (outR !== outL) outR[i] = mid - side;
    }
    return true;
  }
}

registerProcessor("vocal-remover-processor", VocalRemoverProcessor);
