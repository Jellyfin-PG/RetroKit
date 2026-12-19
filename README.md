# RetroKit

[![CI](https://github.com/Jellyfin-PG/RetroKit/actions/workflows/ci.yml/badge.svg)](https://github.com/Jellyfin-PG/RetroKit/actions/workflows/ci.yml)
[![Publish](https://github.com/Jellyfin-PG/RetroKit/actions/workflows/publish.yml/badge.svg)](https://github.com/Jellyfin-PG/RetroKit/actions/workflows/publish.yml)
[![npm version](https://img.shields.io/npm/v/@grimmdev/retrokit.svg)](https://www.npmjs.com/package/@grimmdev/retrokit)
[![npm downloads](https://img.shields.io/npm/dm/@grimmdev/retrokit.svg)](https://www.npmjs.com/package/@grimmdev/retrokit)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.7-blue.svg)](https://www.typescriptlang.org/)

Unified, headless WebAssembly emulation runtime for modern web applications. RetroKit provides an engine-agnostic API over Libretro, EmulatorJS, Play! (PS2), Lexaloffle PICO-8, LOVE (love.js), and Adobe Flash (Ruffle) without forcing any predefined UI or DOM styling.

## Features

- Headless Architecture: Complete separation of emulation backend from user interface. Bind to any HTML5 Canvas and inject virtual input programmatically or listen to physical controllers.
- Multi-Engine Core Adapters:
  - Libretro: Direct Emscripten WebAssembly libretro core bridge with direct C input hooks, controller port device selection (including PlayStation DualShock), memory exports for RetroAchievements and SRAM, and optional off-thread Web Worker execution via `OffscreenCanvas`.
  - EmulatorJS: Bundled 7z core decompression with multi-threading, WebGL2 context configuration, and runtime hooks.
  - Play! (Purei): PlayStation 2 WebAssembly architecture with disc swapping and dual analog sticks.
  - PICO-8: Native Lexaloffle web runtime integration with support for both `.p8.png` cartridges and `.p8` text carts.
  - LOVE (love.js): Full LOVE 11.5 WebAssembly runtime with filesystem normalization and synchronous Lua-to-JavaScript bridging.
  - Ruffle: Adobe Flash runtime integration with ActionScript 1/2/3 vector rendering.
- Off-Thread Worker Runtime: Optional `useWorker` mode (`WorkerLibretroAdapter`) that transfers `<canvas>` control via `OffscreenCanvas`, executes Libretro WASM cores inside a dedicated Web Worker with DOM/Canvas/Event shims, streams PCM audio through an inline `AudioWorklet` ring buffer (with `ScriptProcessorNode` fallback and automatic `AudioContext` resume), mirrors guest RAM over `SharedArrayBuffer` for synchronous RetroAchievements inspection, and falls back automatically to the main thread when unsupported.
- State and SRAM Persistence: Complete save state slot capturing and battery SRAM synchronization with export and import functionality.
- Input Channel Virtualization: Standard RetroPad mapping supporting physical Gamepad API, physical keyboard listeners, and programmatic button or analog stick injection for on-screen touch overlays.
- RetroAchievements: Full rcheevos protocol client with login, session token caching, unlock overlays, progress tracking, and hardcore mode enforcement.
- Video and Audio Management: Dynamic aspect ratio correction, integer scaling, fullscreen mode, Web Audio volume gain nodes, and mute control.

## Supported Platforms

| System | Primary Core / Adapter | Engine Family | File Formats |
| :--- | :--- | :--- | :--- |
| Sony PlayStation (PSX) | `pcsx_rearmed`, `mednafen_psx_hw` | Libretro | `.iso`, `.bin`, `.cue`, `.chd`, `.pbp` |
| Sony PlayStation 2 (PS2) | `play` | Play! | `.iso`, `.bin`, `.chd`, `.cso`, `.isz` |
| Nintendo GameCube | `dolphin` | Dolphin WebGPU | `.gcm`, `.rvz`, `.gcz`, `.wia`, `.iso`, `.ciso`, `.dol`, `.elf` |
| Sony PlayStation Portable (PSP) | `ppsspp` | Libretro | `.iso`, `.cso`, `.pbp` |
| Nintendo 3DS | `azahar` | Libretro | `.3ds`, `.3dsx`, `.cia`, `.cxi` |
| Nintendo DS | `melonds`, `desmume` | Libretro | `.nds`, `.bin` |
| Nintendo 64 | `mupen64plus_next`, `parallel_n64` | Libretro | `.n64`, `.z64`, `.v64` |
| Super Nintendo (SNES) | `snes9x`, `snes9x2010` | Libretro | `.sfc`, `.smc` |
| Nintendo Entertainment System (NES) | `fceumm`, `nestopia` | Libretro | `.nes`, `.fds`, `.unf` |
| Game Boy / Game Boy Color | `gambatte`, `gearboy` | Libretro | `.gb`, `.gbc` |
| Game Boy Advance | `mgba`, `vba_next` | Libretro | `.gba` |
| Nintendo Virtual Boy | `mednafen_vb` | Libretro | `.vb`, `.vboy` |
| Game & Watch | `gw` | Libretro | `.mgw` |
| Sega Dreamcast | `flycast` | Libretro | `.cdi`, `.gdi`, `.chd`, `.cue`, `.bin`, `.m3u` |
| Sega Saturn | `yabause` | Libretro | `.iso`, `.cue`, `.bin`, `.chd`, `.m3u` |
| Sega Genesis / Mega Drive / 32X / CD | `genesis_plus_gx`, `picodrive` | Libretro | `.md`, `.gen`, `.smd`, `.32x`, `.iso`, `.chd` |
| Sega Master System / Game Gear | `smsplus`, `gearsystem` | Libretro | `.sms`, `.gg` |
| NEC PC Engine / TurboGrafx-16 / PC-FX | `mednafen_pce_fast`, `mednafen_pcfx` | Libretro | `.pce`, `.cue`, `.ccd`, `.chd`, `.iso` |
| SNK Neo Geo CD | `neocd` | Libretro | `.cue`, `.chd`, `.iso` |
| SNK Neo Geo Pocket / Color | `mednafen_ngp` | Libretro | `.ngp`, `.ngc` |
| Bandai WonderSwan / Color | `mednafen_wswan` | Libretro | `.ws`, `.wsc` |
| MS-DOS | `dosbox_pure` | Libretro | `.exe`, `.com`, `.bat`, `.dos`, `.zip`, `.iso` |
| 3DO Interactive Multiplayer | `opera` | Libretro | `.iso`, `.chd`, `.cue` |
| Philips CD-i | `same_cdi` | EmulatorJS | `.chd`, `.cue`, `.iso` |
| Atari Jaguar | `virtualjaguar` | Libretro | `.jag`, `.j64`, `.rom`, `.bin` |
| Atari 2600 / 5200 / 7800 / Lynx | `stella2014`, `a5200`, `prosystem`, `handy` | Libretro | `.a26`, `.a52`, `.a78`, `.lnx` |
| ColecoVision | `gearcoleco` | Libretro | `.col`, `.rom`, `.bin` |
| Intellivision | `freeintv` | Libretro | `.int`, `.bin`, `.rom` |
| Vectrex | `vecx` | Libretro | `.vec`, `.bin`, `.gam` |
| Fairchild Channel F | `freechaf` | Libretro | `.bin`, `.chf` |
| Magnavox Odyssey2 | `o2em` | Libretro | `.bin` |
| Commodore 64 / 128 / Amiga | `vice_x64sc`, `puae` | Libretro | `.d64`, `.t64`, `.tap`, `.adf`, `.lha` |
| Arcade / Capcom CPS-1 / CPS-2 | `fbneo`, `mame2003_plus`, `mame2003` | Libretro | `.zip`, `.7z` |
| Uzebox | `uzem` | Libretro | `.uze` |
| PICO-8 | `pico8` | Lexaloffle Official | `.p8`, `.p8.png` |
| LOVE (Love2D) | `love` | 2dengine love.js 11.5 | `.love`, `.zip` |
| Adobe Flash | `ruffle` | Ruffle | `.swf` |
| Fantasy Consoles & Ports | `tic80`, `wasm4`, `scummvm`, `prboom`, `tyrquake`, `nxengine` | Libretro | `.tic`, `.wasm`, `.wad`, `.pak`, `.exe` |

## Installation

```bash
npm install @grimmdev/retrokit
```

Or via GitHub Packages:

```bash
npm install @jellyfin-pg/retrokit --registry=https://npm.pkg.github.com
```

## Quick Start

```typescript
import { RetroKit } from '@grimmdev/retrokit';

const canvas = document.getElementById('game-canvas') as HTMLCanvasElement;

const emu = new RetroKit({
  canvas,
  assetBaseUrl: '/cores',
  onLog: (message, level) => console.log(`[${level}] ${message}`),
  onError: (err) => console.error('Emulator error:', err),
});

// Load a ROM file (accepts ArrayBuffer, Blob, File, or URL)
const response = await fetch('/roms/game.gba');
const romBuffer = await response.arrayBuffer();

await emu.load(romBuffer, {
  fileName: 'game.gba',
  system: 'gba', // Optional hint; auto-resolved if omitted
});

// Start playback
await emu.play();
```

## Canvas Integration and Existing WebGL Canvases

RetroKit can create its own canvas handling or bind directly to an existing canvas element (such as an existing WebGL canvas, a Three.js scene, or a React, Vue, or Svelte ref).

To reuse an existing canvas and prevent RetroKit from replacing the DOM node when switching cores or rebooting, set `preserveCanvas: true` or `useExistingCanvas: true`:

```typescript
// Initialize with an existing canvas
const emu = new RetroKit({
  canvas: existingCanvas,
  preserveCanvas: true, // or useExistingCanvas: true
});

// Canvas is also optional at startup and can be bound later
emu.setCanvas(existingCanvas, { useExistingCanvas: true });

// Or specify per game during load
await emu.load(romBuffer, {
  fileName: 'game.gba',
  canvas: existingCanvas,
  preserveCanvas: true,
});
```

## Off-Thread Worker Execution (OffscreenCanvas and AudioWorklet)

For Libretro cores, RetroKit supports running the Emscripten WebAssembly core and WebGL/2D rendering inside a dedicated Web Worker (`WorkerLibretroAdapter`) so heavy emulation frames, shader compilation, or disc loads do not block the host application's UI thread.

Enable worker mode with `useWorker: true` in `RetroKitConfig`:

```typescript
const emu = new RetroKit({
  canvas,
  assetBaseUrl: '/cores',
  useWorker: true,
});
```

When `useWorker` is enabled:

- Canvas Transfer and Rendering: Calls `canvas.transferControlToOffscreen()` and binds Emscripten WebGL/2D contexts directly to the `OffscreenCanvas` inside an inlined module Web Worker (`libretro.worker.ts`), with DOM, `CSSStyleDeclaration`, `ResizeObserver`, `getComputedStyle`, and event shims (`workerDomShim.ts`) so standard `*_libretro.js` builds run unmodified.
- Audio Streaming and Auto-Unlock: Intercepts `rwebaudio` (`AudioBufferSourceNode` / `ScriptProcessorNode`) calls in the Worker and streams stereo `Float32Array` PCM frames to the main thread via an inline `AudioWorklet` ring buffer (`AudioWorkletBridge`, with a `ScriptProcessorNode` fallback), routing through `AudioManager` volume and 5-band EQ nodes and automatically resuming `AudioContext` on the first user gesture.
- Input, Resize, and Screenshots: Forwards programmatic button and analog stick inputs (`rawSendButton` / `rawSendAxis`), physical keyboard/mouse events, visibility changes, and `ResizeObserver` geometry updates from the main thread into the Worker, and captures screenshots off-thread via `OffscreenCanvas.convertToBlob`.
- Save States, SRAM, and Core Controls: Proxies save states (`rawSaveState` / `rawLoadState`), battery SRAM (`rawGetSram` / `rawSetSram` / `rawFlushSram` / `onSramDirty`), BIOS uploads, core options, cheats, and multi-disc swaps over `postMessage` using transferable `Uint8Array` buffers.
- RetroAchievements and Synchronous Memory Inspection: Forwards `retroAchievements` credentials into the Worker on init without starting a RAM mirror for native RetroArch achievements. Use `await emu.readMemory(address, length)` for a fresh range without mirroring guest RAM. Worker clients that need continuous synchronous access can await `emu.setMemoryMirroring(true)` and disable it when finished. With shared memory available, a legacy synchronous read starts a short-lived mirror and may return `null` until it is ready; the mirror stops if the reader goes idle.
- Automatic Main-Thread Fallback: Checks `WorkerLibretroAdapter.isSupported(canvas)` and transparently falls back to the main-thread `LibretroAdapter` on environments without `Worker` or `OffscreenCanvas` support (and for non-Libretro core families).

All existing subsystem APIs work identically in worker mode with no caller-side changes:

```typescript
const emu = new RetroKit({
  canvas,
  assetBaseUrl: '/cores',
  useWorker: true,
  retroAchievements: {
    username: 'player1',
    token: 'ra_token',
    hardcore: false,
  },
});

await emu.load(romBuffer, { fileName: 'game.psx', system: 'psx' });
await emu.play();

// Virtual / programmatic input (proxied to the Worker)
emu.input.player(0).sendButton('ACTION_DOWN', true);
emu.input.player(0).sendAnalogStick('LEFT', 0.5, -0.25);

// Save states and SRAM (transferred off-thread via ArrayBuffer)
const state = await emu.state.saveState(0);
await emu.state.loadState(0);
await emu.sram.flushSram();
const sram = await emu.sram.getSram();

// Off-thread screenshot capture
const screenshotBlob = await emu.video.takeScreenshot('image/png');
```

## Display scaling

Use `emu.video.getDisplayScaleOptions()` for the current output and pass the selected value to `emu.video.setDisplayScale(value)`. For example, `setDisplayScale('2')` requests a 2× CSS display size on canvas cores. Fit, stretch, and automatic integer scaling are also available. Numeric scales cap at the largest whole multiplier that fits; a viewport smaller than the backing canvas scales down proportionately. The basis is the core's logical 1× size when known (480×272 for PSP), otherwise the canvas size before explicit scaling. RetroKit only changes CSS. A browser core may independently adapt its output buffer to the display size, but the setting does not change the emulator's internal render resolution. Core-specific rendering options remain on `emu.options`.

## Save change events

Subscribe to `emu.on('sramModified', ({ data, changedFiles, removedFiles }) => …)`. The `data` payload remains the complete save snapshot. Directory-backed saves can also list paths that changed or disappeared, so an incremental consumer doesn't have to upload unaffected files. Never treat the path list alone as a complete save.

Rebuilt shared Emscripten libretro cores report filesystem save writes when the dirty file closes, and report rename, unlink, and standalone truncate operations. RetroKit coalesces these into a save check. PPSSPP's Memory Stick can use the file revision to skip unchanged directory copies, with periodic reconciliation for writes outside those hooks. The standard libretro API doesn't signal direct mutations of battery-backed memory; ordinary save RAM uses an exact, sampled revision and older or unsupported cores keep snapshot polling. Standalone engines keep their own save adapters and use the same public event.

## Input System

RetroKit is completely headless and provides two input channels that work simultaneously:

### Programmatic Input Injection (Virtual / On-Screen Controls)

Ideal for mobile touch controls, custom d-pads, netplay relays, or automated test harnesses:

```typescript
// Digital button presses (Player 0 to N)
emu.input.player(0).sendButton('ACTION_DOWN', true);  // Press A / Cross
emu.input.player(0).sendButton('ACTION_DOWN', false); // Release
emu.input.player(0).sendButton('DPAD_UP', true);
emu.input.player(0).sendButton('START', true);

// Analog dual-stick injection (-1.0 to 1.0)
emu.input.player(0).sendAnalogStick('LEFT', -0.75, 0.25);
emu.input.player(0).sendAxis('L_STICK_X', 0.8);

// Turbo button firing (pulses button state automatically)
emu.input.player(0).setTurbo('ACTION_RIGHT', true, 60); // 60ms interval
```

### Physical Hardware Listeners

RetroKit monitors connected physical gamepads via the Gamepad API and maps standard keyboard keys to RetroPad buttons. Call `clearBindings()` to disable default bindings and raw analog passthrough so only explicitly mapped inputs are forwarded:

```typescript
// Clear defaults and remap physical keyboard/gamepad inputs for Player 1
emu.input.player(0).clearBindings();
emu.input.player(0).setKeyBinding('ACTION_DOWN', 'KeyZ');
emu.input.player(0).setGamepadBinding('ACTION_DOWN', 0);
```

## Save States and Battery SRAM

```typescript
// Save and load state slots
if (emu.capabilities.saveStates) {
  const record = await emu.state.saveState(0);
  await emu.state.loadState(0);
}

// Battery SRAM export and import
if (emu.capabilities.sram) {
  await emu.sram.flushSram();
  const sramData = await emu.sram.getSram(); // Uint8Array or Record<string, Uint8Array>

  // Restore SRAM from local file
  await emu.sram.setSram(savedBuffer, { restart: true });
}
```

## RetroAchievements

RetroKit includes built-in RetroAchievements integration using the official rcheevos protocol:

```typescript
// Log in
await emu.achievements.login('username', 'password_or_token');

// Hardcore mode (disables save states, cheats, and rewind)
emu.achievements.setHardcore(true);

// Listen to achievements events
emu.on('achievementUnlocked', (cheevo) => {
  console.log(`Unlocked: ${cheevo.title} (${cheevo.points} points)`);
});
```

## Cores Directory Configuration

Frontends can configure or dynamically switch the base URL or folder path where emulator core WebAssembly binaries and runtime assets are hosted:

```typescript
// Configure cores directory at runtime
emu.setCoresDirectory('https://cdn.example.com/cores');

// Or read current active directory
console.log('Active cores directory:', emu.coresDirectory);
```

You can also pass `coresDirectory` per game in `load()` options:

```typescript
await emu.load(romBuffer, {
  fileName: 'game.gba',
  coresDirectory: '/my-custom-cores',
});
```

## Custom Libretro WASM Cores

Core-specific patches live under `patches/<system>/`. Shared frontend patches are under `patches/shared/`.

RetroKit includes a RetroArch Emscripten patch (`patches/shared/retroarch-emscripten.patch`) and a GitHub Actions workflow (`build-libretro-cores.yml`) that compiles Libretro WASM cores with:

- Direct multi-player C input state injection (`_retrokit_set_joypad_button`, `_retrokit_set_analog_axis`, `_retrokit_set_input_active`, `_retro_set_controller_port_device`)
- Live memory and SRAM exports (`_retro_get_memory_data`, `_retro_get_memory_size`, `_cmd_savefiles`, `cwrap`, `HEAPU8`)
- Save state serialization exports (`_retro_serialize`, `_retro_unserialize`, `_retro_serialize_size`)

## Complete API Documentation

For exhaustive documentation of all 14 subsystem managers, method signatures, parameters, return types, events, and configuration options, see the [Frontend API Reference](API.md).

## Development and Build

```bash
# Install dependencies
npm install

# Start local testbed development server
npm run dev

# Run typecheck and linting
npm run typecheck
npm run lint

# Build library bundles and TypeScript declarations
npm run build

# Run automated smoke test suite
npm test
```

## License

MIT License. See [LICENSE](LICENSE) for details.

### Test the standalone release cores locally

Run `npm run cores:standalone` (Python 3), then `npm run dev`. The staging
command downloads verified `cores-latest` assets into the ignored
`public/standalone/` directory and applies this checkout's JavaScript-only
Dolphin integration. No upstream demo frontend is required.

Choose PS2 or GameCube in the demo. With the API, disambiguate ISO files with
`system: 'ps2'` or `system: 'gamecube'` (explicit cores `play` and `dolphin`).
For deployment, host the staged files on the same origin with COOP/COEP, or
configure `assetPaths.play` and `assetPaths.dolphin` to the corresponding
runtime directories. GameCube requires WebGPU.

Both adapters expose state-byte export/import and in-game memory-card maps
via `kit.state` and `kit.sram`. Use the named file map from `getSram()` for
imports. GameCube card import stops and reboots an active game before it uses
the new card; pass `initialSram` to apply it before boot instead. Dolphin RAM
reads are asynchronous and aren’t wired into the synchronous achievement
evaluator. The currently published Dolphin binary does not expose native
pause, cheats, disc swapping, or a verified achievements client.
