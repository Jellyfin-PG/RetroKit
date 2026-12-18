"""Add RetroKit's JavaScript bridge to a pinned or downloaded Dolphin runtime."""
from pathlib import Path
import shutil
import sys

def overlay_web(web: Path) -> None:
    root = Path(__file__).resolve().parent.parent / "patches" / "gamecube"
    worker_path = web / "host-worker.js"
    worker = worker_path.read_text(encoding="utf-8")
    if "retrokit-card-export" not in worker:
        import_anchor = "import createDolphin from './dolphin.js';"
        message_anchor = "  if (!M) return;\n  if (m.t === 'cmd') {"
        if worker.count(import_anchor) != 1 or worker.count(message_anchor) != 1:
            raise SystemExit("Unexpected Dolphin worker interface; refusing to inject memory-card hooks.")
        worker = worker.replace(import_anchor, import_anchor + "\nimport { exportCards, importCards } from './retrokit-cards.js';")
        worker = worker.replace(message_anchor, """  if (!M) return;
  if (['retrokit-card-export', 'retrokit-card-import', 'retrokit-card-flush'].includes(m.t)) {
    (async () => {
      try {
        let cards = null;
        if (m.t === 'retrokit-card-export') cards = exportCards(M.FS);
        if (m.t === 'retrokit-card-import') {
          if (pendingBoots || Atomics.load(new Uint32Array(M.wasmMemory.buffer), (M._gc_shared() + CORE_STATE) >> 2) !== 100)
            throw new Error('Stop Dolphin before importing memory cards.');
          importCards(M.FS, m.cards);
        }
        await waitForCardWrites();
        post({ t: 'fsdata', id: m.id, data: { ok: true, cards } });
      } catch (error) {
        post({ t: 'fsdata', id: m.id, data: { ok: false, error: error?.message ?? String(error) } });
      }
    })();
    return;
  }
  if (m.t === 'cmd') {""")
        worker_path.write_text(worker, encoding="utf-8", newline="\n")
    for filename, target in [
        ("gamecube-webgpu-bridge.mjs", "retrokit-bridge.js"),
        ("gamecube-webgpu-runtime.mjs", "retrokit-gamecube.js"),
        ("gamecube-webgpu-cards.mjs", "retrokit-cards.js"),
    ]:
        shutil.copyfile(root / filename, web / target)

if __name__ == "__main__":
    overlay_web(Path(sys.argv[1]))
