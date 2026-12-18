# Experimental Play! PS2 build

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
