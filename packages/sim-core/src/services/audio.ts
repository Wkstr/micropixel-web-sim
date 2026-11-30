// SPDX-License-Identifier: Apache-2.0
// Audio Service (Service 18): mixes 4-waveform Synth (via micropixel-core.wasm AudioMixer),
// Ogg Opus clips (pluggable decoder), and Guest PCM streams (integer-divisor linear interpolation + low-water events).

import {
  ABI_CONSTANTS,
  AudioCapability,
  AudioFormat,
  AudioPlaybackFlag,
  AudioPlaybackState,
  AudioWaveform,
  Status,
} from "../abi/generated.js";
import type { CoreWasmBridge } from "../core-bridge.js";

export interface DecodedAudioClip {
  sampleRate: number;
  monoSamples: Int16Array;
}

export type OpusDecodeFn = (oggBytes: Uint8Array) => DecodedAudioClip | null;

interface ClipSlot {
  handle: number;
  assetId: number;
  decoded: DecodedAudioClip;
}

interface PlaybackSlot {
  handle: number;
  clipHandle: number;
  loop: boolean;
  volumePerMille: number;
  state: number;
  pos: number; // fractional sample position in clip's sample rate
}

interface PcmStreamSlot {
  handle: number;
  sampleRate: number;
  channels: number;
  volumePerMille: number;
  capacityFrames: number;
  lowWaterFrames: number;
  ring: Int16Array; // mono int16 ring
  readIdx: number;
  writeIdx: number;
  bufferedFrames: number;
  lowWaterArmed: boolean;
  fracPos: number;
  prevSample: number;
}

export interface AudioServiceCallbacks {
  onPlaybackFinished(playbackHandle: number): void;
  onPcmStreamLowWater(streamHandle: number, freeFrames: number): void;
}

const MAX_CLIPS = 16;
const MAX_PLAYBACKS = 2;
const MAX_PCM_STREAMS = 1;
const MAX_PCM_RING_FRAMES = 32768;

function nextPowerOfTwo(v: number): number {
  let n = 1;
  while (n < v) n <<= 1;
  return n;
}

export class AudioService {
  readonly sampleRate: number;
  private readonly core: CoreWasmBridge;
  private readonly callbacks?: AudioServiceCallbacks;
  private readonly decodeOpus?: OpusDecodeFn;
  private readonly clips = new Map<number, ClipSlot>();
  private readonly playbacks = new Map<number, PlaybackSlot>();
  private readonly pcmStreams = new Map<number, PcmStreamSlot>();
  private nextHandle = 1;
  private masterPercent = 80;
  private muted = false;

  constructor(
    core: CoreWasmBridge,
    sampleRate: number,
    callbacks?: AudioServiceCallbacks,
    decodeOpus?: OpusDecodeFn,
  ) {
    this.core = core;
    this.sampleRate = sampleRate > 0 ? sampleRate : 16000;
    this.callbacks = callbacks;
    this.decodeOpus = decodeOpus;
    this.core.audioInit(this.sampleRate);
    this.core.audioSetMasterVolume(this.masterPercent, this.muted);
  }

  setMasterVolume(percent: number, muted: boolean): void {
    this.masterPercent = Math.max(0, Math.min(100, Math.round(percent)));
    this.muted = muted;
    this.core.audioSetMasterVolume(this.masterPercent, this.muted);
  }

  getInfoStruct(): Uint8Array {
    const buf = new Uint8Array(28);
    const dv = new DataView(buf.buffer);
    dv.setUint16(0, 28, true); // size
    dv.setUint16(2, 8, true); // max_voices
    dv.setUint32(4, this.sampleRate, true);
    dv.setUint32(
      8,
      AudioCapability.MICROPIXEL_AUDIO_CAPABILITY_OGG_OPUS |
        AudioCapability.MICROPIXEL_AUDIO_CAPABILITY_PCM_STREAM,
      true,
    );
    dv.setUint32(
      12,
      (1 << AudioWaveform.MICROPIXEL_AUDIO_WAVE_SINE) |
        (1 << AudioWaveform.MICROPIXEL_AUDIO_WAVE_SQUARE) |
        (1 << AudioWaveform.MICROPIXEL_AUDIO_WAVE_TRIANGLE) |
        (1 << AudioWaveform.MICROPIXEL_AUDIO_WAVE_NOISE),
      true,
    );
    dv.setUint32(16, 5000, true); // max_tone_duration_ms
    dv.setUint16(20, MAX_CLIPS, true);
    dv.setUint16(22, MAX_PLAYBACKS, true);
    dv.setUint16(24, MAX_PCM_STREAMS, true);
    dv.setUint16(26, 0, true);
    return buf;
  }

  playTone(toneBytes: Uint8Array): number {
    return this.core.audioTonePlay(toneBytes);
  }

  stopAll(): void {
    this.core.audioStopAll();
    this.playbacks.clear();
    this.pcmStreams.clear();
  }

  loadClip(assetId: number, assetBytes: Uint8Array): { status: number; handle?: number; format?: number } {
    if (this.clips.size >= MAX_CLIPS) return { status: Status.MICROPIXEL_STATUS_RESOURCE_EXHAUSTED };
    // Verify OggS capture pattern
    if (
      assetBytes.byteLength < 28 ||
      assetBytes[0] !== 0x4f ||
      assetBytes[1] !== 0x67 ||
      assetBytes[2] !== 0x67 ||
      assetBytes[3] !== 0x53
    ) {
      return { status: Status.MICROPIXEL_STATUS_INVALID_ARGUMENT };
    }
    const decoded = this.decodeOpus?.(assetBytes) ?? {
      sampleRate: this.sampleRate,
      monoSamples: new Int16Array(this.sampleRate), // silent fallback if no opus decoder attached
    };
    const handle = this.nextHandle++;
    this.clips.set(handle, { handle, assetId, decoded });
    return { status: Status.MICROPIXEL_STATUS_OK, handle, format: AudioFormat.MICROPIXEL_AUDIO_FORMAT_OGG_OPUS };
  }

  unloadClip(clipHandle: number): number {
    if (!this.clips.delete(clipHandle)) return Status.MICROPIXEL_STATUS_INVALID_ARGUMENT;
    for (const [ph, p] of this.playbacks) {
      if (p.clipHandle === clipHandle) this.playbacks.delete(ph);
    }
    return Status.MICROPIXEL_STATUS_OK;
  }

  startPlayback(
    clipHandle: number,
    flags: number,
    volumePerMille: number,
  ): { status: number; handle?: number } {
    if (!this.clips.has(clipHandle)) return { status: Status.MICROPIXEL_STATUS_INVALID_ARGUMENT };
    if (volumePerMille > 1000) return { status: Status.MICROPIXEL_STATUS_INVALID_ARGUMENT };
    if ((flags & ~AudioPlaybackFlag.MICROPIXEL_AUDIO_PLAYBACK_LOOP) !== 0) {
      return { status: Status.MICROPIXEL_STATUS_INVALID_ARGUMENT };
    }
    if (this.playbacks.size >= MAX_PLAYBACKS) return { status: Status.MICROPIXEL_STATUS_RESOURCE_EXHAUSTED };
    const handle = this.nextHandle++;
    this.playbacks.set(handle, {
      handle,
      clipHandle,
      loop: (flags & AudioPlaybackFlag.MICROPIXEL_AUDIO_PLAYBACK_LOOP) !== 0,
      volumePerMille,
      state: AudioPlaybackState.MICROPIXEL_AUDIO_PLAYBACK_STATE_PLAYING,
      pos: 0,
    });
    return { status: Status.MICROPIXEL_STATUS_OK, handle };
  }

  pausePlayback(handle: number): number {
    const p = this.playbacks.get(handle);
    if (!p) return Status.MICROPIXEL_STATUS_INVALID_ARGUMENT;
    if (p.state === AudioPlaybackState.MICROPIXEL_AUDIO_PLAYBACK_STATE_PLAYING) {
      p.state = AudioPlaybackState.MICROPIXEL_AUDIO_PLAYBACK_STATE_PAUSED;
    }
    return Status.MICROPIXEL_STATUS_OK;
  }

  resumePlayback(handle: number): number {
    const p = this.playbacks.get(handle);
    if (!p) return Status.MICROPIXEL_STATUS_INVALID_ARGUMENT;
    if (p.state === AudioPlaybackState.MICROPIXEL_AUDIO_PLAYBACK_STATE_PAUSED) {
      p.state = AudioPlaybackState.MICROPIXEL_AUDIO_PLAYBACK_STATE_PLAYING;
    }
    return Status.MICROPIXEL_STATUS_OK;
  }

  setPlaybackVolume(handle: number, volumePerMille: number): number {
    const p = this.playbacks.get(handle);
    if (!p || volumePerMille > 1000) return Status.MICROPIXEL_STATUS_INVALID_ARGUMENT;
    p.volumePerMille = volumePerMille;
    return Status.MICROPIXEL_STATUS_OK;
  }

  stopPlayback(handle: number): number {
    return this.playbacks.delete(handle)
      ? Status.MICROPIXEL_STATUS_OK
      : Status.MICROPIXEL_STATUS_INVALID_ARGUMENT;
  }

  getPlaybackState(handle: number): { status: number; state?: number } {
    const p = this.playbacks.get(handle);
    if (!p) return { status: Status.MICROPIXEL_STATUS_INVALID_ARGUMENT };
    return { status: Status.MICROPIXEL_STATUS_OK, state: p.state };
  }

  openPcmStream(
    sampleRate: number,
    channels: number,
    volumePerMille: number,
    flags: number,
    capacityFrames: number,
    lowWaterFrames: number,
  ): { status: number; handle?: number; capacityFrames?: number } {
    if (
      flags !== 0 ||
      sampleRate === 0 ||
      this.sampleRate % sampleRate !== 0 ||
      channels < 1 ||
      channels > ABI_CONSTANTS.MICROPIXEL_AUDIO_PCM_MAX_CHANNELS ||
      volumePerMille > 1000 ||
      capacityFrames === 0 ||
      lowWaterFrames >= capacityFrames
    ) {
      return { status: Status.MICROPIXEL_STATUS_INVALID_ARGUMENT };
    }
    if (this.pcmStreams.size >= MAX_PCM_STREAMS) {
      return { status: Status.MICROPIXEL_STATUS_RESOURCE_EXHAUSTED };
    }
    const clampedCap = Math.min(MAX_PCM_RING_FRAMES, nextPowerOfTwo(Math.max(256, capacityFrames)));
    const handle = this.nextHandle++;
    this.pcmStreams.set(handle, {
      handle,
      sampleRate,
      channels,
      volumePerMille,
      capacityFrames: clampedCap,
      lowWaterFrames: Math.min(lowWaterFrames, clampedCap - 1),
      ring: new Int16Array(clampedCap),
      readIdx: 0,
      writeIdx: 0,
      bufferedFrames: 0,
      lowWaterArmed: lowWaterFrames > 0,
      fracPos: 0,
      prevSample: 0,
    });
    return { status: Status.MICROPIXEL_STATUS_OK, handle, capacityFrames: clampedCap };
  }

  writePcmStream(
    handle: number,
    frameCount: number,
    pcmBytes: Uint8Array,
  ): { status: number; acceptedFrames?: number; freeFrames?: number } {
    const s = this.pcmStreams.get(handle);
    if (!s) return { status: Status.MICROPIXEL_STATUS_INVALID_ARGUMENT };
    const expectedBytes = frameCount * s.channels * 2;
    if (pcmBytes.byteLength < expectedBytes) return { status: Status.MICROPIXEL_STATUS_INVALID_ARGUMENT };

    const free = s.capacityFrames - s.bufferedFrames;
    const toWrite = Math.min(frameCount, free);
    const dv = new DataView(pcmBytes.buffer, pcmBytes.byteOffset, pcmBytes.byteLength);
    const mask = s.capacityFrames - 1;

    for (let i = 0; i < toWrite; i++) {
      let sample: number;
      if (s.channels === 1) {
        sample = dv.getInt16(i * 2, true);
      } else {
        const l = dv.getInt16(i * 4, true);
        const r = dv.getInt16(i * 4 + 2, true);
        sample = (l + r) >> 1;
      }
      s.ring[s.writeIdx] = sample;
      s.writeIdx = (s.writeIdx + 1) & mask;
    }
    s.bufferedFrames += toWrite;
    if (s.lowWaterFrames > 0 && s.bufferedFrames > s.lowWaterFrames) {
      s.lowWaterArmed = true;
    }
    return {
      status: Status.MICROPIXEL_STATUS_OK,
      acceptedFrames: toWrite,
      freeFrames: s.capacityFrames - s.bufferedFrames,
    };
  }

  closePcmStream(handle: number): number {
    return this.pcmStreams.delete(handle)
      ? Status.MICROPIXEL_STATUS_OK
      : Status.MICROPIXEL_STATUS_INVALID_ARGUMENT;
  }

  hasActiveOutput(): boolean {
    for (const p of this.playbacks.values()) {
      if (p.state === AudioPlaybackState.MICROPIXEL_AUDIO_PLAYBACK_STATE_PLAYING) return true;
    }
    for (const s of this.pcmStreams.values()) {
      if (s.bufferedFrames > 0) return true;
    }
    return false;
  }

  /** Render one mixed block of int16 mono PCM at the host's sampleRate. */
  renderBlock(frameCount: number): { active: boolean; samples: Int16Array } {
    const synth = this.core.audioRenderSynth(frameCount);
    let active = synth.active;
    const out = synth.samples;
    const gainScale = this.muted ? 0 : (this.masterPercent * this.masterPercent) / 10000;

    // Mix active Opus playbacks
    for (const p of this.playbacks.values()) {
      if (p.state !== AudioPlaybackState.MICROPIXEL_AUDIO_PLAYBACK_STATE_PLAYING) continue;
      const clip = this.clips.get(p.clipHandle);
      if (!clip || clip.decoded.monoSamples.length === 0) continue;
      active = true;
      const src = clip.decoded.monoSamples;
      const ratio = clip.decoded.sampleRate / this.sampleRate;
      const vol = (p.volumePerMille / 1000) * gainScale;

      for (let i = 0; i < frameCount; i++) {
        const idx = Math.floor(p.pos);
        if (idx >= src.length) {
          if (p.loop) {
            p.pos = p.pos % src.length;
          } else {
            p.state = AudioPlaybackState.MICROPIXEL_AUDIO_PLAYBACK_STATE_FINISHED;
            this.callbacks?.onPlaybackFinished(p.handle);
            break;
          }
        }
        const i0 = Math.floor(p.pos) % src.length;
        const i1 = i0 + 1 < src.length ? i0 + 1 : p.loop ? 0 : i0;
        const frac = p.pos - Math.floor(p.pos);
        const sample = src[i0] + (src[i1] - src[i0]) * frac;
        const mixed = out[i] + Math.round(sample * vol);
        out[i] = Math.max(-32768, Math.min(32767, mixed));
        p.pos += ratio;
      }
    }

    // Mix active Guest PCM streams (integer-divisor linear interpolation)
    for (const s of this.pcmStreams.values()) {
      if (s.bufferedFrames === 0) continue;
      active = true;
      const step = s.sampleRate / this.sampleRate;
      const mask = s.capacityFrames - 1;
      const vol = (s.volumePerMille / 1000) * gainScale;

      for (let i = 0; i < frameCount; i++) {
        if (s.bufferedFrames === 0) break;
        const curSample = s.ring[s.readIdx];
        const sample = s.prevSample + (curSample - s.prevSample) * s.fracPos;
        const mixed = out[i] + Math.round(sample * vol);
        out[i] = Math.max(-32768, Math.min(32767, mixed));
        s.fracPos += step;
        while (s.fracPos >= 1.0 && s.bufferedFrames > 0) {
          s.prevSample = s.ring[s.readIdx];
          s.readIdx = (s.readIdx + 1) & mask;
          s.bufferedFrames--;
          s.fracPos -= 1.0;
        }
      }

      if (s.lowWaterFrames > 0 && s.lowWaterArmed && s.bufferedFrames <= s.lowWaterFrames) {
        s.lowWaterArmed = false;
        this.callbacks?.onPcmStreamLowWater(s.handle, s.capacityFrames - s.bufferedFrames);
      }
    }

    return { active, samples: out };
  }
}
