#!/usr/bin/env python3
"""Reject a RetroKit-owned libretro bundle without the shared FPS export."""

from pathlib import Path
import re
import sys


MODULE_COUNTER = re.compile(
    rb"""\bModule\s*(?:\.\s*_retrokit_get_video_frame_count\b"""
    rb"""|\[\s*["']_retrokit_get_video_frame_count["']\s*\])\s*=(?!=)"""
)
WASM_HEADER = b"\x00asm\x01\x00\x00\x00"


def main(directory: Path) -> int:
    cores = sorted(directory.glob("*_libretro.js"))
    if not cores:
        print(f"No libretro JS bundles in {directory}", file=sys.stderr)
        return 1
    errors = []
    for glue in cores:
        wasm = glue.with_suffix(".wasm")
        if not wasm.is_file():
            errors.append(f"{glue.name}: missing {wasm.name}")
        else:
            with wasm.open("rb") as file:
                header = file.read(8)
            if header != WASM_HEADER:
                errors.append(f"{wasm.name}: invalid Wasm header")
        if not MODULE_COUNTER.search(glue.read_bytes()):
            errors.append(f"{glue.name}: missing Module._retrokit_get_video_frame_count export")
    if errors:
        print("\n".join(errors), file=sys.stderr)
        return 1
    print(f"Shared FPS export verified in {len(cores)} libretro bundle(s).")
    return 0


if __name__ == "__main__":
    if len(sys.argv) != 2:
        sys.exit("Usage: check-libretro-fps-export.py <core output directory>")
    sys.exit(main(Path(sys.argv[1])))
