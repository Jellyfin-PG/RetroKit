#include "retrokit_achievement_runtime.h"

#include <cassert>
#include <cstring>
#include <vector>

struct Memory { uint8_t bytes[8]{}; unsigned byteZeroReads = 0; unsigned wordZeroReads = 0; };
static bool read(void* context, uint32_t address, uint8_t* data, uint32_t count) {
  auto& mem = *static_cast<Memory*>(context);
  if (address > sizeof mem.bytes || count > sizeof mem.bytes - address) return false;
  if (address == 0 && count == 1) ++mem.byteZeroReads;
  if (address == 0 && count == 4) ++mem.wordZeroReads;
  std::memcpy(data, mem.bytes + address, count);
  return true;
}

int main() {
  retrokit::AchievementRuntime runtime;
  Memory mem;
  assert(!runtime.add(99, "not a rule"));
  assert(runtime.add(1, "0xH000000=1"));
  assert(!runtime.add(1, "0xH000000=2"));
  runtime.enable();
  runtime.frame(read, &mem);
  assert(runtime.takeTriggered().empty());
  mem.bytes[0] = 1;
  runtime.frame(read, &mem);
  // Restoring a save after the trigger must not discard the earned event.
  runtime.resetProgress();
  assert((runtime.takeTriggered() == std::vector<uint32_t>{1}));
  runtime.resetProgress();
  mem.bytes[0] = 0;
  runtime.frame(read, &mem);
  mem.bytes[0] = 1;
  runtime.frame(read, &mem);
  assert(runtime.takeTriggered().empty());

  runtime.clear();
  assert(runtime.add(2, "0xH000000=1_0xH00FFFF=0"));
  runtime.enable();
  mem.bytes[0] = 0;
  runtime.frame(read, &mem);
  mem.bytes[0] = 1;
  runtime.frame(read, &mem);
  assert(runtime.takeTriggered().empty());

  runtime.clear();
  assert(runtime.add(3, "0xI000002=4660"));
  runtime.enable();
  runtime.frame(read, &mem);
  mem.bytes[2] = 0x12;
  mem.bytes[3] = 0x34;
  runtime.frame(read, &mem);
  assert((runtime.takeTriggered() == std::vector<uint32_t>{3}));

  // A bad direct reference and a bad effective address must not reset a
  // three-frame hit counter for an unrelated achievement. This also checks
  // that an unavailable value cannot masquerade as a matching zero.
  runtime.clear();
  assert(runtime.add(4, "0xH000000=1.3."));
  assert(runtime.add(5, "0xH000000=1_0xH00FFFF=0"));
  assert(runtime.add(6, "I:0xH000004_0xH000006=0_0xH000000=1"));
  assert(runtime.add(7, "0xH000000=2"));
  assert(runtime.add(8, "0xX000000=2"));
  runtime.enable();
  mem.bytes[0] = 0;
  mem.bytes[4] = 40;
  runtime.frame(read, &mem);
  assert(runtime.takeTriggered().empty());
  mem.bytes[0] = 1;
  for (int frame = 0; frame < 2; ++frame) {
    mem.byteZeroReads = mem.wordZeroReads = 0;
    runtime.frame(read, &mem);
    assert(runtime.takeTriggered().empty());
    // Active rules reading the same address and width share the result,
    // while a different width keeps its own cache entry.
    assert(mem.byteZeroReads == 1);
    assert(mem.wordZeroReads == 1);
  }
  runtime.frame(read, &mem);
  assert((runtime.takeTriggered() == std::vector<uint32_t>{4}));
  for (int frame = 0; frame < 3; ++frame) {
    runtime.frame(read, &mem);
    assert(runtime.takeTriggered().empty());
  }
  // Recovery must require a valid false-to-true transition, not old hits
  // or a fictitious zero from the invalid pointer frames.
  mem.bytes[4] = 0;
  mem.bytes[6] = 1;
  runtime.frame(read, &mem);
  assert(runtime.takeTriggered().empty());
  mem.bytes[6] = 0;
  runtime.frame(read, &mem);
  assert((runtime.takeTriggered() == std::vector<uint32_t>{6}));

  using EventType = retrokit::AchievementRuntime::BoardEventType;
  const auto* board = "STA:0xH00=1::CAN:0xH00=2::SUB:0xH00=3::VAL:0xH02";
  runtime.clear();
  assert(runtime.addLeaderboard(10, board));
  assert(!runtime.addLeaderboard(10, board));
  assert(!runtime.addLeaderboard(20, "not a leaderboard"));
  assert(runtime.setRichPresence("Format:V\nFormatType=VALUE\n\nDisplay:\nScore @V(0xH0002)"));
  assert(!runtime.setRichPresence("not a Rich Presence definition"));
  runtime.enable();
  assert(!runtime.addLeaderboard(20, board));
  mem.bytes[2] = 17;
  mem.bytes[0] = 0;
  runtime.frame(read, &mem);
  assert(runtime.richPresence() == "Score 17");
  assert(runtime.takeLeaderboardEvents().events.empty());
  mem.bytes[0] = 1;
  runtime.frame(read, &mem);
  auto events = runtime.takeLeaderboardEvents();
  assert(!events.overflow && events.events.size() == 1);
  assert(events.events[0].type == EventType::Started && events.events[0].id == 10);
  mem.bytes[2] = 25;
  mem.bytes[0] = 3;
  runtime.frame(read, &mem);
  events = runtime.takeLeaderboardEvents();
  assert(events.events.size() == 1);
  assert(events.events[0].type == EventType::Finished && events.events[0].value == 25);
  runtime.frame(read, &mem);
  assert(runtime.takeLeaderboardEvents().events.empty());

  mem.bytes[0] = 0;
  runtime.frame(read, &mem);
  mem.bytes[0] = 1;
  runtime.frame(read, &mem);
  assert(runtime.takeLeaderboardEvents().events[0].type == EventType::Started);
  mem.bytes[0] = 2;
  runtime.frame(read, &mem);
  assert(runtime.takeLeaderboardEvents().events[0].type == EventType::Canceled);

  mem.bytes[0] = 0;
  runtime.frame(read, &mem);
  mem.bytes[0] = 1;
  runtime.frame(read, &mem);
  assert(runtime.takeLeaderboardEvents().events[0].type == EventType::Started);
  runtime.resetProgress();
  assert(runtime.richPresence().empty());
  assert(runtime.takeLeaderboardEvents().events[0].type == EventType::Canceled);
  mem.bytes[0] = 3;
  runtime.frame(read, &mem);
  assert(runtime.takeLeaderboardEvents().events.empty());

  runtime.clear();
  assert(runtime.richPresence().empty());
  assert(runtime.addLeaderboard(11, "STA:0xH00=1::CAN:0xH00=2::SUB:0xH00=3::VAL:0xHFFFF"));
  assert(runtime.setRichPresence("Format:V\nFormatType=VALUE\n\nDisplay:\nScore @V(0xHFFFF)"));
  runtime.enable();
  for (auto value : {0, 1, 3}) {
    mem.bytes[0] = static_cast<uint8_t>(value);
    runtime.frame(read, &mem);
    assert(runtime.richPresence().empty());
    assert(runtime.takeLeaderboardEvents().events.empty());
  }

  runtime.clear();
  assert(runtime.addLeaderboard(12, board));
  runtime.enable();
  for (int run = 0; run < 514; ++run) {
    for (auto value : {0, 1, 3}) {
      mem.bytes[0] = static_cast<uint8_t>(value);
      runtime.frame(read, &mem);
    }
  }
  events = runtime.takeLeaderboardEvents();
  assert(events.overflow && events.events.empty());
  assert(runtime.takeLeaderboardEvents().overflow);
  runtime.clear();
  assert(!runtime.takeLeaderboardEvents().overflow);
}
