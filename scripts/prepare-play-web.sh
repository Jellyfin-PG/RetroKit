#!/usr/bin/env bash
# Use the same native web frontend and patch ordering as PS2WEB's CI.
set -euo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"
patch_dir="$root/patches/ps2"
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
# Apply only the last working release stack. Scratch branches and experiments are not inputs.
while read -r target mode patch extra; do
  [[ -n "$target" && "$target" != \#* ]] || continue
  [[ -z "$extra" && "$patch" =~ ^play-web-[a-z0-9-]+\.patch$ ]]
  case "$target" in
    play) repo="$play" ;;
    codegen) repo="$play/deps/CodeGen" ;;
    *) echo "Invalid Play! patch target: $target" >&2; exit 1 ;;
  esac
  case "$mode" in
    strict) git -C "$repo" apply "$patch_dir/$patch" ;;
    ignore-space-change) git -C "$repo" apply --ignore-space-change "$patch_dir/$patch" ;;
    *) echo "Invalid Play! patch mode: $mode" >&2; exit 1 ;;
  esac
done < <(tr -d '\r' < "$patch_dir/play-web-release.series")
# The shared RetroArch patch targets Makefile.emscripten and runloop.c. The
# standalone Play! frontend needs equivalent hooks in its own binding layer.
git -C "$play" apply "$root/patches/shared/retrokit-frame-counter.patch"
cp "$patch_dir/play-web-retrokit.h" "$play/Source/ui_js/RetroKitBridge.h"
for file in retrokit_achievement_runtime.h retrokit_achievement_runtime.cpp retrokit-achievement-runtime.cmake retrokit_restricted_session.h; do
  cp "$root/patches/shared/$file" "$play/Source/ui_js/$file"
done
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
replace_once(main, "void setFrameLimit(int on)\n{",
             'void setFrameLimit(int on)\n{\n'
             '    if(s_retrokitSession.restricted() && on == 0) return;')
replace_once(main, "void setLimiterMode(int m) {",
             "void setLimiterMode(int m) { if(s_retrokitSession.restricted() && m != 0) return;")
replace_once(main, "void bootElf(std::string path)\n{",
             "void bootElf(std::string path)\n{\n"
             "    if(s_retrokitSession.restricted()) return;\n"
             "    s_retrokitSession.beginBoot();")
replace_once(main, "void bootDiscImage(std::string path)\n{",
             "void bootDiscImage(std::string path)\n{\n    s_retrokitSession.beginBoot();")
replace_once(main, "int main(int argc, const char** argv)",
             '#include "retrokit_restricted_session.h"\n'
             'static retrokit::RestrictedSession s_retrokitSession;\n'
             'void setFrameLimit(int on);\n'
             'void setLimiterMode(int mode);\n'
             '#include "RetroKitBridge.h"\n\nint main(int argc, const char** argv)')
replace_once(main, "CPH_GenericInput::GetFactoryFunction()",
             "[]() { return new RetroKitPadHandler(); }")
replace_once(main, "CPs2VmJs* g_virtualMachine = nullptr;",
             "void retrokitPlayAchievementFrame();\nCPs2VmJs* g_virtualMachine = nullptr;")
replace_once(main, "g_ps2webVblanks.fetch_add(1, std::memory_order_relaxed); });",
             "g_ps2webVblanks.fetch_add(1, std::memory_order_relaxed); retrokitPlayAchievementFrame(); });")
replace_once(src / "CMakeLists.txt", "target_link_libraries(Play PUBLIC ${UI_JS_PROJECT_LIBS})",
             'include("${CMAKE_CURRENT_SOURCE_DIR}/retrokit-achievement-runtime.cmake")\n'
             'target_compile_options(retrokit_achievement_runtime PRIVATE -pthread)\n'
             'target_link_libraries(Play PUBLIC ${UI_JS_PROJECT_LIBS} retrokit_achievement_runtime)')
replace_once(src / "CMakeLists.txt", "['ccall', 'FS', 'wasmMemory']",
             "['ccall', 'FS', 'wasmMemory', 'cwrap', 'HEAPU8']")
PY
