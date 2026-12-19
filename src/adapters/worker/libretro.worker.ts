import type { CoreCapabilities } from '../../core/types';
import { LibretroAdapter } from '../LibretroAdapter';
import {
  type CanvasRect,
  installWorkerShims,
  type WorkerShimHandle,
} from './workerDomShim';

let adapter: LibretroAdapter | null = null;
let shim: WorkerShimHandle | null = null;
let offscreenCanvas: OffscreenCanvas | null = null;
let memorySab: SharedArrayBuffer | null = null;
let memoryView: Uint8Array | null = null;
let memorySyncTimer: ReturnType<typeof setInterval> | null = null;
let memoryMirrorDeadline = 0;
let frameMetricsTimer: ReturnType<typeof setInterval> | null = null;
let lastOptionsJson = '';
let lastDiscCount = -1;
let lastSramPath = '';
let lastSramRevisionAvailable = false;
let lastMemorySize = -1;
let lastMemorySab: SharedArrayBuffer | null = null;

function postToMain(msg: any, transfer: Transferable[] = []): void {
  (
    self as unknown as {
      postMessage(message: any, transfer?: Transferable[]): void;
    }
  ).postMessage(msg, transfer);
}

function syncMetadata(): void {
  if (!adapter) return;
  const options = adapter.rawGetOptions();
  const discCount = adapter.rawGetDiscCount();
  const sramPath = adapter.getSramPath();
  const sramRevisionAvailable = adapter.hasSramRevisionSupport();
  const memorySize = adapter.rawGetMemorySize();

  const optionsJson = JSON.stringify(options);
  if (
    optionsJson !== lastOptionsJson ||
    discCount !== lastDiscCount ||
    sramPath !== lastSramPath ||
    sramRevisionAvailable !== lastSramRevisionAvailable ||
    memorySize !== lastMemorySize ||
    memorySab !== lastMemorySab
  ) {
    lastOptionsJson = optionsJson;
    lastDiscCount = discCount;
    lastSramPath = sramPath;
    lastSramRevisionAvailable = sramRevisionAvailable;
    lastMemorySize = memorySize;
    lastMemorySab = memorySab;
    postToMain({
      type: 'syncMeta',
      options,
      discCount,
      sramPath,
      sramRevisionAvailable,
      memorySize,
      memorySab,
    });
  }
}

function syncGuestMemory(): boolean {
  if (!adapter || typeof SharedArrayBuffer === 'undefined') return false;
  const size = adapter.rawGetMemorySize();
  if (size <= 0) {
    memoryView = null;
    memorySab = null;
    syncMetadata();
    return false;
  }
  if (memoryView?.byteLength === size) {
    return adapter.copyMemoryInto(0, memoryView);
  }
  if (memoryView) {
    memoryView = null;
    memorySab = null;
    syncMetadata();
  }
  try {
    const next = new SharedArrayBuffer(size);
    const view = new Uint8Array(next);
    if (!adapter.copyMemoryInto(0, view)) return false;
    memorySab = next;
    memoryView = view;
    syncMetadata();
    return true;
  } catch (_) {
    return false;
  }
}

function stopGuestMemoryMirror(): void {
  if (memorySyncTimer !== null) clearInterval(memorySyncTimer);
  memorySyncTimer = null;
  memoryMirrorDeadline = 0;
  memoryView = null;
  memorySab = null;
  syncMetadata();
}

function setGuestMemoryMirror(enabled: boolean, idleMs?: number): boolean {
  if (!enabled) {
    stopGuestMemoryMirror();
    return true;
  }
  if (memorySyncTimer === null && !syncGuestMemory()) return false;
  memoryMirrorDeadline = idleMs === undefined ? Infinity : Date.now() + idleMs;
  if (memorySyncTimer === null) {
    memorySyncTimer = setInterval(() => {
      if (Date.now() >= memoryMirrorDeadline) stopGuestMemoryMirror();
      else syncGuestMemory();
    }, 50);
  }
  return true;
}

function collectTransferables(val: any): Transferable[] {
  if (!val) return [];
  if (
    val instanceof Uint8Array &&
    (typeof SharedArrayBuffer === 'undefined' ||
      !(val.buffer instanceof SharedArrayBuffer))
  ) {
    return [val.buffer];
  }
  if (typeof val === 'object' && !Array.isArray(val)) {
    const out: Transferable[] = [];
    for (const v of Object.values(val)) {
      if (
        v instanceof Uint8Array &&
        (typeof SharedArrayBuffer === 'undefined' ||
          !(v.buffer instanceof SharedArrayBuffer))
      ) {
        out.push(v.buffer);
      }
    }
    return out;
  }
  return [];
}

async function handleInit(payload: {
  id: string;
  name: string;
  system: string;
  capabilities: CoreCapabilities;
  canvas: OffscreenCanvas;
  assetBaseUrl: string;
  sampleRate: number;
  audioSab?: SharedArrayBuffer | null;
  fetchHeaders?: Record<string, string>;
  debug?: boolean;
  retroAchievements?: any;
  rect: CanvasRect;
  dpr: number;
}): Promise<void> {
  offscreenCanvas = payload.canvas;
  const sab = payload.audioSab;
  const SAB_CAPACITY = 16384;
  const sabCtrl = sab ? new Int32Array(sab, 0, 2) : null;
  const sabLeft = sab ? new Float32Array(sab, 8, SAB_CAPACITY) : null;
  const sabRight = sab
    ? new Float32Array(sab, 8 + SAB_CAPACITY * 4, SAB_CAPACITY)
    : null;

  shim = installWorkerShims(
    offscreenCanvas,
    payload.sampleRate,
    (left, right) => {
      if (sabCtrl && sabLeft && sabRight) {
        const write = Atomics.load(sabCtrl, 0);
        const read = Atomics.load(sabCtrl, 1);
        const used = Math.max(0, (write - read) | 0);
        const free = Math.max(0, SAB_CAPACITY - used);
        const toWrite = Math.min(left.length, free);
        const mask = SAB_CAPACITY - 1;
        for (let i = 0; i < toWrite; i++) {
          const idx = (write + i) & mask;
          sabLeft[idx] = left[i];
          sabRight[idx] = right[i];
        }
        if (toWrite > 0) {
          Atomics.store(sabCtrl, 0, (write + toWrite) | 0);
        }
        return;
      }
      postToMain({ type: 'audio', left, right }, [left.buffer, right.buffer]);
    },
  );
  shim.updateCanvasRect(payload.rect, payload.dpr);

  adapter = new LibretroAdapter(
    payload.id,
    payload.name,
    payload.system,
    payload.capabilities,
  );

  await adapter.init({
    canvas: offscreenCanvas as unknown as HTMLCanvasElement,
    assetBaseUrl: payload.assetBaseUrl,
    audioContext: new (globalThis as any).AudioContext(),
    fetchHeaders: payload.fetchHeaders,
    debug: payload.debug,
    retroAchievements: payload.retroAchievements,
    onFpsUpdate: (fps) => {
      postToMain({ type: 'fps', fps });
      syncMetadata();
    },
    onSaveCommit: () => postToMain({ type: 'saveCommit' }),
    onSramDirty: (data) => {
      const transfer = collectTransferables(data);
      postToMain({ type: 'sramDirty', data }, transfer);
    },
    onLog: (message, level) => {
      postToMain({ type: 'log', message, level });
    },
  });
}

async function takeWorkerScreenshot(
  format = 'image/png',
  quality = 0.92,
): Promise<Uint8Array | null> {
  if (!offscreenCanvas) return null;
  const blob = await offscreenCanvas.convertToBlob({ type: format, quality });
  const buf = await blob.arrayBuffer();
  return new Uint8Array(buf);
}

self.onmessage = async (event: MessageEvent) => {
  const msg = event.data;
  if (!msg || !msg.type) return;

  if (msg.type === 'rpc') {
    const { callId, method, args = [] } = msg;
    try {
      let result: any;
      if (method === 'init') {
        await handleInit(args[0]);
        result = true;
      } else if (method === 'rawTakeScreenshot') {
        result = await takeWorkerScreenshot(args[0], args[1]);
      } else if (method === 'setMemoryMirroring') {
        result = setGuestMemoryMirror(Boolean(args[0]), args[1]);
      } else if (!adapter) {
        throw new Error('Libretro worker adapter not initialized');
      } else {
        if (method === 'loadGame') stopGuestMemoryMirror();
        result = await (adapter as any)[method](...args);
        if (method === 'loadGame') {
          syncMetadata();
          if (frameMetricsTimer) clearInterval(frameMetricsTimer);
          frameMetricsTimer = setInterval(() => {
            const metrics = adapter?.rawGetFrameMetrics();
            if (metrics) postToMain({ type: 'frameMetrics', metrics });
          }, 500);
        } else if (method === 'destroy' || method === 'stop') {
          if (frameMetricsTimer) {
            clearInterval(frameMetricsTimer);
            frameMetricsTimer = null;
          }
          stopGuestMemoryMirror();
          if (method === 'destroy') {
            shim?.destroy();
            shim = null;
            adapter = null;
          }
        }
      }
      const transfer = collectTransferables(result);
      postToMain({ type: 'rpcResult', callId, ok: true, result }, transfer);
    } catch (err: any) {
      postToMain({
        type: 'rpcResult',
        callId,
        ok: false,
        error: err?.message || String(err),
      });
    }
    return;
  }

  if (msg.type === 'cmd' && adapter) {
    const { method, args = [] } = msg;
    try {
      (adapter as any)[method](...args);
      if (method === 'rawSetOption') syncMetadata();
    } catch (_) {}
    return;
  }

  if (msg.type === 'resize') {
    shim?.updateCanvasRect(msg.rect, msg.dpr);
    return;
  }

  if (msg.type === 'inputEvent') {
    shim?.dispatchInputEvent(msg.target, msg.eventData);
    return;
  }

  if (msg.type === 'visibility') {
    shim?.setVisibility(Boolean(msg.hidden));
  }
};
