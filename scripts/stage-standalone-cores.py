#!/usr/bin/env python3
"""Stage the published standalone runtime files for local or self-hosted use."""
import argparse
import hashlib
from importlib import import_module
from io import BytesIO
import json
from pathlib import Path
from urllib.request import Request, urlopen
from zipfile import ZipFile

REPO = "Jellyfin-PG/RetroKit"
TAG = "cores-latest"
ROOT = Path(__file__).resolve().parent.parent
GC_ASSETS = {
    "LICENSE", "build-info.txt", "gamecube-webgpu-build.md", "audio/audio.js",
    "audio/audio-worklet.js", "web/gpu.js", "web/host-worker.js",
    "web/memory-budget.js", "web/memory-card.js", "web/shaders.js", "web/shared.js",
    "web/state-files.js", "web/state-slots.js", "web/retrokit-bridge.js",
    "web/retrokit-gamecube.js", "web/retrokit-cards.js",
}
GC_REQUIRED = GC_ASSETS - {"web/retrokit-cards.js"}

def fetch(url):
    req = Request(url, headers={"User-Agent": "RetroKit-standalone-stager"})
    with urlopen(req, timeout=90) as response:
        return response.read()

def asset(name, assets):
    expected = f"https://github.com/{REPO}/releases/download/{TAG}/{name}"
    info = assets.get(name)
    if not info or info["browser_download_url"] != expected:
        raise SystemExit(f"Missing expected {TAG} asset: {name}")
    data = fetch(expected)
    digest = info.get("digest")
    if not data or len(data) != info["size"] or (
        digest and digest != "sha256:" + hashlib.sha256(data).hexdigest()
    ):
        raise SystemExit(f"Release asset failed integrity check: {name}")
    return data

def stage(dest):
    metadata = json.loads(fetch(f"https://api.github.com/repos/{REPO}/releases/tags/{TAG}"))
    assets = {item["name"]: item for item in metadata["assets"]}
    play = {name: asset(name, assets) for name in ("Play.js", "Play.wasm")}
    if "Play.worker.js" in assets:
        play["Play.worker.js"] = asset("Play.worker.js", assets)
    files = {"web/" + name: asset(name, assets) for name in ("dolphin.js", "dolphin.wasm")}
    if "dolphin.worker.js" in assets:
        files["web/dolphin.worker.js"] = asset("dolphin.worker.js", assets)
    with ZipFile(BytesIO(asset("gamecube-webgpu-assets.zip", assets))) as bundle:
        present = set(bundle.namelist())
        if not GC_REQUIRED <= present:
            raise SystemExit(f"Published GameCube support files missing: {sorted(GC_REQUIRED - present)}")
        for name in present.intersection(GC_ASSETS):
            files[name] = bundle.read(name)
    for fileset, family in [(play, "play"), (files, "gamecube")]:
        for name, data in fileset.items():
            dst = dest / family / name
            dst.parent.mkdir(parents=True, exist_ok=True)
            dst.write_bytes(data)
    # The current published Wasm already exposes the required native protocol.
    # Overlay this checkout's compatible worker/card/state JS until the next assets ZIP is published.
    import_module("gamecube-web-overlay").overlay_web(dest / "gamecube/web")
    print(f"Staged published Play! and GameCube cores in {dest}")

if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path, default=ROOT / "public/standalone")
    stage(parser.parse_args().output.resolve())
