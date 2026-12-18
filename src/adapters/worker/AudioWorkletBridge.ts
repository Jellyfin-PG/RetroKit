const registeredContexts = new WeakMap<AudioContext, Promise<void>>();
const AUDIO_RING_CAPACITY = 16384;
const AUDIO_SAB_BYTES = 8 + AUDIO_RING_CAPACITY * 2 * 4;

const WORKLET_PROCESSOR_SOURCE = `
class RetroKitAudioProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.capacity = ${AUDIO_RING_CAPACITY};
    this.leftRing = new Float32Array(this.capacity);
    this.rightRing = new Float32Array(this.capacity);
    this.readIdx = 0;
    this.writeIdx = 0;
    this.available = 0;
    this.sabCtrl = null;
    this.sabLeft = null;
    this.sabRight = null;
    this.port.onmessage = (event) => {
      const msg = event.data;
      if (!msg) return;
      if (msg.type === 'initSab' && msg.sab) {
        this.sabCtrl = new Int32Array(msg.sab, 0, 2);
        this.sabLeft = new Float32Array(msg.sab, 8, this.capacity);
        this.sabRight = new Float32Array(msg.sab, 8 + this.capacity * 4, this.capacity);
        return;
      }
      if (!msg.left) return;
      const left = msg.left;
      const right = msg.right || left;
      const count = left.length;
      if (count >= this.capacity) {
        const offset = count - this.capacity;
        this.leftRing.set(left.subarray(offset));
        this.rightRing.set(right.subarray(offset));
        this.readIdx = 0;
        this.writeIdx = 0;
        this.available = this.capacity;
        return;
      }
      if (this.available + count > this.capacity) {
        const drop = this.available + count - this.capacity;
        this.readIdx = (this.readIdx + drop) % this.capacity;
        this.available -= drop;
      }
      for (let i = 0; i < count; i++) {
        this.leftRing[this.writeIdx] = left[i];
        this.rightRing[this.writeIdx] = right[i];
        this.writeIdx = (this.writeIdx + 1) % this.capacity;
      }
      this.available += count;
    };
  }

  process(_inputs, outputs) {
    const output = outputs[0];
    if (!output || output.length === 0) return true;
    const outL = output[0];
    const outR = output[1] || output[0];
    const len = outL.length;

    if (this.sabCtrl && this.sabLeft && this.sabRight) {
      const write = Atomics.load(this.sabCtrl, 0);
      const read = Atomics.load(this.sabCtrl, 1);
      const avail = Math.max(0, (write - read) | 0);
      const toRead = Math.min(len, avail);
      const mask = this.capacity - 1;
      for (let i = 0; i < toRead; i++) {
        const idx = (read + i) & mask;
        outL[i] = this.sabLeft[idx];
        outR[i] = this.sabRight[idx];
      }
      if (toRead > 0) {
        Atomics.store(this.sabCtrl, 1, (read + toRead) | 0);
      }
      if (toRead < len) {
        outL.fill(0, toRead);
        if (outR !== outL) outR.fill(0, toRead);
      }
      return true;
    }

    const toRead = Math.min(len, this.available);
    for (let i = 0; i < toRead; i++) {
      outL[i] = this.leftRing[this.readIdx];
      outR[i] = this.rightRing[this.readIdx];
      this.readIdx = (this.readIdx + 1) % this.capacity;
    }
    this.available -= toRead;
    if (toRead < len) {
      outL.fill(0, toRead);
      if (outR !== outL) outR.fill(0, toRead);
    }
    return true;
  }
}
registerProcessor('retrokit-audio-processor', RetroKitAudioProcessor);
`;

async function ensureWorkletRegistered(ctx: AudioContext): Promise<void> {
  let pending = registeredContexts.get(ctx);
  if (!pending) {
    pending = (async () => {
      const blob = new Blob([WORKLET_PROCESSOR_SOURCE], {
        type: 'application/javascript',
      });
      const url = URL.createObjectURL(blob);
      try {
        await ctx.audioWorklet.addModule(url);
      } finally {
        URL.revokeObjectURL(url);
      }
    })();
    registeredContexts.set(ctx, pending);
  }
  return pending;
}

/**
 * Streams stereo PCM audio from the emulator Web Worker into the main-thread
 * AudioContext via AudioWorklet (with a ScriptProcessorNode fallback).
 */
export class AudioWorkletBridge {
  private _workletNode: AudioWorkletNode | null = null;
  private _scriptNode: ScriptProcessorNode | null = null;
  private _audioSab: SharedArrayBuffer | null = null;
  private _fallbackLeft = new Float32Array(16384);
  private _fallbackRight = new Float32Array(16384);
  private _fallbackRead = 0;
  private _fallbackWrite = 0;
  private _fallbackAvailable = 0;
  private _destroyed = false;
  private _cleanupUnlock: (() => void) | null = null;

  constructor(private readonly _ctx: AudioContext) {}

  private _installAutoResume(): void {
    if (this._ctx.state === 'running' || typeof window === 'undefined') return;
    if (typeof this._ctx.resume === 'function') {
      this._ctx.resume().catch(() => {});
    }
    const events = [
      'pointerdown',
      'mousedown',
      'touchstart',
      'keydown',
    ] as const;
    const onGesture = () => {
      if (this._destroyed || typeof this._ctx.resume !== 'function') return;
      this._ctx
        .resume()
        .then(() => {
          if (this._ctx.state === 'running') {
            this._cleanupUnlock?.();
            this._cleanupUnlock = null;
          }
        })
        .catch(() => {});
    };
    for (const ev of events) {
      window.addEventListener(ev, onGesture, { capture: true, passive: true });
    }
    this._cleanupUnlock = () => {
      for (const ev of events) {
        window.removeEventListener(ev, onGesture, { capture: true });
      }
    };
  }

  public async init(): Promise<void> {
    if (this._destroyed) return;
    this._installAutoResume();
    if (typeof AudioWorkletNode !== 'undefined' && this._ctx.audioWorklet) {
      try {
        await ensureWorkletRegistered(this._ctx);
        if (this._destroyed) return;
        this._workletNode = new AudioWorkletNode(
          this._ctx,
          'retrokit-audio-processor',
          {
            numberOfInputs: 0,
            numberOfOutputs: 1,
            outputChannelCount: [2],
          },
        );
        this._workletNode.connect(this._ctx.destination);
        if (typeof SharedArrayBuffer !== 'undefined') {
          try {
            this._audioSab = new SharedArrayBuffer(AUDIO_SAB_BYTES);
            this._workletNode.port.postMessage({
              type: 'initSab',
              sab: this._audioSab,
            });
          } catch {
            this._audioSab = null;
          }
        }
        return;
      } catch (err) {
        console.warn(
          '[AudioWorkletBridge] AudioWorklet init failed, using ScriptProcessor fallback:',
          err,
        );
      }
    }

    if (typeof this._ctx.createScriptProcessor === 'function') {
      const node = this._ctx.createScriptProcessor(2048, 0, 2);
      node.onaudioprocess = (event) => {
        const outL = event.outputBuffer.getChannelData(0);
        const outR =
          event.outputBuffer.numberOfChannels > 1
            ? event.outputBuffer.getChannelData(1)
            : outL;
        const len = outL.length;
        const toRead = Math.min(len, this._fallbackAvailable);
        const cap = this._fallbackLeft.length;
        for (let i = 0; i < toRead; i++) {
          outL[i] = this._fallbackLeft[this._fallbackRead];
          outR[i] = this._fallbackRight[this._fallbackRead];
          this._fallbackRead = (this._fallbackRead + 1) % cap;
        }
        this._fallbackAvailable -= toRead;
        if (toRead < len) {
          outL.fill(0, toRead);
          if (outR !== outL) outR.fill(0, toRead);
        }
      };
      node.connect(this._ctx.destination);
      this._scriptNode = node;
    }
  }

  public getSharedBuffer(): SharedArrayBuffer | null {
    return this._audioSab;
  }

  public pushFrames(left: Float32Array, right: Float32Array): void {
    if (this._destroyed) return;
    if (this._workletNode) {
      this._workletNode.port.postMessage({ left, right }, [
        left.buffer,
        right.buffer,
      ]);
      return;
    }
    if (this._scriptNode) {
      const cap = this._fallbackLeft.length;
      const count = left.length;
      if (this._fallbackAvailable + count > cap) {
        const drop = Math.min(
          this._fallbackAvailable,
          this._fallbackAvailable + count - cap,
        );
        this._fallbackRead = (this._fallbackRead + drop) % cap;
        this._fallbackAvailable -= drop;
      }
      for (let i = 0; i < count; i++) {
        this._fallbackLeft[this._fallbackWrite] = left[i];
        this._fallbackRight[this._fallbackWrite] = right[i];
        this._fallbackWrite = (this._fallbackWrite + 1) % cap;
      }
      this._fallbackAvailable += count;
    }
  }

  public destroy(): void {
    this._destroyed = true;
    this._audioSab = null;
    this._cleanupUnlock?.();
    this._cleanupUnlock = null;
    if (this._workletNode) {
      try {
        this._workletNode.port.onmessage = null;
        this._workletNode.disconnect();
      } catch (_) {}
      this._workletNode = null;
    }
    if (this._scriptNode) {
      try {
        this._scriptNode.onaudioprocess = null;
        this._scriptNode.disconnect();
      } catch (_) {}
      this._scriptNode = null;
    }
  }
}
