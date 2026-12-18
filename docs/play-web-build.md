# Play! PS2 browser build

Run **Build Experimental Play! PS2 Core** manually in GitHub Actions. It builds
the pinned PS2WEB overlay and Play! source with the same downstream patches,
Emscripten version, thread pool and SIMD flags as PS2WEB. It always uploads
the `play-web-retrokit` Actions artifact. Check `publish_release` to also add
the loose `Play.js`, `Play.wasm`, and optional worker to `cores-latest`.
Build metadata stays in the Actions artifact. This does not change
JellyEmu's configured runtime URL.

Host the extracted files together and set `assetPaths.play` to their base URL.
Use cross-origin isolation (COOP `same-origin`, COEP `require-corp`); the
downstream runtime requires shared memory. Older Play.js builds still load
through the existing adapter, but don't gain the new bindings.

RetroKit's shared RetroArch patch cannot apply to this standalone frontend.
The Play! bridge exposes equivalent EE-RAM access, native save/load, and
direct buttons and analog axes through Play!'s own APIs. The state file is
Play!'s native format, not a RetroArch state. PS2 game hashing, achievement
matching and unlock submission are separate from the RAM bridge and are not
validated by this workflow.

## Publish just the Play! build changes

The release baseline is the last working standalone C++/Wasm Play! runtime, not
the experimental EE trace tiers or either Rust project. The normal workflow
checks out the pinned PS2WEB overlay and applies only the ordered patches in
`patches/ps2/play-web-release.series`. Raw browser binaries, game images, captures,
and desktop demo settings are not build inputs.

From the RetroKit root, stage only the core build files in PowerShell:

```powershell
$legacyPaths = @(git ls-files -- 'patches/play-web-*')
git add -A -- .github/workflows/build-experimental-play.yml scripts/prepare-play-web.sh scripts/stage-play-web.mjs patches/ps2 docs/play-web-build.md @legacyPaths
git diff --cached --stat
```

Run **Build Experimental Play! PS2 Core** with `publish_release` off first.
Test the pair from the same `play-web-retrokit` artifact. It includes
`SHA256SUMS`, the pinned revisions, and the symbol map. The staging script
rejects missing runtime bindings or local QA/direct-trace instrumentation.
After verification, run with `publish_release` on to publish the loose
runtime files and their MD5 sidecars to `cores-latest`. No Rust source or
experimental artifacts are part of the workflow.

The clean local Emscripten 4.0.1 rebuild matched the working runtime exactly:

| File | SHA-256 |
| --- | --- |
| `Play.js` | `935ac3033b1dfc59f633e2de9b666ee7bdecd08a6c065bb1b801659e8a568300` |
| `Play.wasm` | `3963b83f72ab4f6f4876f75ef22788520dc25bcb03f3292f55f7ea5f323428a8` |

## Local demo

Run `npm run cores:standalone` to fetch the released cores, then
`npm run dev -- --port 4187` to open the demo at the same local origin.
To test a new Actions artifact instead, place its matched `Play.js`,
`Play.wasm`, and optional worker in `public/standalone/play/` after staging
the other cores. Select PS2 before loading an ISO. The runtime directory is
ignored by Git; don't commit binaries, smoke fixtures, or game captures.

The demo accepts game files directly. Save states and in-game memory cards
are separate. Use the memory-card controls to export or preserve in-game
saves; the Play! export can include both slots. Play! reports measured
frame output and emulation speed when its runtime supplies counters.
