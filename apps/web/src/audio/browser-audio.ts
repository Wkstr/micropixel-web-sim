// SPDX-License-Identifier: Apache-2.0
// Browser Web Audio output manager using AudioWorklet (with AudioBufferSourceNode fallback).

export class BrowserAudioOutput {
  private ctx: AudioContext | null = null;
  private workletNode: AudioWorkletNode | null = null;
  private nextFallbackTime = 0;
  private initialized = false;
  private workletReady = false;
  public unlocked = false;

  async unlock(): Promise<void> {
    if (!this.ctx) {
      const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      this.ctx = new AudioCtx();
    }
    if (this.ctx.state === "suspended") {
      await this.ctx.resume();
    }
    this.unlocked = this.ctx.state === "running";
    if (!this.initialized && this.ctx.audioWorklet) {
      this.initialized = true;
      try {
        await this.ctx.audioWorklet.addModule("./speaker-worklet.js");
        this.workletNode = new AudioWorkletNode(this.ctx, "micropixel-speaker", {
          numberOfInputs: 0,
          numberOfOutputs: 1,
          outputChannelCount: [1],
        });
        this.workletNode.connect(this.ctx.destination);
        this.workletReady = true;
      } catch {
        this.workletReady = false;
      }
    }
  }

  pushPcm(samples: Int16Array, sampleRate: number): void {
    if (!this.ctx || this.ctx.state !== "running") return;
    if (this.workletReady && this.workletNode) {
      const copy = new Int16Array(samples);
      this.workletNode.port.postMessage(
        { type: "pcm", sampleRate, samples: copy.buffer },
        [copy.buffer],
      );
      return;
    }
    // Fallback: AudioBufferSourceNode timeline scheduling
    const buf = this.ctx.createBuffer(1, samples.length, sampleRate);
    const ch = buf.getChannelData(0);
    for (let i = 0; i < samples.length; i++) ch[i] = samples[i] / 32768;
    const src = this.ctx.createBufferSource();
    src.buffer = buf;
    src.connect(this.ctx.destination);
    const now = this.ctx.currentTime;
    const start = Math.max(now + 0.02, this.nextFallbackTime);
    src.start(start);
    this.nextFallbackTime = start + buf.duration;
  }

  reset(): void {
    this.workletNode?.port.postMessage({ type: "reset" });
    this.nextFallbackTime = 0;
  }
}
