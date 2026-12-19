// SPDX-License-Identifier: GPL-2.0-or-later
// Host-thread-only disc identification. The CPU's mounted reader has a separate cache.
#pragma once

#include <algorithm>
#include <array>
#include <cstdint>
#include <cstring>
#include <limits>
#include <memory>
#include <optional>
#include <string>

#include "DiscIO/Blob.h"
#include "rcheevos/include/rc_hash.h"

namespace
{
struct RetroKitDiscCursor
{
  DiscIO::BlobReader& reader;
  std::int64_t offset = 0;
  bool io_error = false;
};

std::unique_ptr<DiscIO::BlobReader> s_retrokit_disc_reader;
std::optional<std::string> s_retrokit_disc_hash;
thread_local RetroKitDiscCursor* s_retrokit_hash_cursor = nullptr;

void* RetroKitOpenHashReader(const char*)
{
  return s_retrokit_hash_cursor;
}

void RetroKitSeekHashReader(void* handle, std::int64_t delta, int origin)
{
  auto& cursor = *static_cast<RetroKitDiscCursor*>(handle);
  const auto size = static_cast<std::int64_t>(cursor.reader.GetDataSize());
  const auto base = origin == SEEK_SET ? 0 : origin == SEEK_CUR ? cursor.offset :
                    origin == SEEK_END ? size : -1;
  if (base < 0 || delta < -base || delta > size - base)
  {
    cursor.io_error = true;
    return;
  }
  cursor.offset = base + delta;
}

std::int64_t RetroKitTellHashReader(void* handle)
{
  return static_cast<RetroKitDiscCursor*>(handle)->offset;
}

std::size_t RetroKitReadHashReader(void* handle, void* buffer, std::size_t length)
{
  auto& cursor = *static_cast<RetroKitDiscCursor*>(handle);
  const auto offset = static_cast<std::uint64_t>(cursor.offset);
  if (cursor.io_error || offset > cursor.reader.GetDataSize() ||
      length > cursor.reader.GetDataSize() - offset ||
      !cursor.reader.Read(offset, length, static_cast<std::uint8_t*>(buffer)))
  {
    // Some tagged rcheevos paths do not propagate a short read. Do not let
    // them digest uninitialized data or accept a successful identification.
    std::memset(buffer, 0, length);
    cursor.io_error = true;
    return 0;
  }
  cursor.offset += static_cast<std::int64_t>(length);
  return length;
}

void RetroKitCloseHashReader(void*) {}

bool RetroKitCheckGameCubeDisc(DiscIO::BlobReader& reader)
{
  constexpr std::uint64_t header_limit = 1024 * 1024;
  constexpr std::uint64_t executable_limit = 128 * 1024 * 1024;
  const auto disc_size = reader.GetDataSize();
  if (disc_size > std::numeric_limits<std::int64_t>::max())
    return false;

  const auto magic = reader.ReadSwapped<std::uint32_t>(0x1c);
  const auto dol = reader.ReadSwapped<std::uint32_t>(0x420);
  const auto apploader = reader.ReadSwapped<std::uint32_t>(0x2454);
  const auto trailer = reader.ReadSwapped<std::uint32_t>(0x2458);
  if (!magic || *magic != 0xc2339f3d || !dol || !apploader || !trailer)
    return false;

  const auto header_size = std::min(header_limit, std::uint64_t{0x2460} + *apploader + *trailer);
  std::array<std::uint8_t, 0xd8> dol_header{};
  if (*dol < header_size || *dol > disc_size || disc_size - *dol < dol_header.size() ||
      !reader.Read(*dol, dol_header.size(), dol_header.data()))
    return false;

  const auto read_u32 = [&dol_header](unsigned offset) {
    return (std::uint32_t{dol_header[offset]} << 24) |
           (std::uint32_t{dol_header[offset + 1]} << 16) |
           (std::uint32_t{dol_header[offset + 2]} << 8) | dol_header[offset + 3];
  };
  std::uint64_t total_size = 0;
  for (unsigned i = 0; i < 18; ++i)
  {
    const auto size = read_u32(0x90 + i * 4);
    if (!size)
      continue;
    // The pinned rcheevos GameCube matcher reads the listed disc offsets directly.
    const auto offset = std::uint64_t{read_u32(i * 4)};
    total_size += size;
    if (total_size > executable_limit || offset > disc_size || size > disc_size - offset)
      return false;
  }
  return total_size != 0;
}

std::string RetroKitCalculateDiscHash(DiscIO::BlobReader& reader)
{
  if (!RetroKitCheckGameCubeDisc(reader))
    return {};

  RetroKitDiscCursor cursor{reader};
  s_retrokit_hash_cursor = &cursor;
  rc_hash_iterator_t iterator{};
  rc_hash_initialize_iterator(&iterator, "mounted-disc.iso", nullptr, 0);
  iterator.callbacks.filereader = {&RetroKitOpenHashReader, &RetroKitSeekHashReader,
                                  &RetroKitTellHashReader, &RetroKitReadHashReader,
                                  &RetroKitCloseHashReader};
  char hash[33]{};
  const bool ok = rc_hash_generate(hash, RC_CONSOLE_GAMECUBE, &iterator) != 0;
  rc_hash_destroy_iterator(&iterator);
  s_retrokit_hash_cursor = nullptr;
  return ok && !cursor.io_error ? hash : "";
}
} // namespace

static void RetroKitResetDiscHash()
{
  s_retrokit_disc_reader.reset();
  s_retrokit_disc_hash.reset();
}

static void RetroKitIdentifyDisc(unsigned request_id)
{
  if (!s_retrokit_disc_hash && s_retrokit_disc_reader)
  {
    s_retrokit_disc_hash = RetroKitCalculateDiscHash(*s_retrokit_disc_reader);
    s_retrokit_disc_reader.reset();
  }
  const auto reply = std::to_string(request_id) + ":" + s_retrokit_disc_hash.value_or("");
  gcw_notify("retrokit-ra-hash", reply.c_str());
}
