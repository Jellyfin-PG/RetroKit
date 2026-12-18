# Experimental GameCube WebGPU build

Run **Build Experimental GameCube WebGPU** manually. It is separate from
Play! and the 3D Libretro matrix. It builds the pinned
[gamecube-webgpu](https://github.com/alishobeiri/gamecube-webgpu) port and
Dolphin submodule from source with Emscripten 7.0.1.

The Actions artifact contains the headless runtime only, with license and
source revision metadata. It does not include the demo page, 3D console,
stock games or analytics. The optional `publish_release` checkbox adds
`dolphin.js`, `dolphin.wasm`, the generated worker if present, and
`gamecube-webgpu-assets.zip` to `cores-latest`. From release downloads,
extract the ZIP and place the loose Dolphin files under its `web/` folder.

## Host integration

Serve the runtime with COOP `same-origin` and COEP `require-corp` on a
WebGPU-capable browser. This is a standalone Dolphin core, not a Libretro
core. Import the headless module instead of loading it through the Libretro
adapter:

```js
import { createGameCube } from './web/retrokit-gamecube.js';

const core = await createGameCube({ canvas, onEvent: console.log });
await core.loadGame(file, { gameId: 'your-stable-GameCube-disc-id' });
// To enable sound, call core.unlockAudio(event) from a user gesture.
```

The host supplies its own canvas, file picker and controls. The core accepts
GameCube discs and GameCube homebrew, not Wii titles. Use a stable, unique
`gameId` for save slots. Call `await core.destroy()` to flush the memory
card before disposing of the worker.

- `getMemorySize()` and `readMemory(offset, length)` read GameCube MEM1.
  Reads copy up to 4096 bytes on Dolphin's CPU thread. This is memory access,
  not end-to-end RetroAchievements game matching, sign-in or unlocks.
- `saveState(slot)` and `loadState(slot)` use slots 1–3, native OPFS
  snapshots, and transactional slot metadata. Memory-card saves are separate.
- `setButton(name, pressed)`, `setAxis(axis, value)` and `clearInput()`
  feed controller port 1 directly. Axes 0–3 are main-stick X/Y and C-stick
  X/Y, with values from -1 to 1.

Keep the upstream license and corresponding source available if redistributing.

## Build cache

GitHub Actions caches only Dolphin's compiled C/C++ objects through
Emscripten's compiler wrapper. Each run still checks out the pinned source,
applies every patch, configures CMake, links fresh JS/Wasm, and rebuilds the
runtime assets. Changed compiler inputs (including patched headers) are
recompiled. The cache uses the runner, architecture, SDK and source revisions
to select a starting cache, and ccache checks the compiler by content.
See the `ccache --show-stats` output in the compile step to compare runs.
