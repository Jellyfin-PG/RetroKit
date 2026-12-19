import type {
  CoreCapabilities,
  GameLoadOptions,
  StandaloneAchievementActivity,
  StandaloneLeaderboardEvents,
} from '../core/types';
import { BaseCoreBridge } from './BaseCoreBridge';

const BUTTONS = [
  'B',
  'Y',
  null,
  'Start',
  'DU',
  'DD',
  'DL',
  'DR',
  'A',
  'X',
  'L',
  'R',
  null,
  'Z',
] as const;

type CardFiles = Record<string, Uint8Array>;

interface GameCubeRuntime {
  loadGame(
    file: Blob,
    options: { name: string; gameId: string },
  ): Promise<void>;
  restrictSession?(): Promise<boolean>;
  stop(): Promise<void>;
  destroy(): Promise<void>;
  exportState(): Promise<Uint8Array | null>;
  importState(data: Uint8Array): Promise<boolean>;
  exportCards(): Promise<CardFiles>;
  importCards(data: CardFiles): Promise<unknown>;
  flushCards(): Promise<unknown>;
  readMemory(offset: number, length: number): Promise<Uint8Array | null>;
  getMemorySize(): Promise<number>;
  identifyAchievementMedia?(): Promise<string | null>;
  configureAchievementRules?(
    rules: readonly { id: number; memAddr: string }[],
    activity?: StandaloneAchievementActivity,
  ): Promise<boolean>;
  getRichPresence?(): Promise<string | null>;
  drainLeaderboardEvents?(): Promise<StandaloneLeaderboardEvents | null>;
  drainAchievementUnlocks?(): Promise<number[]>;
  stopAchievementTracking?(): Promise<void>;
  setButton(name: string, pressed: boolean): boolean;
  setAxis(axis: number, value: number): boolean;
  clearInput(): void;
  getFps(): number;
  setSpeed(ratio: number): void;
  unlockAudio(event?: Event): unknown;
}

export const GAMECUBE_CAPABILITIES: CoreCapabilities = {
  saveStates: true,
  pause: false,
  sram: true,
  cheats: false,
  coreOptions: false,
  multiDisc: false,
  shaders: false,
  rewind: false,
  variableSpeed: true,
  maxPlayers: 1,
  pointer: false,
};

/** Adapts the standalone GameCube runtime, not the Libretro ABI. */
export class GameCubeAdapter extends BaseCoreBridge {
  public readonly id = 'dolphin';
  public readonly name = 'Dolphin (GameCube WebGPU)';
  public readonly system = 'gamecube';
  public readonly capabilities = { ...GAMECUBE_CAPABILITIES };
  private runtime: GameCubeRuntime | null = null;
  private cardRevision = 0;
  private restrictedSession = false;
  private game: { file: Blob; name: string; gameId: string } | null = null;

  private readonly onAudioGesture = (event: Event) => {
    this.runtime?.unlockAudio(event);
  };

  private async getRuntime(): Promise<GameCubeRuntime> {
    if (this.runtime) return this.runtime;
    if (!this.context) throw new Error('GameCube adapter is not initialized.');
    const configured = this.context.assetBaseUrl;
    const base =
      configured && configured !== '/cores'
        ? configured
        : '/standalone/gamecube';
    const url = new URL(
      `${base.replace(/\/$/, '')}/web/retrokit-gamecube.js`,
      document.baseURI,
    );
    if (url.origin !== location.origin)
      throw new Error(
        'Host the GameCube runtime on the page origin for its workers.',
      );
    const { createGameCube } = await import(/* @vite-ignore */ url.href);
    const runtime: GameCubeRuntime = await createGameCube({
      canvas: this.context.canvas,
      onEvent: (event: {
        t?: string;
        s?: string;
        kind?: string;
        text?: string;
      }) => {
        if (event.t === 'card-saved') this.cardRevision++;
        if (event.t === 'fatal')
          this.context?.onLog?.(event.s ?? 'Dolphin worker failed.', 'error');
        else if (event.t === 'card-error')
          this.context?.onLog?.(
            event.s ?? 'GameCube memory card error.',
            'warn',
          );
        else if (event.t === 'notify' && event.kind === 'error')
          this.context?.onLog?.(
            event.text ?? 'Dolphin could not boot.',
            'error',
          );
      },
    });
    this.runtime = runtime;
    // Emscripten's audio worklet has its own context and must be unlocked by a gesture.
    this.context.canvas.addEventListener('pointerdown', this.onAudioGesture);
    this.context.canvas.addEventListener('keydown', this.onAudioGesture);
    return runtime;
  }

  public async loadGame(
    rom: ArrayBuffer | Blob | string | Uint8Array,
    options?: GameLoadOptions,
  ): Promise<void> {
    let file: Blob;
    if (typeof rom === 'string') {
      const response = await fetch(rom, {
        headers: this.context?.fetchHeaders,
      });
      if (!response.ok)
        throw new Error(`GameCube disc download failed: ${response.status}`);
      file = await response.blob();
    } else if (rom instanceof Blob) {
      file = rom;
    } else {
      file = new Blob([rom instanceof Uint8Array ? Uint8Array.from(rom) : rom]);
    }
    const name =
      options?.fileName ??
      (typeof File !== 'undefined' && rom instanceof File
        ? rom.name
        : undefined) ??
      (typeof rom === 'string'
        ? new URL(rom, document.baseURI).pathname.split('/').pop()
        : undefined);
    if (!name) throw new Error('A GameCube disc filename is required.');
    const gameId = options?.gameId ?? `${name}:${file.size}`;
    const runtime = await this.getRuntime();
    if (this.isRunningInternal) await this.stop();
    const restricted = options?.standaloneRestrictedSession === true;
    if (this.restrictedSession && !restricted)
      throw new Error(
        'Start a new Dolphin runtime to leave a restricted session.',
      );
    if (restricted && /\.(dol|elf)$/i.test(name))
      throw new Error('A restricted Dolphin session requires a GameCube disc.');
    if (restricted && !this.restrictedSession) {
      if ((await runtime.restrictSession?.()) !== true)
        throw new Error(
          'This Dolphin runtime cannot enforce pre-boot restrictions.',
        );
      this.restrictedSession = true;
    }
    if (options?.initialSram)
      await runtime.importCards(this.cardMap(options.initialSram));
    await runtime.loadGame(file, { name, gameId });
    this.game = { file, name, gameId };
    super.start();
  }

  public override pause(): void {
    throw new Error(
      'Pause is not exposed by this Dolphin runtime. Use stop or a save state.',
    );
  }

  public override async stop(): Promise<void> {
    if (this.isRunningInternal) await this.runtime?.stop();
    this.isRunningInternal = false;
    this.isPausedInternal = false;
  }

  public override async restart(): Promise<void> {
    const game = this.game;
    if (!game) return;
    await this.stop();
    await this.loadGame(game.file, {
      fileName: game.name,
      gameId: game.gameId,
      standaloneRestrictedSession: this.restrictedSession,
    });
  }

  public override async destroy(): Promise<void> {
    if (this.runtime) await this.runtime.destroy();
    this.context?.canvas.removeEventListener(
      'pointerdown',
      this.onAudioGesture,
    );
    this.context?.canvas.removeEventListener('keydown', this.onAudioGesture);
    this.runtime = null;
    this.restrictedSession = false;
    this.game = null;
    this.context = null;
    this.isRunningInternal = false;
  }

  public override async rawSaveState(): Promise<Uint8Array | null> {
    return (await this.runtime?.exportState()) ?? null;
  }

  public override async rawLoadState(data: Uint8Array): Promise<boolean> {
    if (this.restrictedSession) return false;
    return (await this.runtime?.importState(data)) ?? false;
  }

  public rawGetSramRevision(): number {
    return this.cardRevision;
  }

  public override async rawGetSram(): Promise<CardFiles | null> {
    try {
      return (await this.runtime?.exportCards()) ?? null;
    } catch {
      // The watchdog can poll while a snapshot or reboot has the worker busy.
      return null;
    }
  }

  private cardMap(data: Uint8Array | CardFiles): CardFiles {
    if (data instanceof Uint8Array)
      throw new Error(
        'GameCube card import needs the named file map returned by getSram().',
      );
    return data;
  }

  public override async rawSetSram(
    data: Uint8Array | CardFiles,
  ): Promise<boolean> {
    const game = this.game;
    const runtime = this.runtime;
    if (!runtime) return false;
    try {
      const cards = this.cardMap(data);
      const reboot = this.isRunningInternal && game;
      if (reboot) await this.stop();
      try {
        await runtime.importCards(cards);
        this.cardRevision++;
      } finally {
        if (reboot) {
          await runtime.loadGame(game.file, {
            name: game.name,
            gameId: game.gameId,
          });
          super.start();
        }
      }
      return true;
    } catch (error) {
      this.context?.onLog?.(String(error), 'error');
      return false;
    }
  }

  public override async rawFlushSram(): Promise<void> {
    await this.runtime?.flushCards();
  }

  // Dolphin copies RAM on its CPU thread; don't present it as synchronous rawReadMemory.
  public async readMemory(
    offset: number,
    length: number,
  ): Promise<Uint8Array | null> {
    return (await this.runtime?.readMemory(offset, length)) ?? null;
  }

  public rawReadMemoryAsync(
    offset: number,
    length: number,
  ): Promise<Uint8Array | null> {
    return this.readMemory(offset, length);
  }

  public async identifyAchievementMedia(): Promise<string | null> {
    const runtime = this.runtime;
    const game = this.game;
    if (!runtime?.identifyAchievementMedia || !game || !this.isRunningInternal)
      return null;
    const hash = await runtime.identifyAchievementMedia();
    return this.runtime === runtime &&
      this.game === game &&
      this.isRunningInternal &&
      hash &&
      /^[a-f0-9]{32}$/.test(hash)
      ? hash
      : null;
  }

  public async configureAchievementRules(
    rules: readonly { id: number; memAddr: string }[],
    activity?: StandaloneAchievementActivity,
  ): Promise<boolean> {
    if (activity?.leaderboards?.length && !this.runtime?.drainLeaderboardEvents)
      return false;
    if (activity?.richPresence && !this.runtime?.getRichPresence) return false;
    return (
      (await this.runtime?.configureAchievementRules?.(rules, activity)) ??
      false
    );
  }

  public async getRichPresence(): Promise<string | null> {
    return (await this.runtime?.getRichPresence?.()) ?? null;
  }

  public async drainLeaderboardEvents(): Promise<StandaloneLeaderboardEvents | null> {
    return (await this.runtime?.drainLeaderboardEvents?.()) ?? null;
  }

  public async drainAchievementUnlocks(): Promise<number[]> {
    return (await this.runtime?.drainAchievementUnlocks?.()) ?? [];
  }

  public async stopAchievementTracking(): Promise<void> {
    await this.runtime?.stopAchievementTracking?.();
  }

  public readAchievementMemory(
    address: number,
    length: number,
  ): Promise<Uint8Array | null> {
    const size = 0x1800000; // GameCube MEM1 in the RetroAchievements memory map.
    if (
      !Number.isSafeInteger(address) ||
      !Number.isSafeInteger(length) ||
      address < 0 ||
      length <= 0 ||
      address >= size ||
      length > size - address
    )
      return Promise.resolve(null);
    return this.readMemory(address, length);
  }

  public async getMemorySize(): Promise<number> {
    return (await this.runtime?.getMemorySize()) ?? 0;
  }

  public override rawSendButton(
    player: number,
    buttonId: number,
    pressed: boolean,
  ): void {
    const button = BUTTONS[buttonId];
    if (player === 0 && button) this.runtime?.setButton(button, pressed);
  }

  public override rawSendAxis(
    player: number,
    axisId: number,
    value: number,
  ): void {
    if (player === 0) this.runtime?.setAxis(axisId, value);
  }

  public override rawSetSpeed(ratio: number): void {
    this.runtime?.setSpeed(ratio);
  }

  public override rawGetFps(): number {
    return this.runtime?.getFps() ?? 0;
  }
}
