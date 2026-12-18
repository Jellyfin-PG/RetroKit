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
let frameMetricsTimer: ReturnType<typeof setInterval> | null = null;
let lastOptionsJson = '';
let lastDiscCount = -1;
let lastSramPath = '';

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
  const memorySize = adapter.rawGetMemorySize();

  if (
    memorySize > 0 &&
    !memorySab &&
    typeof SharedArrayBuffer !== 'undefined'
  ) {
    try {
      memorySab = new SharedArrayBuffer(memorySize);
      memoryView = new Uint8Array(memorySab);
    } catch (_) {
      memorySab = null;
      memoryView = null;
    }
  }

  const optionsJson = JSON.stringify(options);
  if (
    optionsJson !== lastOptionsJson ||
    discCount !== lastDiscCount ||
    sramPath !== lastSramPath ||
    memorySab
  ) {
    lastOptionsJson = optionsJson;
    lastDiscCount = discCount;
    lastSramPath = sramPath;
    postToMain({
      type: 'syncMeta',
      options,
      discCount,
      sramPath,
      memorySize,
      memorySab,
    });
  }
}

function syncGuestMemory(): void {
  if (!adapter || !memoryView || memoryView.byteLength === 0) return;
  const bytes = adapter.rawReadMemory(0, memoryView.byteLength);
  if (bytes && bytes.byteLength === memoryView.byteLength) {
    memoryView.set(bytes);
  }
}

function collectTransferables(val: any): Transferable[] {
  if (!val) return [];
  if (val instanceof Uint8Array && !(val.buffer instanceof SharedArrayBuffer)) {
    return [val.buffer];
  }
  if (typeof val === 'object' && !Array.isArray(val)) {
    const out: Transferable[] = [];
    for (const v of Object.values(val)) {
      if (v instanceof Uint8Array && !(v.buffer instanceof SharedArrayBuffer)) {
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
      } else if (!adapter) {
        throw new Error('Libretro worker adapter not initialized');
      } else {
        result = await (adapter as any)[method](...args);
        if (method === 'loadGame') {
          syncMetadata();
          if (memorySyncTimer) clearInterval(memorySyncTimer);
          memorySyncTimer = setInterval(syncGuestMemory, 50);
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
          if (memorySyncTimer) {
            clearInterval(memorySyncTimer);
            memorySyncTimer = null;
          }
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
