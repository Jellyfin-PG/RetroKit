import type { ICoreAdapter } from '../adapters/ICoreAdapter';

interface SaveFileChanges {
  changedFiles: string[];
  removedFiles: string[];
}

type SramData = Uint8Array | Record<string, Uint8Array>;
type SramListener = (data: SramData, fileChanges?: SaveFileChanges) => void;

export interface ISramManager {
  getSram(): Promise<Uint8Array | Record<string, Uint8Array> | null>;
  setSram(
    data: Uint8Array | Record<string, Uint8Array>,
    options?: { restart?: boolean },
  ): Promise<boolean>;
  flushSram(): Promise<void>;
  isDirty(): boolean;
  onSramModified(callback: SramListener): () => void;
  getSaveFilePath(): string;
}

export class SramManager implements ISramManager {
  private _isDirty = false;
  private _lastData: SramData | null = null;
  private _lastDataAdapter: ICoreAdapter | null = null;
  private _modifiedListeners = new Set<SramListener>();
  private _commitTimer: ReturnType<typeof setTimeout> | null = null;
  private _checkForChanges: (() => Promise<void>) | null = null;
  private _pollTimer: number | null = null;

  constructor(private readonly _getAdapter: () => ICoreAdapter | null) {
    this._startDirtyWatchdog();
  }

  public async getSram(): Promise<
    Uint8Array | Record<string, Uint8Array> | null
  > {
    const adapter = this._getAdapter();
    if (!adapter || !adapter.capabilities.sram) return null;
    return adapter.rawGetSram();
  }

  public async setSram(
    data: Uint8Array | Record<string, Uint8Array>,
    options?: { restart?: boolean },
  ): Promise<boolean> {
    const adapter = this._getAdapter();
    if (!adapter || !adapter.capabilities.sram) return false;

    const ok = await adapter.rawSetSram(data);
    if (ok && options?.restart) {
      await adapter.restart();
    }
    if (ok && this._getAdapter() === adapter) {
      this._isDirty = false;
      this._lastData = this._cloneSramSnapshot(data);
      this._lastDataAdapter = adapter;
    }
    return ok;
  }

  public async flushSram(): Promise<void> {
    const adapter = this._getAdapter();
    if (!adapter || !adapter.capabilities.sram) return;
    await adapter.rawFlushSram();
    this._isDirty = false;
  }

  public isDirty(): boolean {
    return this._isDirty;
  }

  public onSramModified(callback: SramListener): () => void {
    this._modifiedListeners.add(callback);
    return () => this._modifiedListeners.delete(callback);
  }

  public getSaveFilePath(): string {
    const adapter = this._getAdapter();
    return adapter?.getSramPath() || '';
  }

  public destroy(): void {
    if (this._pollTimer) {
      clearInterval(this._pollTimer);
      this._pollTimer = null;
    }
    if (this._commitTimer !== null) clearTimeout(this._commitTimer);
    this._commitTimer = null;
    this._checkForChanges = null;
    this._modifiedListeners.clear();
  }

  public notifySaveCommit(): void {
    if (this._pollTimer === null || this._commitTimer !== null) return;
    // One in-game save often writes data, metadata, and an icon separately.
    this._commitTimer = setTimeout(() => {
      this._commitTimer = null;
      void this._checkForChanges?.();
    }, 150);
  }

  private _startDirtyWatchdog(): void {
    let polling = false;
    let observedAdapter: ICoreAdapter | null = null;
    let observedRevision: number | undefined;
    // Periodically checks if the core's in-memory SRAM has changed (dirty detection)
    const check = async () => {
      if (polling) return;
      const adapter = this._getAdapter();
      if (!adapter || !adapter.capabilities.sram) return;

      polling = true;
      try {
        let sample: number | undefined;
        try {
          const candidate = adapter.rawGetSramRevision?.();
          sample =
            typeof candidate === 'number' || candidate === undefined
              ? candidate
              : await candidate;
        } catch (_) {
          // Older runtimes or unavailable revision probes still read saves.
        }
        if (this._getAdapter() !== adapter || this._pollTimer === null) return;
        const revision =
          sample !== undefined && Number.isSafeInteger(sample) && sample >= 0
            ? sample
            : undefined;
        if (
          revision !== undefined &&
          observedAdapter === adapter &&
          revision === observedRevision
        ) {
          return;
        }
        if (revision === undefined) observedRevision = undefined;

        const current = await adapter.rawGetSram();
        if (this._getAdapter() !== adapter || this._pollTimer === null) return;
        if (!current) return;
        observedAdapter = adapter;
        observedRevision = revision;
        const previous =
          current instanceof Uint8Array || this._lastDataAdapter === adapter
            ? this._lastData
            : null;
        const fileChanges = this._fileChanges(previous, current);
        const changed = fileChanges
          ? previous === null ||
            previous instanceof Uint8Array ||
            fileChanges.changedFiles.length > 0 ||
            fileChanges.removedFiles.length > 0
          : this._hasChanged(previous, current);
        if (changed) {
          this._isDirty = true;
          this._lastData = this._cloneSramSnapshot(current);
          this._lastDataAdapter = adapter;
          for (const listener of this._modifiedListeners) {
            try {
              listener(current, fileChanges);
            } catch (err) {
              console.error(
                '[SramManager] Error in onSramModified listener:',
                err,
              );
            }
          }
        }
      } catch (_) {
        // A core can close or switch while a worker save request is in flight.
      } finally {
        polling = false;
      }
    };
    this._checkForChanges = check;
    const timer = setInterval(check, 2500);

    // Prevent background watchdog timer from keeping Node process alive in tests or SSR
    if (typeof timer === 'object' && timer !== null && 'unref' in timer) {
      (timer as any).unref();
    }
    this._pollTimer = timer as any;
  }

  private _fileChanges(
    previous: SramData | null,
    current: SramData,
  ): SaveFileChanges | undefined {
    if (current instanceof Uint8Array) return undefined;
    const old = previous instanceof Uint8Array ? null : previous;
    const changedFiles = Object.entries(current)
      .filter(
        ([path, bytes]) => !old?.[path] || !this._bytesEqual(old[path], bytes),
      )
      .map(([path]) => path);
    const removedFiles = old
      ? Object.keys(old).filter((path) => !Object.hasOwn(current, path))
      : [];
    return { changedFiles, removedFiles };
  }

  private _cloneSramSnapshot(
    data: Uint8Array | Record<string, Uint8Array>,
  ): Uint8Array | Record<string, Uint8Array> {
    if (data instanceof Uint8Array) {
      return data.slice();
    }
    const copy: Record<string, Uint8Array> = {};
    for (const [key, value] of Object.entries(data)) {
      copy[key] = value.slice();
    }
    return copy;
  }

  private _bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
    if (a === b) return true;
    if (a.byteLength !== b.byteLength) return false;
    const len = a.byteLength;
    const alignedLen = len - (len % 4);
    if (a.byteOffset % 4 === 0 && b.byteOffset % 4 === 0 && alignedLen > 0) {
      const a32 = new Uint32Array(a.buffer, a.byteOffset, alignedLen >>> 2);
      const b32 = new Uint32Array(b.buffer, b.byteOffset, alignedLen >>> 2);
      for (let i = 0; i < a32.length; i++) {
        if (a32[i] !== b32[i]) return false;
      }
      for (let i = alignedLen; i < len; i++) {
        if (a[i] !== b[i]) return false;
      }
      return true;
    }
    for (let i = 0; i < len; i++) {
      if (a[i] !== b[i]) return false;
    }
    return true;
  }

  private _hasChanged(
    a: Uint8Array | Record<string, Uint8Array> | null,
    b: Uint8Array | Record<string, Uint8Array> | null,
  ): boolean {
    if (!a && !b) return false;
    if (!a || !b) return true;

    if (a instanceof Uint8Array && b instanceof Uint8Array) {
      return !this._bytesEqual(a, b);
    }

    if (!(a instanceof Uint8Array) && !(b instanceof Uint8Array)) {
      const keysA = Object.keys(a);
      const keysB = Object.keys(b);
      if (keysA.length !== keysB.length) return true;
      for (const key of keysA) {
        const valB = b[key];
        if (!valB || !this._bytesEqual(a[key], valB)) return true;
      }
      return false;
    }

    return true;
  }
}
