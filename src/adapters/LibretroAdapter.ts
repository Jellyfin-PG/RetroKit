import { CoreRegistry } from '../core/CoreRegistry';
import type {
  CoreCapabilities,
  CoreOptionDefinition,
  FrameMetrics,
  GameLoadOptions,
  NativeLibretroAchievementEvent,
  NativeLibretroAchievementState,
} from '../core/types';
import { LIBRETRO_CORE_OPTIONS } from '../data/libretroCoreOptions';
import {
  buildRetroArchInputConfigLines,
  LIBRETRO_PLAYER_KEYMAPS,
} from '../data/libretroInputMap';
import { ArchiveExtractor } from '../utils/ArchiveExtractor';
import { createNativeLibretroAchievements } from '../utils/nativeLibretroAchievements';
import { BaseCoreBridge } from './BaseCoreBridge';
import type { AdapterContext } from './ICoreAdapter';

let PPSSPP_ASSETS_CACHE: Record<string, Uint8Array> | null = null;

// Reuse only small direct-ABI states; large states stay one-off allocations.
const MAX_CACHED_STATE_BYTES = 1024 * 1024;
const DIRECT_INPUT_PORT_COUNT = 8;
const DIRECT_INPUT_BUTTON_COUNT = 16;
const DIRECT_INPUT_CONTROLS_PER_PORT = DIRECT_INPUT_BUTTON_COUNT + 4;
const DIRECT_INPUT_UNSENT = -32768; // Below the bridge's minimum axis value.

/**
 * LibretroAdapter manages Emscripten-compiled Libretro cores from both
 * EmulatorJS data bundles and web.libretro.com (including retro8 for PICO-8).
 */
export class LibretroAdapter extends BaseCoreBridge {
  public readonly id: string;
  public readonly name: string;
  public readonly system: string;
  public readonly capabilities: CoreCapabilities;

  private _module: any = null;
  private _nativeRa: ReturnType<
    typeof createNativeLibretroAchievements
  > | null = null;
  private _nativeRaEvents: NativeLibretroAchievementEvent[] = [];
  private _nativeRaOverflow = false;

  public ownsNativeAchievements(): boolean {
    return (
      this._nativeRa !== null &&
      typeof this._module?.retrokitRaRequest === 'function'
    );
  }

  public async getRichPresence(): Promise<string | null> {
    if (!this.ownsNativeAchievements()) return null;
    return this._module.cwrap('retrokit_ra_presence', 'string', [])() || null;
  }

  public async pollNativeAchievements(): Promise<NativeLibretroAchievementState | null> {
    if (!this.ownsNativeAchievements()) return null;
    const module = this._module;
    const status = module._retrokit_ra_status();
    const richPresence = await this.getRichPresence();
    if (module !== this._module) return null;
    const events = this._nativeRaEvents;
    const overflow = this._nativeRaOverflow;
    this._nativeRaEvents = [];
    this._nativeRaOverflow = false;
    return {
      mode: status === 2 ? 'hardcore' : status === 1 ? 'casual' : 'loading',
      richPresence,
      overflow,
      events,
    };
  }

  private _recordNativeRaEvent(
    kind: number,
    id: number,
    rank: number,
    score: string,
    best: string,
  ): void {
    if (!this._nativeRa) return;
    if (this._nativeRaEvents.length >= 512) {
      this._nativeRaOverflow = true;
      return;
    }
    const type = (
      [
        'triggered',
        'leaderboardStarted',
        'leaderboardCanceled',
        'leaderboardAccepted',
        'serverError',
        'leaderboardFinished',
      ] as const
    )[kind];
    if (!type) return;
    this._nativeRaEvents.push(
      type === 'leaderboardAccepted'
        ? { type, id, rank, score, best }
        : type === 'leaderboardFinished'
          ? { type, id, value: Number(score) }
          : { type, id },
    );
  }

  private _saveStateScratch: {
    module: any;
    ptr: number;
    capacity: number;
  } | null = null;
  private _saveStateScratchInUse = false;
  private _romData: Uint8Array | null = null;
  private _romPath = '/home/web_user/retroarch/userdata/content/rom.bin';
  private _sramPath = '/home/web_user/retroarch/userdata/saves/rom.srm';
  private _frameSample: { count: number; time: number } | null = null;
  private _measuredFps = Number.NaN;
  private _coreOptionsMap: Record<string, string> = {};
  private _additionalFiles: Array<{ name: string; data: Uint8Array }> = [];
  private _started = false;
  private _nextSaveReconciliation = 0;
  private _pendingBios = new Map<string, Uint8Array>();
  private _isFastForward = false;
  private _isSlowMotion = false;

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

  public async init(context: AdapterContext): Promise<void> {
    await super.init(context);
  }

  public async loadGame(
    rom: ArrayBuffer | Blob | string | Uint8Array,
    options?: GameLoadOptions,
  ): Promise<void> {
    if (typeof rom === 'string') {
      const resp = await fetch(rom, { headers: this.context?.fetchHeaders });
      if (!resp.ok)
        throw new Error(
          `[LibretroAdapter] Failed to fetch ROM from URL: ${rom}`,
        );
      const buf = await resp.arrayBuffer();
      this._romData = new Uint8Array(buf);
    } else if (rom instanceof Blob) {
      const buf = await rom.arrayBuffer();
      this._romData = new Uint8Array(buf);
    } else if (rom instanceof Uint8Array) {
      this._romData = rom;
    } else {
      this._romData = new Uint8Array(rom);
    }

    let safeName = options?.fileName || 'rom.bin';
    // When booting PICO-8 carts on retro8, RetroArch's web frontend attempts to intercept
    // files ending in .png as static images instead of passing them to the core.
    // Map .p8.png and .png files to .p8 in the virtual filesystem so retro8 receives the content directly.
    if (
      (this.id === 'retro8' || this.system === 'pico8') &&
      safeName.toLowerCase().endsWith('.png')
    ) {
      safeName = safeName
        .replace(/\.p8\.png$/i, '.p8')
        .replace(/\.png$/i, '.p8');
    }

    this._resetFrameSample();
    this._romPath = `/home/web_user/retroarch/userdata/content/${safeName}`;
    const baseName = safeName.replace(/\.[^.]+$/, '');
    this._sramPath = `/home/web_user/retroarch/userdata/saves/${baseName}.srm`;

    this._additionalFiles = [];
    if (options?.additionalFiles) {
      for (const f of options.additionalFiles) {
        let bytes: Uint8Array;
        if (f.data instanceof Uint8Array) {
          bytes = f.data;
        } else if (f.data instanceof ArrayBuffer) {
          bytes = new Uint8Array(f.data);
        } else if (f.data instanceof Blob) {
          const buf = await f.data.arrayBuffer();
          bytes = new Uint8Array(buf);
        } else {
          bytes = new Uint8Array(f.data);
        }
        this._additionalFiles.push({ name: f.name, data: bytes });
      }
    }

    await this._instantiateCoreModule();

    if (options?.initialSram) {
      await this.rawSetSram(options.initialSram);
    }

    this.start();
  }

  public override start(): void {
    super.start();
    if (!this._module) return;

    if (!this._started) {
      this._nextSaveReconciliation = 0;
      if (
        typeof this._module._retrokit_enable_save_file_events === 'function'
      ) {
        this._module.retrokitOnSaveCommit = () =>
          this.context?.onSaveCommit?.();
        try {
          this._module._retrokit_enable_save_file_events();
        } catch (_) {}
      }

      this._started = true;
      if (typeof this._module.callMain === 'function') {
        try {
          const args = this._module.arguments || [
            '-v',
            this._romPath,
            '-c',
            '/home/web_user/retroarch/userdata/retroarch.cfg',
          ];
          this._module.callMain(args);
          if (
            (this.id === 'pcsx_rearmed' || this.id === 'mednafen_psx_hw') &&
            typeof this._module._retro_set_controller_port_device === 'function'
          ) {
            const setDualShock = () => {
              try {
                for (let p = 0; p < 4; p++) {
                  this._module?._retro_set_controller_port_device?.(p, 517);
                }
              } catch (_) {}
            };
            setDualShock();
            setTimeout(setDualShock, 500);
          }
        } catch (err: any) {
          if (err && err.name !== 'ExitStatus') {
            console.error('[LibretroAdapter] Error starting callMain:', err);
          } else if (err?.status && err.status !== 0) {
            console.error(
              `[LibretroAdapter] Core exited with code ${err.status}`,
            );
          }
        }
      }
    } else {
      this.resume();
    }
  }

  public override pause(): void {
    if (this.isPausedInternal) return;
    this._resetFrameSample();
    super.pause();
    if (this._module) {
      if (!this._sendCommand('OPTION set pause on')) {
        if (typeof this._module.pauseMainLoop === 'function') {
          try {
            this._module.pauseMainLoop();
          } catch (_) {}
        }
      }
    }
  }

  public override resume(): void {
    if (!this._started) {
      super.resume();
      this.start();
      return;
    }
    if (!this.isPausedInternal) return;
    this._resetFrameSample();
    super.resume();
    if (this._module) {
      if (!this._sendCommand('OPTION set pause off')) {
        if (typeof this._module.resumeMainLoop === 'function') {
          try {
            this._module.resumeMainLoop();
          } catch (_) {}
        }
      }
    }
  }

  public override async stop(): Promise<void> {
    this._resetFrameSample();
    await super.stop();
    if (this._module && typeof this._module.pauseMainLoop === 'function') {
      try {
        this._module.pauseMainLoop();
      } catch (_) {}
    }
    await this.rawFlushSram();
  }

  public override async restart(): Promise<void> {
    this._resetFrameSample();
    this._forgetDirectInput();
    if (!this._module) return;
    if (this.isPausedInternal) {
      this.resume();
    }
    if (typeof this._module._cmd_reset === 'function') {
      this._module._cmd_reset();
    } else if (!this._sendCommand('RESET')) {
      this._dispatchKeyboardFallback(0, 100, true);
      setTimeout(() => this._dispatchKeyboardFallback(0, 100, false), 50);
    }
  }

  public override async destroy(): Promise<void> {
    if (this._module) this._module.retrokitRaClosed = true;
    this._nativeRa?.close();
    this._nativeRa = null;
    this._nativeRaEvents = [];
    this._nativeRaOverflow = false;
    await super.destroy();
    this._forgetDirectInput();
    if (this._module) {
      if (typeof this._module.pauseMainLoop === 'function') {
        try {
          this._module.pauseMainLoop();
        } catch (_) {}
      }
      this._releaseSaveStateScratch();
      if (this._module.PThread?.terminateAllThreads) {
        try {
          this._module.PThread.terminateAllThreads();
        } catch (_) {}
      }
      if (typeof this._module.abort === 'function') {
        try {
          this._module.abort();
        } catch (_) {}
      }
      this._module = null;
    }
    this._romData = null;
    this._started = false;
  }

  // --- Save States ---
  private _freeSaveStateScratch(module: any, ptr: number): void {
    try {
      module._free(ptr);
    } catch (_) {
      // A trapped or shut-down runtime may no longer expose a usable allocator.
    }
  }

  private _releaseSaveStateScratch(): void {
    const scratch = this._saveStateScratch;
    this._saveStateScratch = null;
    if (scratch) this._freeSaveStateScratch(scratch.module, scratch.ptr);
  }

  private _withSaveStateScratch<T>(
    module: any,
    size: number,
    failure: T,
    action: (ptr: number) => T,
  ): T {
    if (
      !Number.isSafeInteger(size) ||
      size < 0 ||
      size > 0xffffffff ||
      !module.HEAPU8 ||
      typeof module._malloc !== 'function' ||
      typeof module._free !== 'function'
    ) {
      return failure;
    }

    const canCache =
      !this._saveStateScratchInUse &&
      size > 0 &&
      size <= MAX_CACHED_STATE_BYTES;
    const cached = this._saveStateScratch;
    if (
      cached &&
      (!canCache || cached.module !== module || cached.capacity < size)
    ) {
      this._releaseSaveStateScratch();
    }

    const scratch = canCache ? this._saveStateScratch : null;
    if (canCache) {
      // A synchronous callback reentering the adapter must use its own allocation.
      this._saveStateScratch = null;
      this._saveStateScratchInUse = true;
    }
    let ptr = scratch?.ptr ?? 0;
    let succeeded = false;
    try {
      if (!ptr) ptr = module._malloc(size) >>> 0;
      if (!ptr || ptr + size > module.HEAPU8.byteLength) return failure;
      const result = action(ptr);
      succeeded = result !== failure;
      return result;
    } finally {
      if (canCache) this._saveStateScratchInUse = false;
      if (ptr) {
        if (canCache && succeeded && this._module === module) {
          this._saveStateScratch = {
            module,
            ptr,
            capacity: scratch?.capacity ?? size,
          };
        } else {
          this._freeSaveStateScratch(module, ptr);
        }
      }
    }
  }

  public override async rawSaveState(_slot = 0): Promise<Uint8Array | null> {
    if (!this._module) return null;

    // Check if this core is running under EmulatorJS gameManager
    if (
      this._module.gameManager &&
      typeof this._module.gameManager.getState === 'function'
    ) {
      const state = this._module.gameManager.getState();
      return state ? new Uint8Array(state) : null;
    }

    // RetroArch Web: prefer queued SAVE_STATE via FS so Asyncify-enabled cores
    // (e.g. mupen64plus_next, ppsspp) execute serialization inside the main loop.
    const hasQueuedCommands =
      typeof this._module.EmscriptenSendCommand === 'function' ||
      typeof this._module.ccall === 'function';

    if (this._module.FS && hasQueuedCommands) {
      return this._saveStateViaFs(false);
    }

    // Fallback: direct Libretro C-binding serialization when FS/EmscriptenSendCommand is unavailable
    if (
      typeof this._module._retro_serialize === 'function' &&
      typeof this._module._retro_serialize_size === 'function'
    ) {
      const module = this._module;
      const size = module._retro_serialize_size();
      if (size > 0) {
        const state = this._withSaveStateScratch<Uint8Array | null>(
          module,
          size,
          null,
          (ptr) => {
            if (!module._retro_serialize(ptr, size)) return null;
            // The module may grow its heap during serialization. Copy from the
            // current view so the caller owns bytes independent of future saves.
            const heap = module.HEAPU8;
            return ptr + size <= heap.byteLength
              ? heap.slice(ptr, ptr + size)
              : null;
          },
        );
        if (state) return state;
      }
    }

    // Legacy FS + F2 hotkey fallback when neither EmscriptenSendCommand nor _retro_serialize is present
    if (this._module.FS) {
      return this._saveStateViaFs(true);
    }

    return null;
  }

  private async _saveStateViaFs(
    useHotkey: boolean,
  ): Promise<Uint8Array | null> {
    if (!this._module?.FS) return null;
    const statesDir = '/home/web_user/retroarch/userdata/states';
    const contentDir = '/home/web_user/retroarch/userdata/content';
    this._ensureDirectories(this._module.FS, statesDir);
    this._ensureDirectories(this._module.FS, contentDir);

    const oldFiles = this._findStateFiles(this._module.FS);
    for (const item of oldFiles) {
      try {
        this._module.FS.unlink(item.path);
      } catch (_) {}
    }

    if (useHotkey) {
      this._dispatchKeyboardFallback(0, 101, true); // F2
      await new Promise((resolve) => setTimeout(resolve, 60));
      this._dispatchKeyboardFallback(0, 101, false);
    } else {
      this._sendCommand('SAVE_STATE');
    }

    // Poll until RetroArch finishes writing and closing the new state file (up to 6000ms)
    let lastPath = '';
    let lastSize = -1;
    let stablePolls = 0;
    for (let attempt = 0; attempt < 120; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 50));
      const found = this._findStateFiles(this._module.FS);
      if (found.length === 0) continue;

      const candidate = found[0];
      const d = candidate.data;
      if (!d || d.byteLength === 0) continue;

      // RetroArch #RZIPv files leave bytes 12..19 (total uncompressed size) as 0 until rzipstream_close() finishes.
      const isRzip =
        d.byteLength >= 20 &&
        d[0] === 0x23 && // '#'
        d[1] === 0x52 && // 'R'
        d[2] === 0x5a && // 'Z'
        d[3] === 0x49 && // 'I'
        d[4] === 0x50 && // 'P'
        d[5] === 0x76; // 'v'
      if (isRzip) {
        let hasTotalSize = false;
        for (let i = 12; i < 20; i++) {
          if (d[i] !== 0) {
            hasTotalSize = true;
            break;
          }
        }
        if (!hasTotalSize) continue;
      }

      if (candidate.path === lastPath && d.byteLength === lastSize) {
        stablePolls++;
      } else {
        lastPath = candidate.path;
        lastSize = d.byteLength;
        stablePolls = 0;
      }

      if (isRzip || stablePolls >= 1) {
        this.context?.onLog?.(
          `[LibretroAdapter] Captured state snapshot: ${candidate.path} (${d.byteLength} bytes)`,
          'info',
        );
        return d;
      }
    }
    this.context?.onLog?.(
      `[LibretroAdapter] Save state polling timed out. No state file in FS.`,
      'warn',
    );
    return null;
  }

  public override async rawLoadState(
    data: Uint8Array,
    slot = 0,
  ): Promise<boolean> {
    if (!this._module) return false;

    // EmulatorJS gameManager loadState
    if (
      this._module.gameManager &&
      typeof this._module.gameManager.loadState === 'function'
    ) {
      this._module.gameManager.loadState(data);
      return true;
    }

    // RetroArch Web: prefer FS + queued LOAD_STATE command so Asyncify-enabled cores
    // execute deserialization inside RetroArch's main loop.
    if (this._module.FS) {
      const statesDir = '/home/web_user/retroarch/userdata/states';
      const contentDir = '/home/web_user/retroarch/userdata/content';
      try {
        this._ensureDirectories(this._module.FS, statesDir);
        this._ensureDirectories(this._module.FS, contentDir);
        const fileName = this._romPath.split('/').pop() || 'rom.bin';
        const baseName = fileName.replace(/\.[^.]+$/, '');
        const baseNames = new Set<string>([baseName]);

        // If ROM is a ZIP archive, RetroArch derives the state filename from the inner ROM filename
        const innerZipName = this._extractZipFirstEntryName(this._romData);
        if (innerZipName) {
          const innerClean = innerZipName.split('/').pop() || innerZipName;
          const innerBase = innerClean.replace(/\.[^.]+$/, '');
          if (innerBase) baseNames.add(innerBase);
        }

        for (const name of baseNames) {
          // Write snapshot to states directory (RetroArch slot 0 uses .state; avoid duplicating large 3D/PSP states 8x in MEMFS)
          this._module.FS.writeFile(`${statesDir}/${name}.state`, data);
          if (slot > 1) {
            this._module.FS.writeFile(
              `${statesDir}/${name}.state${slot}`,
              data,
            );
          }
        }

        // Also overwrite any existing state file discovered anywhere in FS
        const existing = this._findStateFiles(this._module.FS);
        for (const item of existing) {
          try {
            this._module.FS.writeFile(item.path, data);
          } catch (_) {}
        }

        // Trigger load state using standard RetroArch command (with F4 fallback if command interface is unavailable)
        if (!this._sendCommand('LOAD_STATE')) {
          this._dispatchKeyboardFallback(0, 102, true); // F4
          await new Promise((r) => setTimeout(r, 60));
          this._dispatchKeyboardFallback(0, 102, false);
        }

        // Allow RetroArch to finish decompressing/deserializing LOAD_STATE (and its run_frames_and_pause)
        // before returning so modal-close resume() runs after RetroArch settles.
        const settleMs = data.byteLength > 2 * 1024 * 1024 ? 600 : 80;
        await new Promise((r) => setTimeout(r, settleMs));

        this.context?.onLog?.(
          `[LibretroAdapter] Injected state data into FS and triggered LOAD_STATE`,
          'info',
        );
        return true;
      } catch (err) {
        console.warn('[LibretroAdapter] Error injecting state into FS:', err);
      }
    }

    // Fallback: direct Libretro C-binding deserialization when FS is unavailable
    if (typeof this._module._retro_unserialize === 'function') {
      const module = this._module;
      // If the caller supplies a borrowed heap view, allocation may detach it.
      const bytes =
        data.buffer === module.HEAPU8?.buffer ? new Uint8Array(data) : data;
      return this._withSaveStateScratch(
        module,
        bytes.byteLength,
        false,
        (ptr) => {
          module.HEAPU8.set(bytes, ptr);
          return Boolean(module._retro_unserialize(ptr, bytes.byteLength));
        },
      );
    }

    return false;
  }

  // --- In-Game Battery SRAM ---
  private _findSaveFilesRecursive(fs: any, dir: string): string[] {
    const found: string[] = [];
    try {
      if (!fs.analyzePath(dir).exists) return found;
      const entries: string[] = fs.readdir(dir);
      for (const entry of entries) {
        if (entry === '.' || entry === '..') continue;
        const full = `${dir}/${entry}`;
        const stat = fs.stat(full);
        if (fs.isDir(stat.mode)) {
          found.push(...this._findSaveFilesRecursive(fs, full));
        } else if (/\.(srm|mcd|sav)$/i.test(entry)) {
          found.push(full);
        }
      }
    } catch (_) {}
    return found;
  }

  private _collectDirectoryFilesRecursive(
    fs: any,
    rootDir: string,
    relDir = '',
    out: Record<string, Uint8Array> = {},
  ): Record<string, Uint8Array> {
    try {
      const targetDir = relDir ? `${rootDir}/${relDir}` : rootDir;
      if (!fs.analyzePath(targetDir).exists) return out;
      const entries: string[] = fs.readdir(targetDir);
      for (const entry of entries) {
        if (entry === '.' || entry === '..') continue;
        const full = `${targetDir}/${entry}`;
        const rel = relDir ? `${relDir}/${entry}` : entry;
        const stat = fs.stat(full);
        if (fs.isDir(stat.mode)) {
          this._collectDirectoryFilesRecursive(fs, rootDir, rel, out);
        } else {
          const data = fs.readFile(full);
          if (data) {
            out[rel] = new Uint8Array(data);
          }
        }
      }
    } catch (_) {}
    return out;
  }

  private _usesMemoryStickSaves(): boolean {
    return this.id === 'ppsspp' || this.system === 'psp';
  }

  public hasSramRevisionSupport(): boolean {
    const mod = this._module;
    if (
      !this._started ||
      !mod ||
      typeof mod.gameManager?.getSaveFile === 'function'
    ) {
      return false;
    }
    return this._usesMemoryStickSaves()
      ? Boolean(mod.retrokitSaveFileEvents)
      : Boolean(mod.HEAPU8) &&
          typeof mod._retrokit_get_sram_revision === 'function';
  }

  public rawGetSramRevision(): number | undefined {
    const mod = this._module;
    if (this._usesMemoryStickSaves()) {
      if (
        !this._started ||
        typeof mod?.gameManager?.getSaveFile === 'function'
      ) {
        return undefined;
      }
      const revision = mod?.retrokitSaveFileEvents?.revision;
      if (!Number.isInteger(revision) || revision <= 0) return undefined;
      // Writes outside the instrumented FS calls still get a full check.
      const now = Date.now();
      if (now >= this._nextSaveReconciliation) {
        this._nextSaveReconciliation = now + 30000;
        return undefined;
      }
      return revision;
    }
    if (
      !this._started ||
      !mod?.HEAPU8 ||
      typeof mod.gameManager?.getSaveFile === 'function' ||
      typeof mod._retrokit_get_sram_revision !== 'function'
    ) {
      return undefined;
    }
    try {
      const sample = mod._retrokit_get_sram_revision();
      if (!Number.isInteger(sample)) return undefined;
      // Emscripten can expose the Wasm i32 as a signed JavaScript number.
      return sample >>> 0 || undefined;
    } catch (_) {
      return undefined;
    }
  }

  public override async rawGetSram(): Promise<
    Uint8Array | Record<string, Uint8Array> | null
  > {
    if (!this._module) return null;

    if (
      this._module.gameManager &&
      typeof this._module.gameManager.getSaveFile === 'function'
    ) {
      const raw = this._module.gameManager.getSaveFile();
      return raw ? new Uint8Array(raw) : null;
    }

    // Memory Stick data comes first; a leftover .srm must not hide PSP files.
    if (this._usesMemoryStickSaves() && this._module.FS) {
      const savesRoot = '/home/web_user/retroarch/userdata/saves';
      const saveDataMap: Record<string, Uint8Array> = {};
      for (const sub of ['PSP/SAVEDATA', 'PPSSPP/PSP/SAVEDATA']) {
        this._collectDirectoryFilesRecursive(
          this._module.FS,
          savesRoot,
          sub,
          saveDataMap,
        );
      }
      if (Object.keys(saveDataMap).length > 0) return saveDataMap;
    }

    // Live RETRO_MEMORY_SAVE_RAM (id = 0) is authoritative while running
    if (
      this._started &&
      this._module.HEAPU8 &&
      typeof this._module._retro_get_memory_data === 'function' &&
      typeof this._module._retro_get_memory_size === 'function'
    ) {
      try {
        const size = this._module._retro_get_memory_size(0);
        const ptr = size > 0 ? this._module._retro_get_memory_data(0) : 0;
        const heap = this._module.HEAPU8 as Uint8Array;
        if (ptr > 0 && size > 0 && size <= heap.length - ptr) {
          return heap.slice(ptr, ptr + size);
        }
      } catch (_) {}
    }

    if (this._module.FS && this._sramPath) {
      try {
        if (this._module.FS.analyzePath(this._sramPath).exists) {
          const fileData = this._module.FS.readFile(this._sramPath);
          if (fileData && fileData.length > 0) {
            return new Uint8Array(fileData);
          }
        }
      } catch (_) {}

      // Fallback: recursively scan saves directory for any .srm / .mcd / .sav file
      const files = this._findSaveFilesRecursive(
        this._module.FS,
        '/home/web_user/retroarch/userdata/saves',
      );
      for (const filePath of files) {
        try {
          const fileData = this._module.FS.readFile(filePath);
          if (fileData && fileData.length > 0) {
            return new Uint8Array(fileData);
          }
        } catch (_) {}
      }
    }

    return null;
  }

  public override async rawSetSram(
    data: Uint8Array | Record<string, Uint8Array>,
  ): Promise<boolean> {
    if (!this._module) return false;

    if (!(data instanceof Uint8Array)) {
      if (!data || typeof data !== 'object' || !this._module.FS) return false;
      const savesRoot = '/home/web_user/retroarch/userdata/saves';
      let wroteAny = false;
      for (const [rawRelPath, fileBytes] of Object.entries(data)) {
        if (!(fileBytes instanceof Uint8Array)) continue;
        const cleanRel = rawRelPath.replace(/\\/g, '/').replace(/^\/+/, '');
        if (!cleanRel || cleanRel.split('/').includes('..')) continue;
        const targetPath = `${savesRoot}/${cleanRel}`;
        const parentDir = targetPath.substring(0, targetPath.lastIndexOf('/'));
        try {
          this._ensureDirectories(this._module.FS, parentDir);
          this._module.FS.writeFile(targetPath, fileBytes);
          wroteAny = true;
        } catch (e) {
          console.warn(
            `[LibretroAdapter] Failed to write multi-file save ${cleanRel}:`,
            e,
          );
        }
      }
      return wroteAny;
    }

    let wrote = false;
    if (this._module.FS) {
      try {
        const dir = this._sramPath.substring(
          0,
          this._sramPath.lastIndexOf('/'),
        );
        this._ensureDirectories(this._module.FS, dir);
        this._module.FS.writeFile(this._sramPath, data);

        // Also update any existing core-sorted save file if present
        const existingFiles = this._findSaveFilesRecursive(
          this._module.FS,
          '/home/web_user/retroarch/userdata/saves',
        );
        for (const filePath of existingFiles) {
          if (filePath !== this._sramPath) {
            try {
              this._module.FS.writeFile(filePath, data);
            } catch (_) {}
          }
        }

        if (
          this._module.gameManager &&
          typeof this._module.gameManager.loadSaveFiles === 'function'
        ) {
          this._module.gameManager.loadSaveFiles();
        }
        wrote = true;
      } catch (e) {
        console.warn(
          '[LibretroAdapter] Failed to write SRAM to virtual FS:',
          e,
        );
      }
    }

    if (
      this._started &&
      this._module.HEAPU8 &&
      typeof this._module._retro_get_memory_data === 'function' &&
      typeof this._module._retro_get_memory_size === 'function'
    ) {
      try {
        const size = this._module._retro_get_memory_size(0);
        const ptr = size > 0 ? this._module._retro_get_memory_data(0) : 0;
        if (ptr && size > 0) {
          const len = Math.min(size, data.byteLength);
          this._module.HEAPU8.set(data.subarray(0, len), ptr);
          wrote = true;
        }
      } catch (_) {}
    }

    return wrote;
  }

  public override async rawFlushSram(): Promise<void> {
    if (
      this._module?.gameManager &&
      typeof this._module.gameManager.saveSaveFiles === 'function'
    ) {
      try {
        this._module.gameManager.saveSaveFiles();
      } catch (_) {}
    } else if (typeof this._module?._cmd_savefiles === 'function') {
      try {
        this._module._cmd_savefiles();
      } catch (_) {}
    }
  }

  public override getSramPath(): string {
    return this._sramPath;
  }

  // --- BIOS / System Firmware ---
  public override async rawSetBios(
    name: string,
    data: Uint8Array,
  ): Promise<void> {
    const cleanName = name.replace(/^.*[\\/]/, '');
    this._pendingBios.set(cleanName, data);
    const sysDir = '/home/web_user/retroarch/userdata/system';
    if (this._module?.FS) {
      this._ensureDirectories(this._module.FS, sysDir);
      this._module.FS.writeFile(`${sysDir}/${cleanName}`, data);
      if (
        this.id === 'flycast' ||
        this.system === 'dc' ||
        /^dc_/i.test(cleanName)
      ) {
        const dcDir = `${sysDir}/dc`;
        this._ensureDirectories(this._module.FS, dcDir);
        this._module.FS.writeFile(`${dcDir}/${cleanName}`, data);
      }
      this.context?.onLog?.(
        `[LibretroAdapter] Injected BIOS: ${cleanName} (${data.byteLength} bytes)`,
        'info',
      );
    }
  }

  // --- Memory Inspection (RetroAchievements / RAM) ---
  private _getMemoryInspectionRegion(): number {
    // PPSSPP exposes guest RAM via RETRO_MEMORY_SYSTEM_RAM (2).
    // Keep the legacy region for other cores; SRAM still uses region 0.
    return this.id === 'ppsspp' ? 2 : 0;
  }

  private _getMemoryView(address: number, length: number): Uint8Array | null {
    if (
      !this._module ||
      !Number.isSafeInteger(address) ||
      !Number.isSafeInteger(length) ||
      address < 0 ||
      length < 0
    )
      return null;
    try {
      const mod = this._module;
      const region = this._getMemoryInspectionRegion();
      const totalSize = mod._retro_get_memory_size?.(region);
      if (
        !Number.isSafeInteger(totalSize) ||
        totalSize <= 0 ||
        length > totalSize - address
      )
        return null;
      const ptr = mod._retro_get_memory_data?.(region) >>> 0;
      const heap: Uint8Array | undefined = mod.HEAPU8;
      if (!ptr || !heap || length > heap.length - ptr - address) return null;
      return heap.subarray(ptr + address, ptr + address + length);
    } catch (_) {
      return null;
    }
  }

  public override rawReadMemory(
    address: number,
    length: number,
  ): Uint8Array | null {
    return this._getMemoryView(address, length)?.slice() ?? null;
  }

  /** Internal one-copy path: do not allocate a full temporary RAM snapshot. */
  public copyMemoryInto(address: number, destination: Uint8Array): boolean {
    const view = this._getMemoryView(address, destination.byteLength);
    if (!view) return false;
    destination.set(view);
    return true;
  }

  public override rawGetMemorySize(): number {
    if (!this._module) return 0;
    try {
      if (typeof this._module._retro_get_memory_size === 'function') {
        return this._module._retro_get_memory_size(
          this._getMemoryInspectionRegion(),
        );
      }
    } catch (_) {}
    return 0;
  }

  // --- Core Options ---
  public override rawGetOptions(): CoreOptionDefinition[] {
    if (
      this._module?.gameManager &&
      typeof this._module.gameManager.getCoreOptions === 'function'
    ) {
      const raw = this._module.gameManager.getCoreOptions();
      if (typeof raw === 'string') {
        return this._parseCoreOptionsString(raw);
      }
    }

    // RetroArch Web WASM writes active core options to retroarch-core-options.cfg in FS
    let fsParsed: CoreOptionDefinition[] = [];
    if (this._module?.FS) {
      const cfgPaths = [
        '/home/web_user/retroarch/userdata/retroarch-core-options.cfg',
        '/home/web_user/retroarch/userdata/config/retroarch-core-options.cfg',
      ];
      for (const p of cfgPaths) {
        try {
          if (this._module.FS.analyzePath(p).exists) {
            const text = this._module.FS.readFile(p, { encoding: 'utf8' });
            const parsed = this._parseRetroArchCoreOptionsCfg(text);
            if (parsed.length > 0) {
              fsParsed = parsed;
              break;
            }
          }
        } catch (_) {}
      }
    }

    const staticDefs = LIBRETRO_CORE_OPTIONS[this.id];
    if (staticDefs && staticDefs.length > 0) {
      const cfgMap: Record<string, string> = {};
      for (const opt of fsParsed) {
        if (opt.currentValue !== undefined) {
          cfgMap[opt.id] = opt.currentValue;
        }
      }
      return staticDefs.map((opt) => ({
        ...opt,
        type: 'enum' as const,
        currentValue:
          this._coreOptionsMap[opt.id] ?? cfgMap[opt.id] ?? opt.defaultValue,
      }));
    }

    return fsParsed;
  }

  public override rawSetOption(key: string, value: string): void {
    const definition = LIBRETRO_CORE_OPTIONS[this.id]?.find(
      (option) => option.id === key,
    );
    if (
      definition?.requiresReload &&
      !definition.choices.some((choice) => choice.value === value)
    ) {
      return;
    }
    this._coreOptionsMap[key] = value;
    if (definition?.requiresReload) return;
    if (
      this._module?.gameManager &&
      typeof this._module.gameManager.setVariable === 'function'
    ) {
      try {
        this._module.gameManager.setVariable(key, value);
      } catch (_) {}
    }

    if (this._module?.FS) {
      const cfgPaths = [
        '/home/web_user/retroarch/userdata/retroarch-core-options.cfg',
        '/home/web_user/retroarch/userdata/config/retroarch-core-options.cfg',
      ];
      let wrote = false;
      for (const cfgPath of cfgPaths) {
        const isPrimary = cfgPath.endsWith(
          'userdata/retroarch-core-options.cfg',
        );
        try {
          if (!isPrimary && !this._module.FS.analyzePath(cfgPath).exists) {
            continue;
          }
          let lines: string[] = [];
          if (this._module.FS.analyzePath(cfgPath).exists) {
            const text: string = this._module.FS.readFile(cfgPath, {
              encoding: 'utf8',
            });
            lines = text.split('\n');
          }
          let updated = false;
          const newLine = `${key} = "${value}"`;
          lines = lines.map((line) => {
            if (
              line.trim().startsWith(`${key} `) ||
              line.trim().startsWith(`${key}=`)
            ) {
              updated = true;
              return newLine;
            }
            return line;
          });
          if (!updated) lines.push(newLine);
          this._module.FS.writeFile(cfgPath, lines.join('\n'));
          wrote = true;
        } catch (_) {}
      }

      if (wrote && typeof this._module._cmd_reload_config === 'function') {
        try {
          this._module._cmd_reload_config();
        } catch (_) {}
      }
    }
  }

  private _parseRetroArchCoreOptionsCfg(raw: string): CoreOptionDefinition[] {
    const results: CoreOptionDefinition[] = [];
    for (const line of raw.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const eqIdx = trimmed.indexOf('=');
      if (eqIdx <= 0) continue;
      const key = trimmed.slice(0, eqIdx).trim();
      const val = trimmed
        .slice(eqIdx + 1)
        .trim()
        .replace(/^"|"$/g, '');
      const choicesSet = new Set<string>([val]);
      if (val === 'enabled' || val === 'disabled') {
        choicesSet.add('enabled');
        choicesSet.add('disabled');
      } else if (val === 'true' || val === 'false') {
        choicesSet.add('true');
        choicesSet.add('false');
      } else if (val === 'ON' || val === 'OFF') {
        choicesSet.add('ON');
        choicesSet.add('OFF');
      }
      const choices = Array.from(choicesSet).map((c) => ({
        value: c,
        label: c,
      }));
      results.push({
        id: key,
        label: key.replace(/^[^_]+_/, '').replace(/_/g, ' '),
        type: 'enum',
        choices,
        defaultValue: val,
        currentValue: this._coreOptionsMap[key] ?? val,
      });
    }
    return results;
  }

  // --- Cheats ---
  public override rawSetCheat(
    index: number,
    enabled: boolean,
    code: string,
  ): void {
    if (this._module && typeof this._module.cheatChanged === 'function') {
      try {
        this._module.cheatChanged(enabled, code, index);
      } catch (_) {}
    }
  }

  public override rawResetCheats(): void {
    if (this._module && typeof this._module._retro_cheat_reset === 'function') {
      try {
        this._module._retro_cheat_reset();
      } catch (_) {}
    }
  }

  // --- Multi-Disc ---
  public override rawGetDiscCount(): number {
    return 1;
  }

  public override async rawChangeDisc(index: number): Promise<boolean> {
    if (
      this._module?.gameManager &&
      typeof this._module.gameManager.loadDisc === 'function'
    ) {
      try {
        this._module.gameManager.loadDisc(index);
        return true;
      } catch (_) {}
    }
    return false;
  }

  // --- Input ---
  // The Emscripten bridge has 8 ports, each with 16 buttons and 4 axes.
  // Cache the last value sent, not a default: even the first neutral input
  // must reach Wasm so the direct bridge takes ownership from keyboard input.
  private _directInputModule: any = null;
  private _directInputValues = new Int16Array(
    DIRECT_INPUT_PORT_COUNT * DIRECT_INPUT_CONTROLS_PER_PORT,
  );

  private _forgetDirectInput(): void {
    this._directInputModule = null;
  }

  private _directInputSlot(player: number, control: number): number {
    if (this._directInputModule !== this._module) {
      this._directInputModule = this._module;
      this._directInputValues.fill(DIRECT_INPUT_UNSENT);
    }
    return Number.isInteger(player) &&
      player >= 0 &&
      player < DIRECT_INPUT_PORT_COUNT
      ? player * DIRECT_INPUT_CONTROLS_PER_PORT + control
      : -1;
  }

  public override rawSendButton(
    player: number,
    buttonId: number,
    pressed: boolean,
  ): void {
    if (typeof this._module?._retrokit_set_joypad_button === 'function') {
      const slot =
        Number.isInteger(buttonId) &&
        buttonId >= 0 &&
        buttonId < DIRECT_INPUT_BUTTON_COUNT
          ? this._directInputSlot(player, buttonId)
          : -1;
      const value = pressed ? 1 : 0;
      if (slot < 0 || this._directInputValues[slot] !== value) {
        this._module._retrokit_set_joypad_button(player, buttonId, value);
        if (slot >= 0) this._directInputValues[slot] = value;
      }
      return;
    }
    if (
      this._module?.gamepad &&
      typeof this._module.gamepad.sendButton === 'function'
    ) {
      this._module.gamepad.sendButton(player, buttonId, pressed);
    } else if (
      this._module?.gameManager &&
      typeof this._module.gameManager.simulateInput === 'function'
    ) {
      this._module.gameManager.simulateInput(player, buttonId, pressed ? 1 : 0);
    } else if (this._module?.simulateGamepadButton) {
      this._module.simulateGamepadButton(player, buttonId, pressed);
    } else if (player >= 0 && player < LIBRETRO_PLAYER_KEYMAPS.length) {
      // Direct DOM KeyboardEvent fallback for RetroArch Web Player (Players 1-4)
      this._dispatchKeyboardFallback(player, buttonId, pressed);
    }
  }

  private _sendCommand(cmd: string): boolean {
    if (!this._module) return false;
    try {
      if (typeof this._module.EmscriptenSendCommand === 'function') {
        this._module.EmscriptenSendCommand(cmd);
        return true;
      } else if (typeof this._module.ccall === 'function') {
        this._module.ccall('EmscriptenSendCommand', null, ['string'], [cmd]);
        return true;
      }
    } catch (e) {
      console.warn('[LibretroAdapter] _sendCommand failed for:', cmd, e);
    }
    return false;
  }

  private _isDispatchingFallback = false;

  private _dispatchKeyboardFallback(
    player: number,
    buttonId: number,
    pressed: boolean,
  ): void {
    if (this._isDispatchingFallback) return;
    this._isDispatchingFallback = true;

    try {
      const def = LIBRETRO_PLAYER_KEYMAPS[player]?.[buttonId];
      if (def) {
        const type = pressed ? 'keydown' : 'keyup';
        const event = new KeyboardEvent(type, {
          key: def.key,
          code: def.code,
          keyCode: def.keyCode,
          which: def.keyCode,
          bubbles: true,
          cancelable: true,
        });
        (event as any)._isRetroKitSynthetic = true;

        const target =
          this.context?.canvas && this.context.canvas.isConnected
            ? this.context.canvas
            : document;
        target.dispatchEvent(event);
      }
    } finally {
      this._isDispatchingFallback = false;
    }
  }

  private _fallbackAxisDirs = Array.from({ length: 4 }, () => ({
    left: false,
    right: false,
    up: false,
    down: false,
    rLeft: false,
    rRight: false,
    rUp: false,
    rDown: false,
  }));

  public override rawSendAxis(
    player: number,
    axisId: number,
    value: number,
  ): void {
    if (typeof this._module?._retrokit_set_analog_axis === 'function') {
      if (!Number.isInteger(axisId) || axisId < 0 || axisId > 3) return;
      const deadzone = 0.05;
      const clamped = Math.max(-1, Math.min(1, value));
      const intVal =
        Math.abs(clamped) > deadzone ? Math.round(clamped * 32767) : 0;
      const slot = this._directInputSlot(
        player,
        DIRECT_INPUT_BUTTON_COUNT + axisId,
      );
      if (slot < 0 || this._directInputValues[slot] !== intVal) {
        this._module._retrokit_set_analog_axis(
          player,
          axisId >> 1,
          axisId & 1,
          intVal,
        );
        if (slot >= 0) this._directInputValues[slot] = intVal;
      }
      return;
    }
    if (
      this._module?.gamepad &&
      typeof this._module.gamepad.sendAxis === 'function'
    ) {
      this._module.gamepad.sendAxis(player, axisId, value);
    } else if (
      this._module?.gameManager &&
      typeof this._module.gameManager.simulateInput === 'function'
    ) {
      const deadzone = 0.05;
      const absVal = Math.abs(value);
      const intVal = absVal > deadzone ? Math.round(absVal * 32767) : 0;

      // Map standard axis ID to EmulatorJS analog direction IDs
      if (axisId === 0) {
        // L_STICK_X
        this._module.gameManager.simulateInput(
          player,
          16,
          value > deadzone ? intVal : 0,
        ); // RIGHT
        this._module.gameManager.simulateInput(
          player,
          17,
          value < -deadzone ? intVal : 0,
        ); // LEFT
      } else if (axisId === 1) {
        // L_STICK_Y
        this._module.gameManager.simulateInput(
          player,
          18,
          value > deadzone ? intVal : 0,
        ); // DOWN
        this._module.gameManager.simulateInput(
          player,
          19,
          value < -deadzone ? intVal : 0,
        ); // UP
      } else if (axisId === 2) {
        // R_STICK_X
        this._module.gameManager.simulateInput(
          player,
          20,
          value > deadzone ? intVal : 0,
        ); // RIGHT
        this._module.gameManager.simulateInput(
          player,
          21,
          value < -deadzone ? intVal : 0,
        ); // LEFT
      } else if (axisId === 3) {
        // R_STICK_Y
        this._module.gameManager.simulateInput(
          player,
          22,
          value > deadzone ? intVal : 0,
        ); // DOWN
        this._module.gameManager.simulateInput(
          player,
          23,
          value < -deadzone ? intVal : 0,
        ); // UP
      }
    } else if (player >= 0 && player < this._fallbackAxisDirs.length) {
      // Analog-to-keyboard fallback for RetroArch Web Player (Players 1-4)
      const dirs = this._fallbackAxisDirs[player];
      const threshold = 0.5;
      const isAnalogCore = this.id === 'pcsx_rearmed';
      if (axisId === 0) {
        const left = value < -threshold;
        const right = value > threshold;
        if (left !== dirs.left) {
          dirs.left = left;
          this._dispatchKeyboardFallback(player, isAnalogCore ? 200 : 6, left);
        }
        if (right !== dirs.right) {
          dirs.right = right;
          this._dispatchKeyboardFallback(player, isAnalogCore ? 201 : 7, right);
        }
      } else if (axisId === 1) {
        const up = value < -threshold;
        const down = value > threshold;
        if (up !== dirs.up) {
          dirs.up = up;
          this._dispatchKeyboardFallback(player, isAnalogCore ? 202 : 4, up);
        }
        if (down !== dirs.down) {
          dirs.down = down;
          this._dispatchKeyboardFallback(player, isAnalogCore ? 203 : 5, down);
        }
      } else if (axisId === 2) {
        const rLeft = value < -threshold;
        const rRight = value > threshold;
        if (rLeft !== dirs.rLeft) {
          dirs.rLeft = rLeft;
          this._dispatchKeyboardFallback(player, 204, rLeft);
        }
        if (rRight !== dirs.rRight) {
          dirs.rRight = rRight;
          this._dispatchKeyboardFallback(player, 205, rRight);
        }
      } else if (axisId === 3) {
        const rUp = value < -threshold;
        const rDown = value > threshold;
        if (rUp !== dirs.rUp) {
          dirs.rUp = rUp;
          this._dispatchKeyboardFallback(player, 206, rUp);
        }
        if (rDown !== dirs.rDown) {
          dirs.rDown = rDown;
          this._dispatchKeyboardFallback(player, 207, rDown);
        }
      }
    }
  }

  private _resetFrameSample(): void {
    this._frameSample = null;
    this._measuredFps = Number.NaN;
  }

  public rawGetFrameMetrics(now = performance.now()): FrameMetrics | undefined {
    const module = this._module;
    const getter = module?._retrokit_get_video_frame_count;
    if (typeof getter !== 'function' && this.id !== 'ppsspp') return undefined;

    if (
      typeof getter !== 'function' ||
      this.isPausedInternal ||
      (typeof document !== 'undefined' && document.hidden)
    ) {
      this._resetFrameSample();
      return { fps: Number.NaN, source: 'libretro-core' };
    }

    const count = getter.call(module) >>> 0;
    const previous = this._frameSample;
    if (!previous || now < previous.time) {
      this._resetFrameSample();
      this._frameSample = { count, time: now };
    } else {
      const elapsedMs = now - previous.time;
      if (elapsedMs >= 400) {
        // Wasm i32 crosses the sign boundary and eventually wraps.
        const frames = (count - previous.count) >>> 0;
        const fps = (frames * 1000) / elapsedMs;
        this._measuredFps = fps <= 10000 ? fps : Number.NaN;
        this._frameSample = { count, time: now };
      }
    }
    return { fps: this._measuredFps, source: 'libretro-core' };
  }

  public override rawGetFps(): number {
    return this.rawGetFrameMetrics()?.fps ?? 60;
  }

  public override rawSetSpeed(ratio: number): void {
    const wantFf = ratio > 1.05;
    const wantSlow = ratio > 0 && ratio < 0.95;

    if (wantFf !== this._isFastForward) {
      this._isFastForward = wantFf;
      this._sendCommand('FAST_FORWARD');
    }
    if (wantSlow !== this._isSlowMotion) {
      this._isSlowMotion = wantSlow;
      this._sendCommand('SLOWMOTION');
    }
  }

  private _extractZipFirstEntryName(data: Uint8Array | null): string | null {
    if (!data || data.byteLength < 34) return null;
    // ZIP local file header signature: PK\x03\x04
    if (
      data[0] !== 0x50 ||
      data[1] !== 0x4b ||
      data[2] !== 0x03 ||
      data[3] !== 0x04
    ) {
      return null;
    }
    const nameLen = data[26] | (data[27] << 8);
    if (nameLen <= 0 || 30 + nameLen > data.byteLength) return null;
    try {
      return new TextDecoder().decode(data.subarray(30, 30 + nameLen));
    } catch (_) {
      return null;
    }
  }

  private async _instantiateCoreModule(): Promise<void> {
    const baseUrl = this.context?.assetBaseUrl || '';
    const coreScriptUrl = `${baseUrl.replace(/\/$/, '')}/${this.id}_libretro.js`;
    const corePath = `/home/web_user/retroarch/cores/${this.id}_libretro.core`;
    const cfgPath = '/home/web_user/retroarch/userdata/retroarch.cfg';

    if (this.context?.canvas && !this.context.canvas.id) {
      this.context.canvas.id = 'canvas';
    }

    const isDebug = !!this.context?.debug;
    const coreArgs = isDebug
      ? ['-v', '-c', cfgPath, this._romPath]
      : ['-c', cfgPath, this._romPath];

    const isWebGL2Needed = !!CoreRegistry.getCore(this.id)?.needsWebGL2;
    const ppssppAssets =
      this.id === 'ppsspp' ? await this._acquirePpssppAssets(baseUrl) : null;

    this._nativeRa?.close();
    const nativeConfig = this.context?.nativeLibretroAchievements;
    this._nativeRa = nativeConfig
      ? createNativeLibretroAchievements(nativeConfig, globalThis.location.href)
      : null;
    const nativeSession = this._nativeRa;
    const moduleOverrides: any = {
      canvas: this.context?.canvas,
      webglContextAttributes: {
        preserveDrawingBuffer: true,
        antialias: false,
        powerPreference: 'high-performance',
        majorVersion: isWebGL2Needed ? 2 : 1,
        minorVersion: 0,
      },
      noInitialRun: true,
      arguments: coreArgs,
      corePath,
      locateFile: (path: string, prefix: string) => {
        if (baseUrl) {
          return `${baseUrl.replace(/\/$/, '')}/${path}`;
        }
        return (prefix || '') + path;
      },
      ENV: {
        LIBRARY_PATH: corePath,
      },
      preRun: [
        (mod: any) => {
          const enableNative =
            nativeSession &&
            typeof mod._retrokit_ra_http_done === 'function' &&
            typeof mod._retrokit_ra_status === 'function' &&
            typeof mod._retrokit_ra_presence === 'function';
          if (enableNative) {
            mod.retrokitRaRequest = nativeSession.request;
            mod.retrokitRaEvent = this._recordNativeRaEvent.bind(this);
          }
          if (mod.ENV) {
            mod.ENV.LIBRARY_PATH = corePath;
          }
          if (mod.FS) {
            this._ensureDirectories(mod.FS, '/home');
            this._ensureDirectories(mod.FS, '/home/web_user');
            this._ensureDirectories(mod.FS, '/home/web_user/retroarch');
            this._ensureDirectories(mod.FS, '/home/web_user/retroarch/cores');
            this._ensureDirectories(
              mod.FS,
              '/home/web_user/retroarch/userdata',
            );
            this._ensureDirectories(
              mod.FS,
              '/home/web_user/retroarch/userdata/content',
            );
            this._ensureDirectories(
              mod.FS,
              '/home/web_user/retroarch/userdata/saves',
            );
            this._ensureDirectories(
              mod.FS,
              '/home/web_user/retroarch/userdata/states',
            );
            this._ensureDirectories(
              mod.FS,
              '/home/web_user/retroarch/userdata/system',
            );

            // Fake core file required by RetroArch Emscripten frontend
            try {
              mod.FS.writeFile(corePath, new Uint8Array());
            } catch (_) {}

            if (ppssppAssets) {
              this._injectPpssppAssets(mod.FS, ppssppAssets);
            }

            // Flush any BIOS files registered before module instantiation
            for (const [biosName, biosData] of this._pendingBios.entries()) {
              try {
                mod.FS.writeFile(
                  `/home/web_user/retroarch/userdata/system/${biosName}`,
                  biosData,
                );
                if (
                  this.id === 'flycast' ||
                  this.system === 'dc' ||
                  /^dc_/i.test(biosName)
                ) {
                  this._ensureDirectories(
                    mod.FS,
                    '/home/web_user/retroarch/userdata/system/dc',
                  );
                  mod.FS.writeFile(
                    `/home/web_user/retroarch/userdata/system/dc/${biosName}`,
                    biosData,
                  );
                }
                this.context?.onLog?.(
                  `[LibretroAdapter] Flushed queued BIOS: ${biosName} (${biosData.byteLength} bytes)`,
                  'info',
                );
              } catch (e) {
                console.warn(
                  '[LibretroAdapter] Failed to flush queued BIOS:',
                  biosName,
                  e,
                );
              }
            }

            // Use a known startup options path when the catalog promises
            // reload-only changes, rather than relying on a frontend default.
            const coreOptionsPath =
              '/home/web_user/retroarch/userdata/retroarch-core-options.cfg';
            const hasReloadOptions = LIBRETRO_CORE_OPTIONS[this.id]?.some(
              (option) => option.requiresReload,
            );

            // Optimized default retroarch.cfg
            const minimalCfg = [
              ...(hasReloadOptions
                ? [`core_options_path = "${coreOptionsPath}"`]
                : []),
              'video_driver = "gl"',
              'audio_driver = "rwebaudio"',
              'input_driver = "rwebinput"',
              'input_joypad_driver = "null"',
              'input_autodetect_enable = "false"',
              'video_vsync = "false"',
              'video_smooth = "false"',
              'video_threaded = "false"',
              'video_shared_context = "true"',
              'video_hard_sync = "false"',
              'video_frame_delay = "0"',
              'audio_latency = "64"',
              'audio_sync = "true"',
              'fastforward_ratio = "3.0"',
              'slowmotion_ratio = "3.0"',
              'savefile_directory = "/home/web_user/retroarch/userdata/saves"',
              'sort_savefiles_enable = "false"',
              'sort_savefiles_by_content_enable = "false"',
              'savefiles_in_content_dir = "false"',
              'autosave_interval = "5"',
              'savestate_directory = "/home/web_user/retroarch/userdata/states"',
              'sort_savestates_enable = "false"',
              'sort_savestates_by_content_enable = "false"',
              'savestates_in_content_dir = "false"',
              'state_slot = "0"',
              'system_directory = "/home/web_user/retroarch/userdata/system"',
              'content_directory = "/home/web_user/retroarch/userdata/content"',
              'rgui_browser_directory = "/home/web_user/retroarch/userdata/content"',
              ...buildRetroArchInputConfigLines(),
              ...(this.id === 'pcsx_rearmed' || this.id === 'mednafen_psx_hw'
                ? [
                    'input_libretro_device_p1 = "517"',
                    'input_libretro_device_p2 = "517"',
                    'input_libretro_device_p3 = "517"',
                    'input_libretro_device_p4 = "517"',
                  ]
                : []),
              'network_cmd_enable = "true"',
              'stdin_cmd_enable = "false"',
              'bundle_assets_extract_enable = "false"',
              ...(enableNative
                ? nativeSession.configLines
                : ['cheevos_enable = "false"']),
              '',
            ].join('\n');

            try {
              mod.FS.writeFile(cfgPath, minimalCfg);
            } catch (_) {}

            // Pre-seed retroarch-core-options.cfg with core defaults + any saved user options
            const effectiveOptions: Record<string, string> = {
              ...(this.id === 'flycast'
                ? {
                    reicast_boot_to_bios: 'disabled',
                    reicast_hle_bios: this._pendingBios.has('dc_boot.bin')
                      ? 'disabled'
                      : 'enabled',
                    reicast_threaded_rendering: 'disabled',
                    reicast_synchronous_rendering: 'disabled',
                    reicast_internal_resolution: '640x480',
                    reicast_mipmapping: 'disabled',
                    reicast_anisotropic_filtering: '1',
                    reicast_texupscale: 'disabled',
                    reicast_enable_rttb: 'disabled',
                    reicast_enable_purupuru: 'disabled',
                    reicast_alpha_sorting: 'per-strip (fast, least accurate)',
                    reicast_delay_frame_swapping: 'disabled',
                    reicast_frame_skipping: 'enabled',
                    reicast_framerate: 'normal',
                  }
                : {}),
              ...this._coreOptionsMap,
            };
            const optionEntries = Object.entries(effectiveOptions);
            if (optionEntries.length > 0) {
              const coreOptText = `${optionEntries.map(([k, v]) => `${k} = "${v}"`).join('\n')}\n`;
              for (const p of [
                coreOptionsPath,
                '/home/web_user/retroarch/userdata/config/retroarch-core-options.cfg',
              ]) {
                try {
                  mod.FS.writeFile(p, coreOptText);
                } catch (_) {}
              }
            }

            // Write ROM data into virtual FS
            if (this._romData) {
              try {
                mod.FS.writeFile(this._romPath, this._romData);
              } catch (e) {
                console.error(
                  '[LibretroAdapter] Error writing ROM to virtual FS:',
                  e,
                );
              }
            }

            // Write any companion files (.bin tracks for a .cue, multi-disc files)
            for (const extra of this._additionalFiles) {
              try {
                const cleanExtra = extra.name.replace(/^\/+/, '');
                const extraPath = `/home/web_user/retroarch/userdata/content/${cleanExtra}`;
                const parentDir = extraPath.substring(
                  0,
                  extraPath.lastIndexOf('/'),
                );
                this._ensureDirectories(mod.FS, parentDir);
                mod.FS.writeFile(extraPath, extra.data);
              } catch (e) {
                console.warn(
                  '[LibretroAdapter] Error writing companion file:',
                  extra.name,
                  e,
                );
              }
            }
          }
        },
      ],
      stdin: () => null,
      print: (text: string) => {
        if (isDebug) console.log(`[${this.id}]`, text);
        this.context?.onLog?.(text, 'info');
      },
      printErr: (text: string) => {
        if (isDebug) console.error(`[${this.id} Err]`, text);
        this.context?.onLog?.(text, 'error');
      },
    };

    // Dynamically import core ES module
    try {
      const moduleExport = await import(/* @vite-ignore */ coreScriptUrl);
      const factory =
        moduleExport.default || moduleExport[this.id] || moduleExport;
      if (typeof factory !== 'function') {
        throw new Error(
          `Core script at "${coreScriptUrl}" did not provide a callable factory function.`,
        );
      }
      const module = await factory(moduleOverrides);
      this._releaseSaveStateScratch();
      this._module = module;
      if (nativeSession && !this.ownsNativeAchievements()) {
        this.context?.onLog?.(
          'This core build does not expose native RetroAchievements.',
          'warn',
        );
      }
    } catch (err: any) {
      // If direct CDN import was attempted and failed due to CORS, attempt the local Vite proxy
      if (
        coreScriptUrl.startsWith('http') &&
        !coreScriptUrl.includes('/libretro-cores/')
      ) {
        const fallbackUrl = `/libretro-cores/${this.id}_libretro.js`;
        try {
          const fallbackExport = await import(/* @vite-ignore */ fallbackUrl);
          const fallbackFactory =
            fallbackExport.default || fallbackExport[this.id] || fallbackExport;
          if (typeof fallbackFactory === 'function') {
            moduleOverrides.locateFile = (path: string) =>
              `/libretro-cores/${path}`;
            const module = await fallbackFactory(moduleOverrides);
            this._releaseSaveStateScratch();
            this._module = module;
            return;
          }
        } catch (fallbackErr: any) {
          console.error(
            `[LibretroAdapter] Proxy fallback failed:`,
            fallbackErr,
          );
        }
      }
      const msg = `Failed to load WASM core from "${coreScriptUrl}": ${err?.message || err}`;
      console.error('[LibretroAdapter]', msg, err);
      this.context?.onLog?.(msg, 'error');
      throw new Error(msg);
    }
  }

  private async _acquirePpssppAssets(
    baseUrl: string,
  ): Promise<Record<string, Uint8Array>> {
    if (PPSSPP_ASSETS_CACHE) {
      return PPSSPP_ASSETS_CACHE;
    }

    const candidates = [
      baseUrl ? `${baseUrl.replace(/\/$/, '')}/ppsspp-assets.zip` : '',
      '/emulatorjs-cores/stable/data/cores/ppsspp-assets.zip',
      'https://cdn.emulatorjs.org/stable/data/cores/ppsspp-assets.zip',
    ].filter(Boolean);

    this.context?.onLog?.(
      '[LibretroAdapter] Downloading PPSSPP asset package...',
      'info',
    );

    let zipData: Uint8Array | null = null;
    for (const url of candidates) {
      try {
        const res = await fetch(url, { headers: this.context?.fetchHeaders });
        if (res.ok) {
          zipData = new Uint8Array(await res.arrayBuffer());
          break;
        }
      } catch (_) {}
    }

    if (!zipData) {
      throw new Error(
        `[LibretroAdapter] Failed to download PPSSPP assets from any candidate URL.`,
      );
    }

    this.context?.onLog?.(
      '[LibretroAdapter] Unpacking PPSSPP system assets (ZIP)...',
      'info',
    );
    const unpacked = await ArchiveExtractor.decompress(zipData, 'zip');
    PPSSPP_ASSETS_CACHE = unpacked;
    return unpacked;
  }

  private _injectPpssppAssets(
    fs: any,
    assets: Record<string, Uint8Array>,
  ): void {
    this._ensureDirectories(fs, '/PPSSPP');
    this._ensureDirectories(
      fs,
      '/home/web_user/retroarch/userdata/system/PPSSPP',
    );

    for (const [relativePath, data] of Object.entries(assets)) {
      const cleanRel = relativePath
        .replace(/\\/g, '/')
        .replace(/^\.?\/?ppsspp\//i, '');
      if (!cleanRel) continue;

      if (cleanRel.endsWith('/') || relativePath.endsWith('/')) {
        const dirRel = cleanRel.replace(/\/$/, '');
        if (dirRel) {
          this._ensureDirectories(fs, `/PPSSPP/${dirRel}`);
          this._ensureDirectories(
            fs,
            `/home/web_user/retroarch/userdata/system/PPSSPP/${dirRel}`,
          );
        }
        continue;
      }

      const target1 = `/PPSSPP/${cleanRel}`;
      const target2 = `/home/web_user/retroarch/userdata/system/PPSSPP/${cleanRel}`;
      this._ensureDirectories(
        fs,
        target1.substring(0, target1.lastIndexOf('/')),
      );
      this._ensureDirectories(
        fs,
        target2.substring(0, target2.lastIndexOf('/')),
      );

      try {
        fs.writeFile(target1, data);
        fs.writeFile(target2, data);
      } catch (_) {}
    }
  }

  private _findStateFiles(fs: any): { path: string; data: Uint8Array }[] {
    const results: { path: string; data: Uint8Array }[] = [];
    const visited = new Set<string>();

    const walk = (dir: string) => {
      if (visited.has(dir)) return;
      visited.add(dir);
      try {
        if (!fs.analyzePath(dir).exists) return;
        const entries = fs
          .readdir(dir)
          .filter((e: string) => e !== '.' && e !== '..');
        for (const entry of entries) {
          const fullPath = dir === '/' ? `/${entry}` : `${dir}/${entry}`;
          try {
            const stat = fs.stat(fullPath);
            const isDir = fs.isDir
              ? fs.isDir(stat.mode)
              : (stat.mode & 0x4000) !== 0;
            if (isDir) {
              if (fullPath !== '/dev' && fullPath !== '/proc') {
                walk(fullPath);
              }
            } else {
              if (entry.includes('.state') || entry.endsWith('.state')) {
                const data = fs.readFile(fullPath);
                if (data && data.length > 0) {
                  results.push({ path: fullPath, data: new Uint8Array(data) });
                }
              }
            }
          } catch (_) {}
        }
      } catch (_) {}
    };

    walk('/home/web_user/retroarch');
    return results;
  }

  private _ensureDirectories(fs: any, path: string): void {
    const parts = path.split('/').filter(Boolean);
    let curr = '';
    for (const part of parts) {
      curr += `/${part}`;
      try {
        if (!fs.analyzePath(curr).exists) {
          fs.mkdir(curr);
        }
      } catch (_) {}
    }
  }

  private _parseCoreOptionsString(raw: string): CoreOptionDefinition[] {
    const results: CoreOptionDefinition[] = [];
    const lines = raw.split('\n');

    for (const line of lines) {
      if (!line.trim()) continue;
      const parts = line.split(/;\s*/);
      if (parts.length < 2) continue;

      const [key, curr] = parts[0].split('|');
      const choices = parts[1]
        .split('|')
        .map((c) => ({ value: c.trim(), label: c.trim() }));

      if (key) {
        results.push({
          id: key.trim(),
          label: key
            .trim()
            .replace(/^[^_]+_/, '')
            .replace(/_/g, ' '),
          type: 'enum',
          choices,
          defaultValue: choices[0]?.value || '',
          currentValue: curr?.trim() || choices[0]?.value || '',
        });
      }
    }
    return results;
  }
}
