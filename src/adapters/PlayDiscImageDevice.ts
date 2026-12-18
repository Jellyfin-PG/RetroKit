type DiscModule = {
  HEAPU8: Uint8Array;
  wasmMemory?: WebAssembly.Memory;
  getDiscCtrlPtr?: () => number;
  retrokitDiscWorkerProtocol?: () => number;
};

// The pinned PS2WEB core handles read-ahead. This worker only services exact
// cache misses. Claim the reply before writing so a timed-out read cannot
// scribble into the live emulator heap after the native fallback takes over.
const workerSource = [
  'self.onmessage = ({data: {file, memory, ptr}}) => {',
  '  const reader = new FileReaderSync();',
  '  const control = () => new Int32Array(memory.buffer, ptr, 9);',
  "  self.postMessage('ready');",
  '  for (;;) {',
  '    let c = control();',
  '    const state = Atomics.load(c, 0);',
  '    if (state !== 1) { Atomics.wait(c, 0, state); continue; }',
  '    const offset = (c[1] >>> 0) + (c[2] >>> 0) * 4294967296;',
  '    const size = c[3] >>> 0, dst = c[4] >>> 0;',
  '    let bytes;',
  '    try { bytes = reader.readAsArrayBuffer(file.slice(offset, offset + size)); } catch {}',
  '    c = control();',
  '    if (Atomics.compareExchange(c, 0, 1, 3) !== 1) continue;',
  '    let result = -1;',
  '    try {',
  '      if (bytes) {',
  '        new Uint8Array(memory.buffer, dst, bytes.byteLength).set(new Uint8Array(bytes));',
  '        result = bytes.byteLength;',
  '      }',
  '    } catch {}',
  '    Atomics.store(c, 5, result);',
  '    Atomics.store(c, 0, 2);',
  '    Atomics.notify(c, 0);',
  '  }',
  '};',
].join('\n');

export class PlayDiscImageDevice {
  private doneFlag = false;
  private file: Blob | null = null;
  private worker: Worker | null = null;
  private pointer = 0;

  constructor(private readonly module: DiscModule) {}

  public read(dst: number, position: number, length: number): void {
    const file = this.file;
    this.doneFlag = false;
    if (!file) {
      this.doneFlag = true;
      return;
    }
    void file
      .slice(position, position + length)
      .arrayBuffer()
      .then((buf) => this.module.HEAPU8.set(new Uint8Array(buf), dst >>> 0))
      .catch((error) => console.error('[Play!] Disc read failed:', error))
      .finally(() => {
        this.doneFlag = true;
      });
  }

  public getFileSize(): number {
    return this.file?.size ?? 0;
  }

  public isDone(): boolean {
    return this.doneFlag;
  }

  public getCtrlPtr(): number {
    return this.pointer;
  }

  public async setFile(file: Blob): Promise<void> {
    this.dispose();
    this.file = file;
    const memory = this.module.wasmMemory;
    const pointer = this.module.getDiscCtrlPtr?.() ?? 0;
    if (
      this.module.retrokitDiscWorkerProtocol?.() !== 1 ||
      !pointer ||
      !memory ||
      typeof SharedArrayBuffer === 'undefined' ||
      !(memory.buffer instanceof SharedArrayBuffer) ||
      typeof Worker === 'undefined'
    )
      return;

    let url: string | undefined;
    try {
      const words = new Int32Array(memory.buffer, pointer, 9);
      words.fill(0);
      words[6] = file.size >>> 0;
      words[7] = Math.floor(file.size / 4294967296);
      url = URL.createObjectURL(
        new Blob([workerSource], { type: 'text/javascript' }),
      );
      const worker = new Worker(url, { name: 'play-disc-reader' });
      this.worker = worker;
      const ready = await new Promise<boolean>((resolve) => {
        const timeout = setTimeout(() => resolve(false), 1000);
        worker.onmessage = ({ data }) => {
          clearTimeout(timeout);
          resolve(data === 'ready');
        };
        worker.onerror = (error) => {
          error.preventDefault();
          clearTimeout(timeout);
          this.dispose();
          resolve(false);
        };
        worker.postMessage({ file, memory, ptr: pointer });
      });
      if (ready && this.worker === worker) this.pointer = pointer;
      else this.dispose();
    } catch {
      this.dispose();
    } finally {
      if (url) URL.revokeObjectURL(url);
    }
  }

  public dispose(): void {
    const pointer = this.pointer;
    this.pointer = 0;
    this.worker?.terminate();
    this.worker = null;
    const memory = this.module.wasmMemory;
    if (!pointer || !memory) return;
    const c = new Int32Array(memory.buffer, pointer, 9);
    const state = Atomics.load(c, 0);
    if (state !== 1 && state !== 3) return;
    Atomics.store(c, 5, -1);
    Atomics.store(c, 0, 2);
    Atomics.notify(c, 0);
  }
}
