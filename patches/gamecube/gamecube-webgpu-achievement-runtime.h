// SPDX-License-Identifier: GPL-2.0-or-later
// The browser drives lifecycle and submission; evaluation runs on Dolphin's CPU thread.
#pragma once

#include <charconv>
#include <string_view>
#include <system_error>

#include "retrokit_achievement_runtime.h"

namespace
{
retrokit::AchievementRuntime s_retrokit_achievements;

bool ReadRetroKitAchievementMemory(void* opaque, std::uint32_t address, std::uint8_t* bytes,
                                   std::uint32_t length)
{
  auto& system = *static_cast<Core::System*>(opaque);
  auto& memory = system.GetMemory();
  constexpr std::uint32_t mem1_length = 0x1800000;
  const auto size = std::min<std::uint32_t>(memory.GetRamSizeReal(), mem1_length);
  const auto* ram = memory.GetRAM();
  if (!memory.IsInitialized() || !ram || address >= size || length > size - address)
    return false;
  // Dolphin stores MEM1 in guest order; rcheevos interprets operand endianness.
  std::memcpy(bytes, ram + address, length);
  return true;
}

bool ParseRetroKitNumber(std::string_view text, unsigned& number)
{
  if (text.empty())
    return false;
  const auto result = std::from_chars(text.data(), text.data() + text.size(), number);
  return result.ec == std::errc{} && result.ptr == text.data() + text.size() && number != 0;
}

bool ConfigureRetroKitRules(std::string_view data)
{
  s_retrokit_achievements.clear();
  const auto& system = Core::System::GetInstance();
  if (!s_retrokit_disc_hash || s_retrokit_disc_hash->empty() || system.IsWii() ||
      !Core::IsRunning(Core::System::GetInstance()) || data.empty() ||
      data.size() > 4 * 1024 * 1024)
    return false;

  while (!data.empty())
  {
    if (data.substr(0, 2) == "P ")
    {
      const auto script = data.substr(2);
      if (script.find('\0') != std::string_view::npos ||
          !s_retrokit_achievements.setRichPresence(std::string(script).c_str()))
      {
        s_retrokit_achievements.clear();
        return false;
      }
      break; // Presence is the final record and may contain newlines.
    }
    const auto nl = data.find('\n');
    auto line = data.substr(0, nl);
    const bool is_board = line.substr(0, 2) == "L ";
    if (is_board) line.remove_prefix(2);
    const auto end_id = line.find(' ');
    unsigned id{};
    if (end_id == std::string_view::npos || !ParseRetroKitNumber(line.substr(0, end_id), id) ||
        line.find('\0') != std::string_view::npos ||
        !(is_board ? s_retrokit_achievements.addLeaderboard(id, std::string(line.substr(end_id + 1)).c_str()) :
                     s_retrokit_achievements.add(id, std::string(line.substr(end_id + 1)).c_str())))
    {
      s_retrokit_achievements.clear();
      return false;
    }
    if (nl == std::string_view::npos)
      break;
    data.remove_prefix(nl + 1);
  }
  s_retrokit_achievements.enable();
  return true;
}

void HandleRetroKitAchievementCommand(std::string_view command)
{
  const auto space = command.find(' ');
  if (space == std::string_view::npos)
    return;
  const auto action = command.substr(0, space);
  const auto rest = command.substr(space + 1);
  const auto newline = rest.find('\n');
  unsigned request{};
  if (!ParseRetroKitNumber(rest.substr(0, newline), request))
    return;
  std::string response = std::to_string(request) + ":";
  if (action == "retrokit-ra-config")
  {
    response += newline != std::string_view::npos && ConfigureRetroKitRules(rest.substr(newline + 1))
                    ? "1" : "0";
    gcw_notify("retrokit-ra-control", response.c_str());
  }
  else if (action == "retrokit-ra-clear")
  {
    s_retrokit_achievements.clear();
    response += "1";
    gcw_notify("retrokit-ra-control", response.c_str());
  }
  else if (action == "retrokit-ra-presence")
  {
    response += s_retrokit_achievements.richPresence();
    gcw_notify("retrokit-ra-presence", response.c_str());
  }
  else if (action == "retrokit-ra-boards")
  {
    const auto stream = s_retrokit_achievements.takeLeaderboardEvents();
    response += stream.overflow ? "1" : "0";
    for (const auto& event : stream.events)
    {
      response += ";" + std::to_string(event.id) + "," +
                  std::to_string(static_cast<unsigned>(event.type)) + "," +
                  std::to_string(event.value);
    }
    gcw_notify("retrokit-ra-boards", response.c_str());
  }
  else if (action == "retrokit-ra-drain")
  {
    const auto events = s_retrokit_achievements.takeTriggered();
    for (const auto id : events)
    {
      if (response.back() != ':')
        response.push_back(',');
      response += std::to_string(id);
    }
    gcw_notify("retrokit-ra-events", response.c_str());
  }
}
} // namespace

void RetroKitRunDolphinAchievementFrame(Core::System& system)
{
  if (!system.IsWii())
    s_retrokit_achievements.frame(&ReadRetroKitAchievementMemory, &system);
}
