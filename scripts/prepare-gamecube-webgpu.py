#!/usr/bin/env python3
"""Apply RetroKit's standalone GameCube bridge to a clean, pinned source tree."""

from pathlib import Path
import shutil
import subprocess
import sys

source = Path(sys.argv[1])
overlay = Path(__file__).resolve().parent.parent / "patches" / "gamecube"

def replace(text, old, new):
    if text.count(old) != 1:
        raise SystemExit(f"Expected exactly one upstream GameCube integration anchor: {old!r}")
    return text.replace(old, new, 1)

main_path = source / "src/main.cpp"
main = main_path.read_text(encoding="utf-8")
main = replace(main, '#include "Core/HW/GCPad.h"', '#include "Core/HW/GCPad.h"\n#include "Core/HW/Memmap.h"\n#include "../retrokit_frame_counter.h"\nextern "C" float retrokit_get_video_frame_rate(void);')
main = replace(main, "  if (!BootManager::BootCore(system, std::move(boot), wsi))", """  const auto* disc = std::get_if<BootParameters::Disc>(&boot->parameters);
  const auto* executable = std::get_if<BootParameters::Executable>(&boot->parameters);
  if (!(disc && disc->volume && disc->volume->GetVolumeType() == DiscIO::Platform::GameCubeDisc) &&
      !(executable && executable->reader && !executable->reader->IsWii()))
  {
    gcw_notify("error", "This build accepts GameCube discs and GameCube homebrew only.");
    return;
  }
  if (!BootManager::BootCore(system, std::move(boot), wsi))""")
main = replace(main, 'void HandleCommand(const std::string& cmd)\n{\n  if (cmd.rfind("boot ", 0) == 0)', '''#include "RetroKitRam.h"

static float ReadRetroKitDolphinFps()
{
  auto& system = Core::System::GetInstance();
  return Core::IsUninitialized(system) ? 0.0f :
      static_cast<float>(system.GetPerfMetrics().GetFPS());
}
RETROKIT_EXPORT_FRAME_RATE(ReadRetroKitDolphinFps())

void HandleCommand(const std::string& cmd)
{
  if (cmd.rfind("retrokit-ram ", 0) == 0)
  {
    unsigned id{}, address{}, length{};
    if (std::sscanf(cmd.c_str() + 13, "%u %u %u", &id, &address, &length) == 3)
      ReadRetroKitRam(id, address, length);
  }
  else if (cmd.rfind("boot ", 0) == 0)''')

main = replace(main, "g_shared.fps = none ? 0 : static_cast<float>(system.GetPerfMetrics().GetFPS());",
               "g_shared.fps = retrokit_get_video_frame_rate();")

# All native builds use this exact standalone-compatible patch.
frame_patch = overlay.parent / "shared" / "retrokit-frame-counter.patch"
subprocess.run(["git", "-C", str(source), "apply", str(frame_patch)], check=True)

# Only write after every integration anchor has been checked.
main_path.write_text(main, encoding="utf-8", newline="\n")
shutil.copyfile(overlay / "gamecube-webgpu-ram.h", source / "src/RetroKitRam.h")
from importlib import import_module
import_module("gamecube-web-overlay").overlay_web(source / "web")
