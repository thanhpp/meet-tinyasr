const CHUNK_SIZE = 640;
const DEFAULT_QUANTUM = 128;

class PcmResamplerProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.ratio = sampleRate / 16000;
    // Start at index 1 so filt[0] (centered on the initial zero) stays in prevFilt.
    this.pos = 1;
    this.prevPrevRaw = 0;
    this.prevRaw = 0;
    this.prevFilt = 0;
    this.mono = new Float32Array(DEFAULT_QUANTUM);
    this.filt = new Float32Array(DEFAULT_QUANTUM);
    this.outBuf = new Float32Array(CHUNK_SIZE);
    this.outLen = 0;
  }

  process(inputs) {
    const channels = inputs[0];
    if (!channels || !channels.length || !channels[0].length) return true;

    const n = channels[0].length;
    if (this.mono.length < n) {
      this.mono = new Float32Array(n);
      this.filt = new Float32Array(n);
    }

    const channelCount = channels.length;
    let mono;
    if (channelCount === 1) {
      mono = channels[0];
    } else {
      mono = this.mono;
      mono.fill(0, 0, n);
      let active = 0;
      for (let c = 0; c < channelCount; c++) {
        const ch = channels[c];
        if (!ch || !ch.length) continue;
        active++;
        const len = Math.min(n, ch.length);
        for (let i = 0; i < len; i++) mono[i] += ch[i];
      }
      if (active > 1) {
        const inv = 1 / active;
        for (let i = 0; i < n; i++) mono[i] *= inv;
      }
    }

    // Emit filtered samples delayed by 1 index so the 3-tap boxcar never repeats block edges.
    const r = this.ratio;
    const filt = this.filt;
    if (r >= 2) {
      filt[0] = (this.prevPrevRaw + this.prevRaw + mono[0]) / 3;
      if (n > 1) {
        filt[1] = (this.prevRaw + mono[0] + mono[1]) / 3;
        for (let j = 2; j < n; j++) {
          filt[j] = (mono[j - 2] + mono[j - 1] + mono[j]) / 3;
        }
      }
    } else {
      filt[0] = this.prevRaw;
      for (let j = 1; j < n; j++) {
        filt[j] = mono[j - 1];
      }
    }

    if (n === 1) {
      this.prevPrevRaw = this.prevRaw;
      this.prevRaw = mono[0];
    } else {
      this.prevPrevRaw = mono[n - 2];
      this.prevRaw = mono[n - 1];
    }

    let t = this.pos;
    while (t < n - 1) {
      const k = Math.floor(t);
      const frac = t - k;
      const a = k < 0 ? this.prevFilt : filt[k];
      this.outBuf[this.outLen++] = a + (filt[k + 1] - a) * frac;
      if (this.outLen === CHUNK_SIZE) {
        const chunk = this.outBuf;
        this.outBuf = new Float32Array(CHUNK_SIZE);
        this.outLen = 0;
        this.port.postMessage(chunk, [chunk.buffer]);
      }
      t += r;
    }
    this.pos = t - n;
    this.prevFilt = filt[n - 1];
    return true;
  }
}

registerProcessor("pcm-resampler", PcmResamplerProcessor);
