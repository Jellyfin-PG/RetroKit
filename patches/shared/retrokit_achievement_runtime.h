#pragma once

#include "rc_runtime_types.h"

#include <atomic>
#include <cstdint>
#include <memory>
#include <mutex>
#include <string>
#include <vector>

namespace retrokit {
class AchievementRuntime {
public:
  // Return a complete read in RetroAchievements address space, in guest byte order.
  using Read = bool (*)(void*, uint32_t, uint8_t*, uint32_t);

  AchievementRuntime();
  ~AchievementRuntime();
  AchievementRuntime(const AchievementRuntime&) = delete;
  AchievementRuntime& operator=(const AchievementRuntime&) = delete;

  // Clear, add rules, then enable. A title change must call clear before boot.
  void clear();
  bool add(uint32_t id, const char* rule);
  enum class BoardEventType : uint8_t { Started, Canceled, Finished };
  struct BoardEvent { uint32_t id; BoardEventType type; int32_t value; };
  struct BoardEvents { std::vector<BoardEvent> events; bool overflow = false; };

  bool addLeaderboard(uint32_t id, const char* rule);
  bool setRichPresence(const char* script);
  BoardEvents takeLeaderboardEvents();
  std::string richPresence();
  void enable();
  // Clear progress after reset or state load without rearming awarded triggers.
  void resetProgress();
  void frame(Read read, void* data);
  std::vector<uint32_t> takeTriggered();

private:
  struct Frame;
  struct Rule;
  struct Leaderboard;
  struct RichPresence;
  static uint32_t RC_CCONV peek(uint32_t address, uint32_t bytes, void* context);

  std::unique_ptr<Frame> currentFrame;
  std::vector<Rule> rules;
  std::vector<Leaderboard> boards;
  std::unique_ptr<RichPresence> presence;
  BoardEvents boardEvents;
  void recordBoardEvent(BoardEvent event);
  std::atomic<bool> enabled{false};
  std::mutex mutex;
  std::vector<uint32_t> triggered;
};
} // namespace retrokit
