// SPDX-License-Identifier: GPL-2.0-or-later
// Included by the standalone host before its command dispatcher.
#pragma once

void ReadRetroKitRam(unsigned id, unsigned offset, unsigned length)
{
  auto& system = Core::System::GetInstance();
  const auto fail = [id] {
    gcw_notify("retrokit-ram", (std::to_string(id) + ":0:").c_str());
  };
  constexpr unsigned max_read = 4096;
  if (!Core::IsRunning(system) || system.IsWii() || length > max_read)
  {
    fail();
    return;
  }

  // Queue the copy on Dolphin's CPU thread. Never expose a live RAM pointer
  // to the page or block the worker that services Dolphin's file I/O.
  Core::RunOnCPUThread(system, [&system, id, offset, length, fail] {
    auto& mem = system.GetMemory();
    const auto size = mem.GetRamSizeReal();
    const auto* ram = mem.GetRAM();
    if (!mem.IsInitialized() || !ram || offset > size || length > size - offset)
    {
      fail();
      return;
    }

    constexpr char digits[] = "0123456789abcdef";
    std::string result = std::to_string(id) + ":" + std::to_string(size) + ":";
    result.reserve(result.size() + length * 2);
    for (unsigned i = 0; i < length; ++i)
    {
      const auto byte = ram[offset + i];
      result.push_back(digits[byte >> 4]);
      result.push_back(digits[byte & 15]);
    }
    gcw_notify("retrokit-ram", result.c_str());
  });
}
