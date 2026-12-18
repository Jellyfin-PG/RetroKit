#!/usr/bin/env bash
# Use the same native web frontend and patch ordering as PS2WEB's CI.
set -euo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"
overlay="$(cd "$1" && pwd)"
play="$2"
upstream="$(tr -d '\r\n' < "$overlay/UPSTREAM.lock")"
sdk="$(tr -d '\r\n' < "$overlay/.emsdk-version")"
[[ "$upstream" =~ ^[a-f0-9]{40}$ ]]
[[ "$sdk" == "${EMSDK_VERSION:-4.0.1}" ]]
if [[ -e "$play" ]]; then
  echo "Use a fresh Play! build directory: $play" >&2
  exit 1
fi
git -c core.autocrlf=false init -q "$play"
git -C "$play" config core.autocrlf false
git -C "$play" remote add origin https://github.com/jpd002/Play-.git
git -C "$play" fetch --depth 1 origin "$upstream"
git -C "$play" checkout -q --detach FETCH_HEAD
test "$(git -C "$play" rev-parse HEAD)" = "$upstream"
git -c core.autocrlf=false -C "$play" submodule update --init --recursive --depth 1
bash "$overlay/tools/apply_f2_flags.sh" "$play"
for patch in "$overlay"/patches/*.patch; do
  git -C "$play" apply --index "$patch"
done
for patch in "$overlay"/patches/codegen/*.patch; do
  git -C "$play/deps/CodeGen" apply --index "$patch"
done
# The shared RetroArch patch targets Makefile.emscripten and runloop.c. The
# standalone Play! frontend needs equivalent hooks in its own binding layer.
cp "$root/patches/play-web-retrokit.h" "$play/Source/ui_js/RetroKitBridge.h"
"${PYTHON:-python3}" - "$play" <<'PY'
from pathlib import Path
import sys
src = Path(sys.argv[1]) / "Source/ui_js"
def replace_once(path, old, new):
    text = path.read_text(encoding="utf-8")
    if text.count(old) != 1:
        raise SystemExit(f"Expected exactly one Play! integration anchor in {path}: {old}")
    path.write_text(text.replace(old, new, 1), encoding="utf-8", newline="\n")

main = src / "Main.cpp"
replace_once(main, "int main(int argc, const char** argv)",
             '#include "RetroKitBridge.h"\n\nint main(int argc, const char** argv)')
replace_once(main, "CPH_GenericInput::GetFactoryFunction()",
             "[]() { return new RetroKitPadHandler(); }")
replace_once(src / "CMakeLists.txt", "['ccall', 'FS', 'wasmMemory']",
             "['ccall', 'FS', 'wasmMemory', 'cwrap', 'HEAPU8']")
PY
