#!/usr/bin/env python3
"""Apply RetroKit's standalone GameCube bridge to a clean, pinned source tree."""

from difflib import unified_diff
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
main = replace(main, 'namespace State { void RunWebStateOperation(Core::System& system, bool load); }',
               'namespace State { void RunWebStateOperation(Core::System& system, bool load); }\n'
               '#include "RetroKitAchievementMedia.h"\n#include "RetroKitAchievementRuntime.h"\n'
               '#include "retrokit_restricted_session.h"\n'
               'static retrokit::RestrictedSession s_retrokit_session;')
main = replace(main, 'void Boot(const std::string& path)\n{',
               'void Boot(const std::string& path)\n{\n  s_retrokit_session.beginBoot();')
main = replace(main, '    State::LoadAs(Core::System::GetInstance(), cmd.substr(10));',
               '  {\n    if (s_retrokit_session.allowsStateOperation(true))\n'
               '      State::LoadAs(Core::System::GetInstance(), cmd.substr(10));\n  }')
main = replace(main, '      s_opt.speed = static_cast<float>(std::atof(value.c_str()));',
               '      const auto speed = static_cast<float>(std::atof(value.c_str()));\n'
               '      if (!s_retrokit_session.allowsSpeed(speed)) return;\n'
               '      s_opt.speed = speed;\n'
               '      if (s_retrokit_session.restricted())\n'
               '        Config::SetCurrent(Config::MAIN_EMULATION_SPEED, s_opt.speed);')
main = replace(main, "void StopCore()\n{", 'void StopCore()\n{\n  s_retrokit_achievements.clear();\n  RetroKitResetDiscHash();')
main = replace(main, "  if (!BootManager::BootCore(system, std::move(boot), wsi))", """  const auto* disc = std::get_if<BootParameters::Disc>(&boot->parameters);
  const auto* executable = std::get_if<BootParameters::Executable>(&boot->parameters);
  if (!(disc && disc->volume && disc->volume->GetVolumeType() == DiscIO::Platform::GameCubeDisc) &&
      !(executable && executable->reader && !executable->reader->IsWii()))
  {
    gcw_notify("error", "This build accepts GameCube discs and GameCube homebrew only.");
    return;
  }
  if (s_retrokit_session.restricted())
  {
    if (!disc || !boot->riivolution_patches.empty())
    {
      gcw_notify("error", "Restricted sessions require an unpatched GameCube disc.");
      return;
    }
    Config::SetCurrent(Config::MAIN_ENABLE_CHEATS, false);
    Config::SetCurrent(Config::MAIN_EMULATION_SPEED, s_opt.speed);
    Config::SetCurrent(Config::MAIN_OVERCLOCK_ENABLE, false);
    Config::SetCurrent(Config::MAIN_FAST_DISC_SPEED, false);
  }
  auto achievement_reader =
      disc ? disc->volume->GetBlobReader().CopyReader() : nullptr;
  if (!BootManager::BootCore(system, std::move(boot), wsi))""")
main = replace(main, '  gcw_notify("booted", path.c_str());', '''  s_retrokit_disc_reader = std::move(achievement_reader);
  gcw_notify("booted", path.c_str());''')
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
  if (cmd.rfind("retrokit-ra-restrict ", 0) == 0)
  {
    unsigned id{};
    if (ParseRetroKitNumber(std::string_view(cmd).substr(sizeof("retrokit-ra-restrict ") - 1), id))
    {
      const bool locked = s_retrokit_session.request();
      if (locked)
      {
        s_opt.speed = 1.0f;
        Config::SetBase(Config::MAIN_EMULATION_SPEED, s_opt.speed);
      }
      const auto response = std::to_string(id) + (locked ? ":1" : ":0");
      gcw_notify("retrokit-ra-control", response.c_str());
    }
  }
  else if (cmd.rfind("retrokit-ram ", 0) == 0)
  {
    unsigned id{}, address{}, length{};
    if (std::sscanf(cmd.c_str() + 13, "%u %u %u", &id, &address, &length) == 3)
      ReadRetroKitRam(id, address, length);
  }
  else if (cmd.rfind("retrokit-ra-hash ", 0) == 0)
  {
    unsigned id{};
    if (std::sscanf(cmd.c_str() + 17, "%u", &id) == 1)
      RetroKitIdentifyDisc(id);
  }
  else if (cmd.rfind("retrokit-ra-", 0) == 0)
  {
    HandleRetroKitAchievementCommand(cmd);
  }
  else if (cmd.rfind("boot ", 0) == 0)''')

main = replace(main, '    State::RunWebStateOperation(Core::System::GetInstance(), cmd == "web-load-state");', '''  {
    auto& system = Core::System::GetInstance();
    if (cmd == "web-load-state")
    {
      if (!s_retrokit_session.allowsStateOperation(true))
      {
        gcw_notify("web-state-error", "Save-state loading is blocked in this session.");
        return;
      }
      Core::RunOnCPUThread(system, [&system] {
        State::RunWebStateOperation(system, true);
        s_retrokit_achievements.resetProgress();
      });
    }
    else
    {
      State::RunWebStateOperation(system, false);
    }
  }''')

main = replace(main, "g_shared.fps = none ? 0 : static_cast<float>(system.GetPerfMetrics().GetFPS());",
               "g_shared.fps = retrokit_get_video_frame_rate();")

# All native builds use this exact standalone-compatible patch.
frame_patch = overlay.parent / "shared" / "retrokit-frame-counter.patch"
subprocess.run(["git", "-C", str(source), "apply", str(frame_patch)], check=True)

targets_path = source / "cmake/targets.cmake"
targets = targets_path.read_text(encoding="utf-8")
targets = replace(targets, "target_link_options(gcweb PRIVATE", """# Use the same bundled achievement runtime as desktop Dolphin,
# without bringing in Dolphin's desktop achievement manager and host UI.
target_include_directories(gcweb PRIVATE "${CMAKE_SOURCE_DIR}/Externals/rcheevos/rcheevos/include")
target_compile_definitions(gcweb PRIVATE RC_DISABLE_LUA=1 RC_HASH_NO_ENCRYPTED RC_HASH_NO_ROM RC_HASH_NO_ZIP)
target_link_libraries(gcweb PRIVATE rcheevos)
target_link_options(gcweb PRIVATE""")

inject_path = source / "cmake/inject.cmake"
inject = inject_path.read_text(encoding="utf-8")
inject = replace(inject, "# Our front end + video backend are added once Dolphin's own targets exist.", """# CMake cannot add library subdirectories from a deferred include.
# The desktop path adds rcheevos itself when USE_RETRO_ACHIEVEMENTS is on.
if(NOT USE_RETRO_ACHIEVEMENTS)
  add_subdirectory("${CMAKE_SOURCE_DIR}/Externals/rcheevos"
                   "${CMAKE_BINARY_DIR}/retrokit-rcheevos" EXCLUDE_FROM_ALL)
endif()

# Our front end + video backend are added once Dolphin's own targets exist.""")

core_path = source / "vendor/dolphin/Source/Core/Core/Core.cpp"
core_original = core_path.read_text(encoding="utf-8")
core = replace(core_original, 'namespace Core\n{', 'namespace Core { class System; }\nvoid RetroKitRunDolphinAchievementFrame(Core::System& system);\n\nnamespace Core\n{')
core = replace(core, '  AchievementManager::GetInstance().DoFrame();',
               '  AchievementManager::GetInstance().DoFrame();\n  ::RetroKitRunDolphinAchievementFrame(system);')

# Upstream build.sh only applies its vendor patch series to a clean vendor tree.
# Keep the vendor untouched here and let the build apply our additional patch.
core_repo_path = "Source/Core/Core/Core.cpp"
core_patch = "".join(unified_diff(
    core_original.splitlines(keepends=True), core.splitlines(keepends=True),
    fromfile=f"a/{core_repo_path}", tofile=f"b/{core_repo_path}",
))
(source / "patches/retrokit-achievement-field.patch").write_text(core_patch, encoding="utf-8", newline="\n")
# Only write after every integration anchor has been checked.
targets_path.write_text(targets, encoding="utf-8", newline="\n")
inject_path.write_text(inject, encoding="utf-8", newline="\n")
main_path.write_text(main, encoding="utf-8", newline="\n")
shutil.copyfile(overlay / "gamecube-webgpu-ram.h", source / "src/RetroKitRam.h")
shutil.copyfile(overlay / "gamecube-webgpu-achievement-media.h", source / "src/RetroKitAchievementMedia.h")
shutil.copyfile(overlay / "gamecube-webgpu-achievement-runtime.h", source / "src/RetroKitAchievementRuntime.h")
for filename in ("retrokit_achievement_runtime.h", "retrokit_achievement_runtime.cpp", "retrokit_restricted_session.h"):
    shutil.copyfile(overlay.parent / "shared" / filename, source / "src" / filename)
from importlib import import_module
import_module("gamecube-web-overlay").overlay_web(source / "web")
