import type {
  CoreCapabilities,
  CoreOptionDefinition,
  FrameMetrics,
  GameLoadOptions,
} from '../core/types';
import { BaseCoreBridge } from './BaseCoreBridge';
import type { AdapterContext } from './ICoreAdapter';
import { AudioWorkletBridge } from './worker/AudioWorkletBridge';
import LibretroWorker from './worker/libretro.worker?worker&inline';

/**
 * Runs a LibretroAdapter inside a dedicated Web Worker using OffscreenCanvas
 * and AudioWorklet so the main UI thread remains responsive during heavy frames.
 */
export class WorkerLibretroAdapter extends BaseCoreBridge {
  public readonly id: string;
  public readonly name: string;
  public readonly system: string;
  public readonly capabilities: CoreCapabilities;

  private _worker: Worker | null = null;
  private _audioBridge: AudioWorkletBridge | null = null;
  private _resizeObserver: ResizeObserver | null = null;
  private _nextCallId = 1;
  private _pending = new Map<
    number,
    { resolve: (v: any) => void; reject: (e: Error) => void }
  >();
  private _cachedOptions: CoreOptionDefinition[] = [];
  private _cachedDiscCount = 1;
  private _sramRevisionAvailable = false;
  private _cachedSramPath = '/home/web_user/retroarch/userdata/saves/rom.srm';
  private _cachedFps = 60;
  private _cachedFrameMetrics?: FrameMetrics;
  private _cachedMemorySize = 0;
  private _memoryView: Uint8Array | null = null;
  private _memoryRequest: Promise<boolean> | null = null;
  private _memoryLeaseUntil = 0;
  private _memoryPinned = false;
  private _cleanupListeners: Array<() => void> = [];
  private _offscreenTransferred = false;

  constructor(
    id: string,
    name: string,
    system: string,
    capabilities: CoreCapabilities,
  ) {
    super();
    this.id = id;
    this.name = name;
    this.system = system;
    this.capabilities = capabilities;
  }

  public static isSupported(canvas?: HTMLCanvasElement | null): boolean {
    if (
      typeof navigator !== 'undefined' &&
      (/iPad|iPhone|iPod/.test(navigator.userAgent) ||
        (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1))
    ) {
      return false;
    }
    return (
      typeof Worker !== 'undefined' &&
      typeof OffscreenCanvas !== 'undefined' &&
      Boolean(canvas && typeof canvas.transferControlToOffscreen === 'function')
    );
  }

  public override async init(context: AdapterContext): Promise<void> {
    await super.init(context);

    if (!WorkerLibretroAdapter.isSupported(context.canvas)) {
      throw new Error(
        '[WorkerLibretroAdapter] OffscreenCanvas or Web Worker is not supported.',
      );
    }

    this._audioBridge = new AudioWorkletBridge(context.audioContext);
    await this._audioBridge.init();

    const worker = new LibretroWorker();
    this._worker = worker;
    worker.onmessage = (event: MessageEvent) => this._handleMessage(event);
    worker.onerror = (event) => {
      console.error('[WorkerLibretroAdapter] Worker error:', event);
      const err = new Error(
        `[WorkerLibretroAdapter] Worker error: ${event.message || 'script load failed'}`,
      );
      for (const [, p] of this._pending) {
        p.reject(err);
      }
      this._pending.clear();
    };

    const offscreen = context.canvas.transferControlToOffscreen();
    this._offscreenTransferred = true;

    const baseHref =
      typeof window !== 'undefined'
        ? window.location.href
        : 'http://localhost/';
    const resolvedBaseUrl = context.assetBaseUrl
      ? new URL(context.assetBaseUrl, baseHref).href
      : '';

    const domRect = context.canvas.getBoundingClientRect();
    const rect = {
      left: domRect.left,
      top: domRect.top,
      width: domRect.width || context.canvas.width || 640,
      height: domRect.height || context.canvas.height || 480,
      right: domRect.right,
      bottom: domRect.bottom,
    };

    await this._rpc(
      'init',
      [
        {
          id: this.id,
          name: this.name,
          system: this.system,
          capabilities: this.capabilities,
          canvas: offscreen,
          assetBaseUrl: resolvedBaseUrl,
          sampleRate: context.audioContext.sampleRate || 48000,
          audioSab: this._audioBridge.getSharedBuffer(),
          fetchHeaders: context.fetchHeaders,
          debug: context.debug,
          retroAchievements: context.retroAchievements,
          rect,
          dpr: typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1,
        },
      ],
      [offscreen],
    );

    this._attachDomForwarders(context.canvas);
  }

  private _attachDomForwarders(canvas: HTMLCanvasElement): void {
    const postRect = () => {
      if (!this._worker) return;
      const r = canvas.getBoundingClientRect();
      this._worker.postMessage({
        type: 'resize',
        rect: {
          left: r.left,
          top: r.top,
          width: r.width,
          height: r.height,
          right: r.right,
          bottom: r.bottom,
        },
        dpr: typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1,
      });
    };

    if (typeof ResizeObserver !== 'undefined') {
      this._resizeObserver = new ResizeObserver(postRect);
      this._resizeObserver.observe(canvas);
    }
    if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(postRect);
    }

    if (typeof window !== 'undefined') {
      const forwardKey = (type: 'keydown' | 'keyup') => (e: KeyboardEvent) => {
        if (!this._worker) return;
        this._worker.postMessage({
          type: 'inputEvent',
          target: 'document',
          eventData: {
            type,
            key: e.key,
            code: e.code,
            keyCode: e.keyCode,
            which: e.which,
            repeat: e.repeat,
            shiftKey: e.shiftKey,
            ctrlKey: e.ctrlKey,
            altKey: e.altKey,
            metaKey: e.metaKey,
          },
        });
      };

      const onKeyDown = forwardKey('keydown');
      const onKeyUp = forwardKey('keyup');
      document.addEventListener('keydown', onKeyDown);
      document.addEventListener('keyup', onKeyUp);
      this._cleanupListeners.push(() => {
        document.removeEventListener('keydown', onKeyDown);
        document.removeEventListener('keyup', onKeyUp);
      });

      const onVis = () => {
        this._worker?.postMessage({
          type: 'visibility',
          hidden: document.hidden,
        });
      };
      document.addEventListener('visibilitychange', onVis);
      this._cleanupListeners.push(() =>
        document.removeEventListener('visibilitychange', onVis),
      );
    }

    const forwardMouse =
      (type: 'mousemove' | 'mousedown' | 'mouseup') => (e: MouseEvent) => {
        this._worker?.postMessage({
          type: 'inputEvent',
          target: 'canvas',
          eventData: {
            type,
            clientX: e.clientX,
            clientY: e.clientY,
            movementX: e.movementX,
            movementY: e.movementY,
            button: e.button,
            buttons: e.buttons,
          },
        });
      };

    const onMouseMove = forwardMouse('mousemove');
    const onMouseDown = forwardMouse('mousedown');
    const onMouseUp = forwardMouse('mouseup');
    canvas.addEventListener('mousemove', onMouseMove);
    canvas.addEventListener('mousedown', onMouseDown);
    canvas.addEventListener('mouseup', onMouseUp);
    this._cleanupListeners.push(() => {
      canvas.removeEventListener('mousemove', onMouseMove);
      canvas.removeEventListener('mousedown', onMouseDown);
      canvas.removeEventListener('mouseup', onMouseUp);
    });
  }

  private _handleMessage(event: MessageEvent): void {
    const msg = event.data;
    if (!msg || !msg.type) return;

    switch (msg.type) {
      case 'rpcResult': {
        const pending = this._pending.get(msg.callId);
        if (!pending) break;
        this._pending.delete(msg.callId);
        if (msg.ok) pending.resolve(msg.result);
        else pending.reject(new Error(msg.error || 'Worker RPC failed'));
        break;
      }
      case 'audio': {
        this._audioBridge?.pushFrames(msg.left, msg.right);
        break;
      }
      case 'frameMetrics': {
        this._cachedFrameMetrics = msg.metrics;
        break;
      }
      case 'fps': {
        this._cachedFps = msg.fps;
        this.context?.onFpsUpdate?.(msg.fps);
        break;
      }
      case 'saveCommit': {
        this.context?.onSaveCommit?.();
        break;
      }
      case 'sramDirty': {
        this.context?.onSramDirty?.(msg.data);
        break;
      }
      case 'log': {
        this.context?.onLog?.(msg.message, msg.level);
        break;
      }
      case 'syncMeta': {
        this._sramRevisionAvailable = msg.sramRevisionAvailable === true;
        if (Array.isArray(msg.options)) this._cachedOptions = msg.options;
        if (typeof msg.discCount === 'number') {
          this._cachedDiscCount = msg.discCount;
        }
        if (typeof msg.sramPath === 'string') {
          this._cachedSramPath = msg.sramPath;
        }
        if (typeof msg.memorySize === 'number') {
          this._cachedMemorySize = msg.memorySize;
        }
        if (msg.memorySab !== this._memoryView?.buffer) {
          this._memoryView = msg.memorySab
            ? new Uint8Array(msg.memorySab)
            : null;
        }
        break;
      }
    }
  }

  private _rpc<T = any>(
    method: string,
    args: any[] = [],
    transfer: Transferable[] = [],
  ): Promise<T> {
    if (!this._worker) {
      return Promise.reject(
        new Error('[WorkerLibretroAdapter] Worker not active'),
      );
    }
    const callId = this._nextCallId++;
    return new Promise<T>((resolve, reject) => {
      this._pending.set(callId, { resolve, reject });
      this._worker!.postMessage(
        { type: 'rpc', callId, method, args },
        transfer,
      );
    });
  }

  private _cmd(method: string, args: any[] = []): void {
    this._worker?.postMessage({ type: 'cmd', method, args });
  }

  public override async loadGame(
    rom: ArrayBuffer | Blob | string | Uint8Array,
    options?: GameLoadOptions,
  ): Promise<void> {
    let payloadRom: ArrayBuffer | Uint8Array | string = rom as any;
    const transfer: Transferable[] = [];
    if (rom instanceof Blob) {
      const buf = await rom.arrayBuffer();
      payloadRom = buf;
      transfer.push(buf);
    } else if (rom instanceof ArrayBuffer) {
      transfer.push(rom);
    } else if (rom instanceof Uint8Array) {
      const copy = rom.slice();
      payloadRom = copy;
      transfer.push(copy.buffer);
    } else if (typeof rom === 'string' && typeof window !== 'undefined') {
      payloadRom = new URL(rom, window.location.href).href;
    }

    let safeOptions = options;
    if (options?.additionalFiles) {
      const normalized = await Promise.all(
        options.additionalFiles.map(async (f) => {
          let bytes: Uint8Array;
          if (f.data instanceof Uint8Array) bytes = f.data.slice();
          else if (f.data instanceof ArrayBuffer)
            bytes = new Uint8Array(f.data.slice(0));
          else if (f.data instanceof Blob)
            bytes = new Uint8Array(await f.data.arrayBuffer());
          else bytes = new Uint8Array(f.data);
          transfer.push(bytes.buffer);
          return { name: f.name, data: bytes };
        }),
      );
      safeOptions = { ...options, additionalFiles: normalized };
    }

    this._cachedFrameMetrics = undefined;
    this._memoryView = null;
    this._memoryLeaseUntil = 0;
    this._memoryPinned = false;
    this._cachedMemorySize = 0;
    await this._rpc('loadGame', [payloadRom, safeOptions], transfer);
  }

  public override start(): void {
    this._cmd('start');
  }

  public override pause(): void {
    this._cachedFrameMetrics = undefined;
    this._cmd('pause');
  }

  public override resume(): void {
    this._cmd('resume');
  }

  public override async stop(): Promise<void> {
    await this._rpc('stop');
  }

  public override async restart(): Promise<void> {
    await this._rpc('restart');
  }

  public override async destroy(): Promise<void> {
    for (const fn of this._cleanupListeners) fn();
    this._cleanupListeners = [];
    this._resizeObserver?.disconnect();
    this._resizeObserver = null;
    this._audioBridge?.destroy();
    this._audioBridge = null;

    if (this._worker) {
      try {
        await this._rpc('destroy');
      } catch (_) {}
      this._worker.terminate();
      this._worker = null;
    }
    for (const pending of this._pending.values()) {
      pending.reject(new Error('Worker destroyed'));
    }
    this._pending.clear();
  }

  public get hasTransferredCanvas(): boolean {
    return this._offscreenTransferred;
  }

  public override rawSaveState(slot = 0): Promise<Uint8Array | null> {
    return this._rpc('rawSaveState', [slot]);
  }

  public override rawLoadState(data: Uint8Array, slot = 0): Promise<boolean> {
    const copy = data.slice();
    return this._rpc('rawLoadState', [copy, slot], [copy.buffer]);
  }

  public override rawSetBios(name: string, data: Uint8Array): Promise<void> {
    const copy = data.slice();
    return this._rpc('rawSetBios', [name, copy], [copy.buffer]);
  }

  private _isMemoryRange(address: number, length: number): boolean {
    return (
      Number.isSafeInteger(address) &&
      Number.isSafeInteger(length) &&
      address >= 0 &&
      length >= 0 &&
      this._cachedMemorySize > 0 &&
      length <= this._cachedMemorySize - address
    );
  }

  public override rawReadMemory(
    address: number,
    length: number,
  ): Uint8Array | null {
    if (!this._isMemoryRange(address, length)) return null;
    const now = Date.now();
    if (!this._memoryPinned && now >= this._memoryLeaseUntil) {
      this._memoryView = null;
    }
    if (
      !this._memoryRequest &&
      typeof SharedArrayBuffer !== 'undefined' &&
      (!this._memoryView ||
        (!this._memoryPinned && this._memoryLeaseUntil - now < 1000))
    ) {
      // A synchronous reader starts a short lease. It may return null for
      // the first read while the worker fills the mirror.
      const idleMs = this._memoryPinned ? undefined : 2000;
      this._memoryLeaseUntil = now + (idleMs ?? 0);
      void this._requestMemoryMirror(true, idleMs);
    }
    if (!this._memoryView) return null;
    if (length > this._memoryView.byteLength - address) return null;
    return this._memoryView.slice(address, address + length);
  }

  /** Fetch exactly the requested bytes without allocating a full RAM mirror. */
  public async rawReadMemoryAsync(
    address: number,
    length: number,
  ): Promise<Uint8Array | null> {
    if (!this._isMemoryRange(address, length)) return null;
    try {
      return await this._rpc('rawReadMemory', [address, length]);
    } catch (_) {
      return null;
    }
  }

  /** Opt in while synchronous memory consumers are active. */
  public async setMemoryMirroring(enabled: boolean): Promise<boolean> {
    this._memoryPinned = enabled;
    this._memoryLeaseUntil = 0;
    const ready = await this._requestMemoryMirror(enabled);
    if (!ready) this._memoryPinned = false;
    return ready;
  }

  private async _requestMemoryMirror(
    enabled: boolean,
    idleMs?: number,
  ): Promise<boolean> {
    const request = this._rpc<boolean>('setMemoryMirroring', [
      enabled,
      idleMs,
    ]).catch(() => false);
    this._memoryRequest = request;
    try {
      return await request;
    } finally {
      if (this._memoryRequest === request) this._memoryRequest = null;
    }
  }

  public override rawGetMemorySize(): number {
    return this._cachedMemorySize;
  }

  public rawGetSramRevision(): Promise<number | undefined> | undefined {
    return this._sramRevisionAvailable
      ? this._rpc('rawGetSramRevision')
      : undefined;
  }

  public override rawGetSram(): Promise<
    Uint8Array | Record<string, Uint8Array> | null
  > {
    return this._rpc('rawGetSram');
  }

  public override rawSetSram(
    data: Uint8Array | Record<string, Uint8Array>,
  ): Promise<boolean> {
    if (data instanceof Uint8Array) {
      const copy = data.slice();
      return this._rpc('rawSetSram', [copy], [copy.buffer]);
    }
    const cloned: Record<string, Uint8Array> = {};
    const transfer: Transferable[] = [];
    for (const [k, v] of Object.entries(data)) {
      const copy = v.slice();
      cloned[k] = copy;
      transfer.push(copy.buffer);
    }
    return this._rpc('rawSetSram', [cloned], transfer);
  }

  public override rawFlushSram(): Promise<void> {
    return this._rpc('rawFlushSram');
  }

  public override getSramPath(): string {
    return this._cachedSramPath;
  }

  public override rawGetOptions(): CoreOptionDefinition[] {
    return this._cachedOptions;
  }

  public override rawSetOption(key: string, value: string): void {
    this._cmd('rawSetOption', [key, value]);
  }

  public override rawSetCheat(
    index: number,
    enabled: boolean,
    code: string,
  ): void {
    this._cmd('rawSetCheat', [index, enabled, code]);
  }

  public override rawResetCheats(): void {
    this._cmd('rawResetCheats');
  }

  public override rawGetDiscCount(): number {
    return this._cachedDiscCount;
  }

  public override rawChangeDisc(index: number): Promise<boolean> {
    return this._rpc('rawChangeDisc', [index]);
  }

  public override rawSendButton(
    player: number,
    buttonId: number,
    pressed: boolean,
  ): void {
    this._cmd('rawSendButton', [player, buttonId, pressed]);
  }

  public override rawSendAxis(
    player: number,
    axisId: number,
    value: number,
  ): void {
    this._cmd('rawSendAxis', [player, axisId, value]);
  }

  public override rawSetVolume(volume: number): void {
    this._cmd('rawSetVolume', [volume]);
  }

  public override rawSetSpeed(ratio: number): void {
    this._cmd('rawSetSpeed', [ratio]);
  }

  public rawGetFrameMetrics(): FrameMetrics | undefined {
    return (
      this._cachedFrameMetrics ??
      (this.id === 'ppsspp'
        ? { fps: Number.NaN, source: 'libretro-core' }
        : undefined)
    );
  }

  public override rawGetFps(): number {
    return this.rawGetFrameMetrics()?.fps ?? this._cachedFps;
  }

  public async rawTakeScreenshot(
    format = 'image/png',
    quality = 0.92,
  ): Promise<Uint8Array | null> {
    return this._rpc('rawTakeScreenshot', [format, quality]);
  }
}
