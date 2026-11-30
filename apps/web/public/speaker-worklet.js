// SPDX-License-Identifier: Apache-2.0
// AudioWorkletProcessor with adaptive PcmRing (40ms -> 100ms, max 160ms),
// fractional linear resampling, and 32-sample de-click fade in/out.

const FADE_SAMPLES = 32;

class MicroPixelSpeakerProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.capacity = 262144;
    this.ring = new Float32Array(this.capacity);
    this.readIdx = 0;
    this.writeIdx = 0;
    this.buffered = 0;
    this.inputRate = 16000;
    this.frac = 0;
    this.lastSample = 0;
    this.primed = false;
    this.targetMs = 40;
    this.maxBufferedMs = 160;
    this.underruns = 0;
    this.fadeRemaining = 0;
    this.fadingIn = false;

    this.port.onmessage = (event) => {
      const msg = event.data;
      if (!msg) return;
      if (msg.type === "reset") {
        this.readIdx = 0;
        this.writeIdx = 0;
        this.buffered = 0;
        this.primed = false;
        this.targetMs = 40;
        this.lastSample = 0;
        return;
      }
      if (msg.type === "pcm" && msg.samples) {
        if (msg.sampleRate) this.inputRate = msg.sampleRate;
        const int16 = new Int16Array(msg.samples);
        const mask = this.capacity - 1;
        const maxFrames = Math.floor((this.maxBufferedMs * this.inputRate) / 1000);
        // Drop oldest samples if buffer exceeds maxBufferedMs to prevent latency accumulation
        if (this.buffered + int16.length > maxFrames) {
          const drop = this.buffered + int16.length - maxFrames;
          const actualDrop = Math.min(drop, this.buffered);
          this.readIdx = (this.readIdx + actualDrop) & mask;
          this.buffered -= actualDrop;
        }
        for (let i = 0; i < int16.length; i++) {
          if (this.buffered >= this.capacity - 1) break;
          this.ring[this.writeIdx] = int16[i] / 32768;
          this.writeIdx = (this.writeIdx + 1) & mask;
          this.buffered++;
        }
      }
    };
  }

  process(_inputs, outputs) {
    const out = outputs[0]?.[0];
    if (!out) return true;

    const targetFrames = Math.floor((this.targetMs * this.inputRate) / 1000);
    if (!this.primed) {
      if (this.buffered < targetFrames) {
        out.fill(0);
        return true;
      }
      this.primed = true;
      this.fadingIn = true;
      this.fadeRemaining = FADE_SAMPLES;
    }

    const step = this.inputRate / sampleRate;
    const mask = this.capacity - 1;

    for (let i = 0; i < out.length; i++) {
      if (this.buffered <= 1) {
        this.primed = false;
        this.underruns++;
        this.targetMs = Math.min(100, this.targetMs + 20);
        // Smooth fade-out on underrun to prevent click
        for (let j = i; j < out.length; j++) {
          this.lastSample *= 0.85;
          out[j] = this.lastSample;
        }
        return true;
      }

      const s0 = this.ring[this.readIdx];
      const s1 = this.ring[(this.readIdx + 1) & mask];
      let sample = s0 + (s1 - s0) * this.frac;
      if (this.fadingIn && this.fadeRemaining > 0) {
        const gain = 1 - this.fadeRemaining / FADE_SAMPLES;
        sample *= gain;
        this.fadeRemaining--;
        if (this.fadeRemaining === 0) this.fadingIn = false;
      }
      this.lastSample = sample;
      out[i] = sample;

      this.frac += step;
      while (this.frac >= 1 && this.buffered > 0) {
        this.readIdx = (this.readIdx + 1) & mask;
        this.buffered--;
        this.frac -= 1;
      }
    }
    return true;
  }
}

registerProcessor("micropixel-speaker", MicroPixelSpeakerProcessor);
