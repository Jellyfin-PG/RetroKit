import type {
  CoreCapabilities,
  CoreOptionDefinition,
  FrameMetrics,
  GameLoadOptions,
  StandaloneAchievementActivity,
  StandaloneLeaderboardEvents,
} from '../core/types';
import { hashPs2Game } from '../utils/ps2GameHash';
import { BaseCoreBridge } from './BaseCoreBridge';
import type { AdapterContext } from './ICoreAdapter';
import { PlayDiscImageDevice } from './PlayDiscImageDevice';

// rcheevos flattens the EE's 32 MiB RAM and 16 KiB scratchpad into this range.
const PS2_ACHIEVEMENT_SCRATCHPAD = 0x02000000;
const PS2_ACHIEVEMENT_MEMORY_END = PS2_ACHIEVEMENT_SCRATCHPAD + 0x4000;

interface KeyMapInfo {
  code: string;
  key: string;
  keyCode: number;
}

/**
 * PlayAdapter handles the Play! PS2 WebAssembly core.
 * Features chunked DiscImageDevice streaming, multithreaded workers,
 * dual analog sticks, and /work/mc0 memory card synchronization.
 */
export class PlayAdapter extends BaseCoreBridge {
  public readonly id = 'play';
  public readonly name = 'PlayStation 2 (Play!)';
  public readonly system = 'ps2';
  public readonly capabilities: CoreCapabilities = {
    saveStates: false,
    pause: false,
    sram: true,
    cheats: false,
    coreOptions: true,
    multiDisc: false,
    shaders: false,
    rewind: false,
    variableSpeed: false,
    maxPlayers: 2,
    pointer: false,
  };

  private _playModule: any = null;
  private _romBlob: Blob | null = null;
  private _stateBusy = false;
  private _restrictedSession = false;
  private _frameSample?: { time: number; frames?: number; vblanks?: number };
  private _bootFileName: string | null = null;
  private _discDevice: PlayDiscImageDevice | null = null;
  private _mcMemory = new Map<string, Uint8Array>();

  private readonly PS2_KEY_MAP: Record<number, KeyMapInfo> = {
    0: { code: 'KeyZ', key: 'z', keyCode: 90 }, // CROSS
    8: { code: 'KeyX', key: 'x', keyCode: 88 }, // CIRCLE
    1: { code: 'KeyA', key: 'a', keyCode: 65 }, // SQUARE
    9: { code: 'KeyS', key: 's', keyCode: 83 }, // TRIANGLE
    2: { code: 'Backspace', key: 'Backspace', keyCode: 8 }, // SELECT
    3: { code: 'Enter', key: 'Enter', keyCode: 13 }, // START
    4: { code: 'ArrowUp', key: 'ArrowUp', keyCode: 38 }, // UP
    5: { code: 'ArrowDown', key: 'ArrowDown', keyCode: 40 }, // DOWN
    6: { code: 'ArrowLeft', key: 'ArrowLeft', keyCode: 37 }, // LEFT
    7: { code: 'ArrowRight', key: 'ArrowRight', keyCode: 39 }, // RIGHT
    10: { code: 'Key1', key: '1', keyCode: 49 }, // L1
    12: { code: 'Key2', key: '2', keyCode: 50 }, // L2
    14: { code: 'Key3', key: '3', keyCode: 51 }, // L3
    11: { code: 'Key8', key: '8', keyCode: 56 }, // R1
    13: { code: 'Key9', key: '9', keyCode: 57 }, // R2
    15: { code: 'Key0', key: '0', keyCode: 48 }, // R3
    16: { code: 'KeyH', key: 'h', keyCode: 72 }, // L_STICK_RIGHT
    17: { code: 'KeyF', key: 'f', keyCode: 70 }, // L_STICK_LEFT
    18: { code: 'KeyG', key: 'g', keyCode: 71 }, // L_STICK_DOWN
    19: { code: 'KeyT', key: 't', keyCode: 84 }, // L_STICK_UP
    20: { code: 'KeyL', key: 'l', keyCode: 76 }, // R_STICK_RIGHT
    21: { code: 'KeyJ', key: 'j', keyCode: 74 }, // R_STICK_LEFT
    22: { code: 'KeyK', key: 'k', keyCode: 75 }, // R_STICK_DOWN
    23: { code: 'KeyI', key: 'i', keyCode: 73 }, // R_STICK_UP
  };

  public getRomBlob(): Blob | null {
    return this._romBlob;
  }

  public async init(context: AdapterContext): Promise<void> {
    await super.init(context);
  }

  public async loadGame(
    rom: ArrayBuffer | Blob | string | Uint8Array,
    options?: GameLoadOptions,
  ): Promise<void> {
    const fileName = options?.fileName || 'game.iso';
    const restricted = options?.standaloneRestrictedSession === true;
    if (restricted && !/\.iso$/i.test(fileName))
      throw new Error('A restricted Play! session requires a PS2 ISO.');
    if (this._restrictedSession && !restricted)
      throw new Error(
        'Start a new Play! runtime to leave a restricted session.',
      );
    await this.stopAchievementTracking();
    this._bootFileName = null;

    if (typeof rom === 'string') {
      const resp = await fetch(rom, { headers: this.context?.fetchHeaders });
      if (!resp.ok) {
        throw new Error(`[PlayAdapter] Failed to fetch PS2 ROM from ${rom}`);
      }
      this._romBlob = await resp.blob();
    } else if (rom instanceof Blob) {
      this._romBlob = rom;
    } else if (rom instanceof Uint8Array) {
      const bytes =
        rom.byteOffset === 0 &&
        rom.byteLength === rom.buffer.byteLength &&
        rom.buffer instanceof ArrayBuffer
          ? rom.buffer
          : (rom.slice().buffer as ArrayBuffer);
      this._romBlob = new Blob([bytes]);
    } else {
      this._romBlob = new Blob([rom]);
    }

    await this._instantiatePlayRuntime();

    if (!this._playModule) {
      throw new Error('[PlayAdapter] Play! runtime failed to initialize.');
    }

    if (typeof window !== 'undefined') {
      (window as any).PlayModule = this._playModule;
      (window as any).Module = this._playModule;
    }

    this._discDevice = new PlayDiscImageDevice(this._playModule);
    this._playModule.discImageDevice = this._discDevice;

    // Two-phase VM init required by Play! WebAssembly (GS pthread + EE mailbox)
    if (typeof this._playModule.ccall === 'function') {
      try {
        this._playModule.ccall('initVm', '', [], []);
      } catch (_) {}
    } else if (typeof this._playModule._initVm === 'function') {
      try {
        this._playModule._initVm();
      } catch (_) {}
    }

    if (typeof this._playModule.getVmInitState === 'function') {
      const t0 = Date.now();
      for (;;) {
        const st = this._playModule.getVmInitState();
        if (st === 2) break;
        if (st === 1 && typeof this._playModule.ccall === 'function') {
          try {
            this._playModule.ccall('initVmPhase2', '', [], []);
          } catch (_) {}
          continue;
        }
        if (Date.now() - t0 > 60000) {
          console.error('[PlayAdapter] Play! VM init timeout');
          break;
        }
        await new Promise((r) => setTimeout(r, 10));
      }
    }

    if (restricted && !this._restrictedSession) {
      if (this._playModule.retrokitRestrictSession?.() !== true)
        throw new Error(
          'This Play! runtime cannot enforce pre-boot restrictions.',
        );
      this._restrictedSession = true;
      this._frameLimit = true;
    }
    if (options?.initialSram && !(await this.rawSetSram(options.initialSram))) {
      throw new Error('Could not restore the Play! memory card before boot.');
    }

    if (fileName.toLowerCase().endsWith('.elf')) {
      const bytes = new Uint8Array(await this._romBlob.arrayBuffer());
      this._playModule.FS.writeFile(fileName, bytes);
    } else {
      await this._discDevice.setFile(this._romBlob);
    }
    this._bootFileName = fileName;
    this._bootGame();
    this.start();
  }

  private _bootGame(): void {
    const mod = this._playModule;
    const fileName = this._bootFileName;
    if (!mod || !fileName) throw new Error('No PS2 game is loaded.');
    if (fileName.toLowerCase().endsWith('.elf')) {
      mod.bootElf(fileName);
    } else if (typeof mod.bootDiscImage === 'function') {
      mod.bootDiscImage(fileName);
    } else {
      mod._bootDiscImage(fileName);
    }
  }

  public override async restart(): Promise<void> {
    await this.stopAchievementTracking();
    this._playModule?.retrokitResetInput?.();
    this._bootGame();
    this.start();
  }

  public override start(): void {
    super.start();
    this._readFrameSample(performance.now());
    if (
      this._playModule &&
      typeof this._playModule.resumeMainLoop === 'function'
    ) {
      try {
        this._playModule.resumeMainLoop();
      } catch (_) {}
    }
  }

  public override pause(): void {
    super.pause();
    if (
      this._playModule &&
      typeof this._playModule.pauseMainLoop === 'function'
    ) {
      try {
        this._playModule.pauseMainLoop();
      } catch (_) {}
    }
  }

  public override resume(): void {
    super.resume();
    this._readFrameSample(performance.now());
    if (
      this._playModule &&
      typeof this._playModule.resumeMainLoop === 'function'
    ) {
      try {
        this._playModule.resumeMainLoop();
      } catch (_) {}
    }
  }

  public override async stop(): Promise<void> {
    this._playModule?.retrokitResetInput?.();
    await super.stop();
    if (
      this._playModule &&
      typeof this._playModule.pauseMainLoop === 'function'
    ) {
      try {
        this._playModule.pauseMainLoop();
      } catch (_) {}
    }
  }

  public override async destroy(): Promise<void> {
    await this.stopAchievementTracking();
    await super.destroy();
    if (this.context?.canvas && this.context.canvas.id === 'outputCanvas') {
      this.context.canvas.id = 'retrokit-canvas';
    }
    if (this._playModule) {
      if (typeof this._playModule.pauseMainLoop === 'function') {
        try {
          this._playModule.pauseMainLoop();
        } catch (_) {}
      }
      if (typeof this._playModule.abort === 'function') {
        try {
          this._playModule.abort();
        } catch (_) {}
      }
      this._playModule = null;
      this._restrictedSession = false;
      this.capabilities.pause = false;
      this.capabilities.saveStates = false;
    }
    this._discDevice?.dispose();
    this._discDevice = null;
    this._romBlob = null;
    this._bootFileName = null;
    this._mcMemory.clear();
  }

  private _readFrameSample(time: number) {
    const core = this._playModule;
    const sample = {
      time,
      frames: (core?._retrokit_get_video_frame_count?.() ??
        core?.getTotalFrames?.()) as number | undefined,
      vblanks: core?.getVblanks?.() as number | undefined,
    };
    this._frameSample = sample;
    return sample;
  }

  public rawGetFrameMetrics(now = performance.now()): FrameMetrics {
    const before = this._frameSample;
    if (before && now <= before.time) return { fps: Number.NaN };
    const after = this._readFrameSample(now);
    const rate = (a?: number, b?: number) => {
      if (
        !before ||
        a === undefined ||
        b === undefined ||
        !Number.isInteger(a) ||
        !Number.isInteger(b)
      ) {
        return undefined;
      }
      // The GS export is signed; the underlying counter is uint32.
      const count = (b - a) >>> 0;
      return count < 0x80000000
        ? (count * 1000) / (now - before.time)
        : undefined;
    };
    const target = this._playModule?.getCrtFrameRate?.();
    return {
      fps: rate(before?.frames, after.frames) ?? Number.NaN,
      vblanksPerSecond: rate(before?.vblanks, after.vblanks),
      targetVblanksPerSecond:
        Number.isFinite(target) && target > 0 ? target : undefined,
    };
  }

  public override rawGetFps(): number {
    return this.rawGetFrameMetrics().fps;
  }

  // --- Memory Cards (mc0 / mc1) ---
  private _getMemoryCardPath(slot: 0 | 1): string {
    const mod = this._playModule;
    const configured = mod?.retrokitGetMemoryCardPath?.(slot);
    if (configured) return configured;
    const native = '/home/web_user/.local/share/Play Data Files/vfs';
    return mod?.FS?.analyzePath(native).exists
      ? `${native}/mc${slot}`
      : `/work/mc${slot}`;
  }

  public override async rawGetSram(): Promise<Record<
    string,
    Uint8Array
  > | null> {
    if (!this._playModule || !this._playModule.FS) return null;

    const fs = this._playModule.FS;
    const result = new Map<string, Uint8Array>();
    const visit = (directory: string, relative: string) => {
      if (!fs.analyzePath(directory).exists) return;
      for (const name of fs.readdir(directory) as string[]) {
        if (name === '.' || name === '..') continue;
        const path = `${directory}/${name}`;
        const key = `${relative}${name}`;
        const mode = fs.lstat(path).mode;
        if (fs.isDir(mode)) visit(path, `${key}/`);
        else if (fs.isFile(mode))
          // Emscripten binary reads already return a newly allocated copy.
          result.set(key, fs.readFile(path, { encoding: 'binary' }));
      }
    };
    try {
      visit(this._getMemoryCardPath(0), '');
      visit(this._getMemoryCardPath(1), 'mc1/');
      return result.size ? Object.fromEntries(result) : null;
    } catch (error) {
      this.context?.onLog?.(String(error), 'warn');
      return null;
    }
  }

  public override async rawSetSram(
    data: Uint8Array | Record<string, Uint8Array>,
  ): Promise<boolean> {
    if (!this._playModule?.FS || data instanceof Uint8Array) return false;
    const fs = this._playModule.FS;
    const entries = Object.entries(data);
    if (
      entries.some(
        ([name, bytes]) =>
          !(bytes instanceof Uint8Array) ||
          /[\\:]/.test(name) ||
          Array.from(name).some((char) => char.charCodeAt(0) < 32) ||
          name
            .split('/')
            .some((part) => !part || part === '.' || part === '..'),
      )
    )
      return false;

    try {
      for (const [name, bytes] of entries) {
        const slot = name.startsWith('mc1/') ? 1 : 0;
        const path = `${this._getMemoryCardPath(slot)}/${slot ? name.slice(4) : name}`;
        fs.mkdirTree(path.slice(0, path.lastIndexOf('/')));
        fs.writeFile(path, bytes);
      }
      return true;
    } catch (error) {
      this.context?.onLog?.(String(error), 'warn');
      return false;
    }
  }

  public override async rawFlushSram(): Promise<void> {
    const sram = await this.rawGetSram();
    if (sram && this.context?.onSramDirty) {
      this.context.onSramDirty(sram);
    }
  }

  public override getSramPath(): string {
    return this._getMemoryCardPath(0);
  }

  // --- Core Options ---
  private _frameLimit = true;

  public override rawGetOptions(): CoreOptionDefinition[] {
    return [
      {
        id: 'frameLimiter',
        label: 'Frame limiter',
        type: 'boolean',
        choices: [
          { value: 'true', label: 'On' },
          { value: 'false', label: 'Off' },
        ],
        defaultValue: 'true',
        currentValue: this._frameLimit ? 'true' : 'false',
      },
    ];
  }

  public override rawSetOption(key: string, value: string): void {
    if (key !== 'frameLimiter' || (value !== 'true' && value !== 'false'))
      return;
    if (this._restrictedSession && value === 'false') return;
    this._frameLimit = value === 'true';
    this._playModule?.setFrameLimit?.(this._frameLimit ? 1 : 0);
  }

  public supportsLiveAchievements(): boolean {
    const mod = this._playModule;
    return (
      typeof mod?.retrokitClearAchievements === 'function' &&
      typeof mod.retrokitAddAchievement === 'function' &&
      typeof mod.retrokitEnableAchievements === 'function' &&
      typeof mod.retrokitTakeAchievementUnlocks === 'function'
    );
  }

  public async configureAchievementRules(
    rules: readonly { id: number; memAddr: string }[],
    {
      leaderboards = [],
      richPresence = '',
    }: StandaloneAchievementActivity = {},
  ): Promise<boolean> {
    const mod = this._playModule;
    if (!this.supportsLiveAchievements() || this._stateBusy) return false;
    try {
      mod.retrokitClearAchievements();
      if (
        (!rules.length && !leaderboards.length && !richPresence) ||
        rules.length > 2048 ||
        leaderboards.length > 256 ||
        (richPresence &&
          (richPresence.length > 131072 || richPresence.includes('\0')))
      )
        return false;
      for (const { id, memAddr } of rules) {
        if (
          !Number.isSafeInteger(id) ||
          id <= 0 ||
          id > 0xffffffff ||
          typeof memAddr !== 'string' ||
          !memAddr.length ||
          memAddr.includes('\0') ||
          !mod.retrokitAddAchievement(id, memAddr)
        ) {
          mod.retrokitClearAchievements();
          return false;
        }
      }
      for (const { id, memAddr } of leaderboards) {
        if (
          !Number.isSafeInteger(id) ||
          id <= 0 ||
          id > 0xffffffff ||
          typeof memAddr !== 'string' ||
          !memAddr.length ||
          memAddr.length > 32768 ||
          memAddr.includes('\0') ||
          mod.retrokitAddLeaderboard?.(id, memAddr) !== true
        ) {
          mod.retrokitClearAchievements();
          return false;
        }
      }
      if (
        richPresence &&
        mod.retrokitSetRichPresence?.(richPresence) !== true
      ) {
        mod.retrokitClearAchievements();
        return false;
      }
      mod.retrokitEnableAchievements();
      return true;
    } catch {
      await this.stopAchievementTracking();
      return false;
    }
  }

  public async getRichPresence(): Promise<string | null> {
    try {
      const value = this._playModule?.retrokitGetRichPresence?.();
      return typeof value === 'string' ? value : null;
    } catch {
      return null;
    }
  }

  public async drainLeaderboardEvents(): Promise<StandaloneLeaderboardEvents | null> {
    try {
      const result = this._playModule?.retrokitTakeLeaderboardEvents?.();
      if (
        !result ||
        typeof result.overflow !== 'boolean' ||
        !Array.isArray(result.events) ||
        result.events.length > 1024 ||
        (result.overflow && result.events.length)
      )
        return null;
      if (
        result.events.some(
          (event: StandaloneLeaderboardEvents['events'][number]) =>
            !event ||
            !Number.isSafeInteger(event.id) ||
            event.id <= 0 ||
            event.id > 0xffffffff ||
            ![0, 1, 2].includes(event.type) ||
            !Number.isInteger(event.value) ||
            event.value < -2147483648 ||
            event.value > 2147483647,
        )
      )
        return null;
      return result;
    } catch {
      return null;
    }
  }

  public async drainAchievementUnlocks(): Promise<number[]> {
    try {
      const ids = this._playModule?.retrokitTakeAchievementUnlocks?.();
      return Array.isArray(ids)
        ? ids.filter(
            (id) => Number.isSafeInteger(id) && id > 0 && id <= 0xffffffff,
          )
        : [];
    } catch {
      return [];
    }
  }

  public async stopAchievementTracking(): Promise<void> {
    try {
      this._playModule?.retrokitClearAchievements?.();
    } catch {}
  }

  public async identifyAchievementMedia(): Promise<string | null> {
    const blob = this._romBlob;
    if (
      !blob ||
      !this._bootFileName ||
      this._bootFileName.toLowerCase().endsWith('.elf')
    ) {
      return null;
    }
    try {
      const identity = await hashPs2Game(blob);
      return this._romBlob === blob && this._bootFileName ? identity : null;
    } catch {
      return null;
    }
  }

  public readAchievementMemory(
    address: number,
    length: number,
  ): Uint8Array | null {
    if (
      !Number.isSafeInteger(address) ||
      !Number.isSafeInteger(length) ||
      address < 0 ||
      length <= 0 ||
      length > PS2_ACHIEVEMENT_MEMORY_END - address
    ) {
      return null;
    }
    const mainLength = Math.max(
      0,
      Math.min(length, PS2_ACHIEVEMENT_SCRATCHPAD - address),
    );
    const main = mainLength ? this.rawReadMemory(address, mainLength) : null;
    if (mainLength && !main) return null;
    if (mainLength === length) return main;

    const mod = this._playModule;
    const ptr = mod?.retrokitGetScratchpadPointer?.();
    const memory = mod?.wasmMemory?.buffer ?? mod?.HEAPU8?.buffer;
    const scratchOffset = Math.max(0, address - PS2_ACHIEVEMENT_SCRATCHPAD);
    const scratchLength = length - mainLength;
    if (
      !ptr ||
      !memory ||
      ptr + scratchOffset + scratchLength > memory.byteLength
    )
      return null;

    const scratch = new Uint8Array(memory, ptr + scratchOffset, scratchLength);
    if (!main) return scratch.slice();
    const result = new Uint8Array(length);
    result.set(main);
    result.set(scratch, mainLength);
    return result;
  }

  public override rawGetMemorySize(): number {
    return this._playModule?.retrokitGetRamSize?.() ?? 0;
  }

  public override rawReadMemory(
    address: number,
    length: number,
  ): Uint8Array | null {
    const mod = this._playModule;
    const ptr = mod?.retrokitGetRamPointer?.();
    const size = this.rawGetMemorySize();
    if (
      !ptr ||
      !Number.isSafeInteger(address) ||
      !Number.isSafeInteger(length) ||
      address < 0 ||
      length < 0 ||
      address > size ||
      length > size - address
    )
      return null;
    // Fetch a fresh view every time; PS2WEB grows its shared Wasm memory.
    const memory = mod.wasmMemory?.buffer ?? mod.HEAPU8?.buffer;
    if (!memory || ptr + address + length > memory.byteLength) return null;
    return new Uint8Array(memory, ptr + address, length).slice();
  }

  public override async rawSaveState(): Promise<Uint8Array | null> {
    const result = await this._transferState();
    return result instanceof Uint8Array ? result : null;
  }

  public override async rawLoadState(data: Uint8Array): Promise<boolean> {
    if (this._restrictedSession) return false;
    return (await this._transferState(data)) === true;
  }

  private async _transferState(
    data?: Uint8Array,
  ): Promise<Uint8Array | boolean | null> {
    const mod = this._playModule;
    if (!mod || !this.capabilities.saveStates || this._stateBusy) return null;

    const path = '/work/retrokit-state.tmp';
    this._stateBusy = true;
    let pending = false;
    try {
      if (data) mod.FS.writeFile(path, data);
      if (!mod.retrokitBeginState(path, data !== undefined)) return null;
      pending = true;
      while (this._playModule === mod) {
        const status = mod.retrokitPollState();
        if (status !== 0) {
          pending = false;
          if (status !== 1) return null;
          return data ? true : mod.FS.readFile(path);
        }
        await new Promise<void>((resolve) => setTimeout(resolve, 16));
      }
      return null;
    } catch (error) {
      this.context?.onLog?.(`Play! save state: ${String(error)}`, 'error');
      return null;
    } finally {
      // Don't unlink the file underneath an in-flight VM task.
      if (!pending) {
        try {
          mod.FS.unlink(path);
        } catch {
          // The native operation may have failed before creating the file.
        }
      }
      this._stateBusy = false;
    }
  }

  public override rawSendButton(
    player: number,
    buttonId: number,
    pressed: boolean,
  ): void {
    if (this._playModule?.retrokitSetButton) {
      this._playModule.retrokitSetButton(player, buttonId, pressed);
      return;
    }
    if (player !== 0) return;
    if (this._playModule?.sendGamepadButton) {
      this._playModule.sendGamepadButton(buttonId, pressed);
      return;
    }

    const key = this.PS2_KEY_MAP[buttonId];
    if (key) {
      this._simulateCanvasKey(key, pressed);
    }
  }

  public override rawSendAxis(
    player: number,
    axisId: number,
    value: number,
  ): void {
    if (this._playModule?.retrokitSetAxis && Number.isFinite(value)) {
      const axis = Math.max(-1, Math.min(1, value));
      this._playModule.retrokitSetAxis(
        player,
        axisId,
        Math.round(axis * (axis < 0 ? 32768 : 32767)),
      );
      return;
    }
    if (player !== 0) return;
    if (this._playModule?.sendGamepadAxis) {
      this._playModule.sendGamepadAxis(axisId, value);
      return;
    }

    const deadzone = 0.2;
    if (axisId === 0) {
      this._simulateCanvasKey(this.PS2_KEY_MAP[16], value > deadzone);
      this._simulateCanvasKey(this.PS2_KEY_MAP[17], value < -deadzone);
    } else if (axisId === 1) {
      this._simulateCanvasKey(this.PS2_KEY_MAP[18], value > deadzone);
      this._simulateCanvasKey(this.PS2_KEY_MAP[19], value < -deadzone);
    } else if (axisId === 2) {
      this._simulateCanvasKey(this.PS2_KEY_MAP[20], value > deadzone);
      this._simulateCanvasKey(this.PS2_KEY_MAP[21], value < -deadzone);
    } else if (axisId === 3) {
      this._simulateCanvasKey(this.PS2_KEY_MAP[22], value > deadzone);
      this._simulateCanvasKey(this.PS2_KEY_MAP[23], value < -deadzone);
    }
  }

  private _simulateCanvasKey(info: KeyMapInfo, pressed: boolean): void {
    const canvas = this.context?.canvas;
    if (!canvas) return;

    const eventType = pressed ? 'keydown' : 'keyup';
    const evt = new KeyboardEvent(eventType, {
      code: info.code,
      key: info.key,
      keyCode: info.keyCode,
      which: info.keyCode,
      charCode: info.keyCode,
      bubbles: false,
      cancelable: true,
    });

    try {
      Object.defineProperty(evt, 'code', {
        get: () => info.code,
        configurable: true,
      });
      Object.defineProperty(evt, 'keyCode', {
        get: () => info.keyCode,
        configurable: true,
      });
      Object.defineProperty(evt, 'which', {
        get: () => info.keyCode,
        configurable: true,
      });
    } catch (_) {}

    (evt as any)._isRetroKitSynthetic = true;
    canvas.dispatchEvent(evt);
  }

  private async _instantiatePlayRuntime(): Promise<void> {
    const configured = this.context?.assetBaseUrl;
    const baseUrl =
      configured && configured !== '/cores' ? configured : '/standalone/play';
    const runtimeBase = new URL(
      `${baseUrl.replace(/\/$/, '')}/`,
      document.baseURI,
    );
    const playJsUrl = new URL('Play.js', runtimeBase).href;

    // Play! WebAssembly core hardcodes #outputCanvas as its WebGL2 rendering target at 640x448
    if (this.context?.canvas) {
      this.context.canvas.id = 'outputCanvas';
      this.context.canvas.width = 640;
      this.context.canvas.height = 448;
    }

    const moduleOverrides: any = {
      canvas: this.context?.canvas,
      mainScriptUrlOrBlob: playJsUrl,
      locateFile: (path: string) => new URL(path, runtimeBase).href,
      preRun: [
        (mod: any) => {
          if (mod.FS) {
            try {
              mod.FS.mkdir('/work');
            } catch (_) {}
            try {
              mod.FS.mkdir('/work/mc0');
            } catch (_) {}
          }
        },
      ],
      print: (text: string) => {
        if (this.context?.debug) console.log('[Play!]', text);
        this.context?.onLog?.(text, 'info');
      },
      printErr: (text: string) => {
        if (this.context?.debug) console.error('[Play! Err]', text);
        this.context?.onLog?.(text, 'error');
      },
    };

    try {
      const moduleExport = await import(/* @vite-ignore */ playJsUrl);
      const factory = moduleExport.default || moduleExport.Play || moduleExport;
      const mod = await factory(moduleOverrides);
      try {
        mod.FS.mkdir('/work');
      } catch (_) {}
      this._playModule = mod;
      this.capabilities.pause =
        typeof mod.pauseMainLoop === 'function' &&
        typeof mod.resumeMainLoop === 'function';
      this.capabilities.coreOptions = typeof mod.setFrameLimit === 'function';
      mod.setFrameLimit?.(this._frameLimit ? 1 : 0);
      this.capabilities.saveStates =
        typeof mod.retrokitBeginState === 'function' &&
        typeof mod.retrokitPollState === 'function';
    } catch (err: any) {
      const msg = `Failed to load Play! PS2 runtime from "${playJsUrl}": ${err?.message || err}`;
      console.error('[PlayAdapter]', msg, err);
      this.context?.onLog?.(msg, 'error');
      throw new Error(msg);
    }
  }
}
