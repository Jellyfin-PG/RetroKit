#include "retrokit_achievement_runtime.h"

#include <algorithm>
#include <array>
#include <cstring>
#include <utility>

namespace retrokit {
namespace {
constexpr size_t maxRuleLength = 32768;
constexpr size_t maxRules = 2048;
constexpr size_t readSlots = 1024;
constexpr size_t maxBoards = 256;
constexpr size_t maxBoardEvents = 1024;
constexpr size_t maxPresenceLength = 128 * 1024;
constexpr size_t maxParsedScript = 1024 * 1024;
constexpr size_t maxAllParsedBoards = 4 * 1024 * 1024;
constexpr size_t presenceBufferLength = 256;
}

struct AchievementRuntime::Frame {
  struct Sample {
    uint32_t epoch = 0;
    uint32_t address = 0;
    uint32_t value = 0;
    uint8_t length = 0;
    bool valid = false;
  };

  Read read = nullptr;
  void* data = nullptr;
  bool valid = true;
  uint32_t epoch = 0;
  // Cache the complete address/width key, including failed reads. Collisions
  // replace a slot, so per-frame work stays bounded and allocation-free.
  std::array<Sample, readSlots> samples{};

  void begin(Read reader, void* memory) {
    read = reader;
    data = memory;
    if (++epoch == 0) {
      for (auto& sample : samples) sample.epoch = 0;
      epoch = 1;
    }
  }
};

struct AchievementRuntime::Rule {
  uint32_t id;
  std::vector<uint8_t> buffer;
  std::vector<uint8_t> baseline;
  rc_trigger_t* trigger = nullptr;
  bool awarded = false;

  // Both the parsed condition graph and its memory references are stored
  // in this buffer. Restore into the same allocation so all pointers stay
  // valid, and so a failed read cannot leave synthetic delta values behind.
  void reset() {
    std::memcpy(buffer.data(), baseline.data(), baseline.size());
  }
};

struct AchievementRuntime::Leaderboard {
  uint32_t id;
  std::vector<uint8_t> buffer;
  std::vector<uint8_t> baseline;
  rc_lboard_t* parsed;
  int state = RC_LBOARD_STATE_WAITING;

  void reset() {
    std::memcpy(buffer.data(), baseline.data(), baseline.size());
    state = RC_LBOARD_STATE_WAITING;
  }
};

struct AchievementRuntime::RichPresence {
  std::vector<uint8_t> buffer;
  std::vector<uint8_t> baseline;
  rc_richpresence_t* parsed = nullptr;
  std::array<char, presenceBufferLength> text{};

  void reset() {
    std::memcpy(buffer.data(), baseline.data(), baseline.size());
    text.fill(0);
  }
};

AchievementRuntime::AchievementRuntime() : currentFrame(std::make_unique<Frame>()) {}
AchievementRuntime::~AchievementRuntime() = default;

void AchievementRuntime::clear() {
  std::lock_guard<std::mutex> lock(mutex);
  enabled = false;
  rules.clear();
  triggered.clear();
  boards.clear();
  presence.reset();
  boardEvents = {};
}

bool AchievementRuntime::add(uint32_t id, const char* rule) {
  std::lock_guard<std::mutex> lock(mutex);
  if (enabled || !id || !rule || !*rule || std::strlen(rule) > maxRuleLength ||
      rules.size() >= maxRules ||
      std::any_of(rules.begin(), rules.end(), [id](const Rule& entry) { return entry.id == id; })) {
    return false;
  }

  // Parse each rule using the official evaluator's public trigger API.
  // A single shared runtime updates all memory references before evaluation,
  // so it cannot attribute a failed read to its rule (especially indirect reads).
  const int size = rc_trigger_size(rule);
  if (size <= 0) return false;
  Rule entry{id, std::vector<uint8_t>(static_cast<size_t>(size)), {}};
  entry.trigger = rc_parse_trigger(entry.buffer.data(), rule, nullptr, 0);
  if (!entry.trigger) return false;
  entry.baseline = entry.buffer;
  rules.push_back(std::move(entry));
  return true;
}

bool AchievementRuntime::addLeaderboard(uint32_t id, const char* rule) {
  std::lock_guard<std::mutex> lock(mutex);
  if (enabled || !id || !rule || !*rule || std::strlen(rule) > maxRuleLength ||
      boards.size() >= maxBoards ||
      std::any_of(boards.begin(), boards.end(), [id](const Leaderboard& board) {
        return board.id == id;
      })) return false;

  const int size = rc_lboard_size(rule);
  if (size <= 0 || static_cast<size_t>(size) > maxParsedScript) return false;
  size_t total = static_cast<size_t>(size);
  for (const auto& board : boards) total += board.buffer.size();
  if (total > maxAllParsedBoards) return false;
  Leaderboard entry{id, std::vector<uint8_t>(static_cast<size_t>(size)), {}, nullptr};
  entry.parsed = rc_parse_lboard(entry.buffer.data(), rule, nullptr, 0);
  if (!entry.parsed) return false;
  entry.baseline = entry.buffer;
  boards.push_back(std::move(entry));
  return true;
}

bool AchievementRuntime::setRichPresence(const char* script) {
  std::lock_guard<std::mutex> lock(mutex);
  if (enabled || !script || !*script || std::strlen(script) > maxPresenceLength)
    return false;
  const int size = rc_richpresence_size(script);
  if (size <= 0 || static_cast<size_t>(size) > maxParsedScript) return false;
  auto entry = std::make_unique<RichPresence>();
  entry->buffer.resize(static_cast<size_t>(size));
  entry->parsed = rc_parse_richpresence(entry->buffer.data(), script, nullptr, 0);
  if (!entry->parsed) return false;
  entry->baseline = entry->buffer;
  presence = std::move(entry);
  return true;
}

void AchievementRuntime::recordBoardEvent(BoardEvent event) {
  if (boardEvents.overflow) return;
  if (boardEvents.events.size() >= maxBoardEvents) {
    // Disable this leaderboard stream until the title is reconfigured. A
    // consumer must not submit results from a stream with missing events.
    boardEvents.events.clear();
    boardEvents.overflow = true;
    return;
  }
  boardEvents.events.push_back(event);
}

AchievementRuntime::BoardEvents AchievementRuntime::takeLeaderboardEvents() {
  std::lock_guard<std::mutex> lock(mutex);
  BoardEvents result;
  result.overflow = boardEvents.overflow;
  result.events.swap(boardEvents.events);
  return result;
}

std::string AchievementRuntime::richPresence() {
  std::lock_guard<std::mutex> lock(mutex);
  return presence ? std::string(presence->text.data()) : std::string();
}

void AchievementRuntime::enable() {
  std::lock_guard<std::mutex> lock(mutex);
  enabled = !rules.empty() || !boards.empty() || presence != nullptr;
}

void AchievementRuntime::resetProgress() {
  std::lock_guard<std::mutex> lock(mutex);
  for (auto& rule : rules) {
    if (!rule.awarded) rule.reset();
  }
  for (auto& board : boards) {
    if (board.state == RC_LBOARD_STATE_STARTED)
      recordBoardEvent({board.id, BoardEventType::Canceled, 0});
    board.reset();
  }
  if (presence) presence->reset();
  // Keep events already earned before the restore; the browser may not have drained them yet.
}

uint32_t RC_CCONV AchievementRuntime::peek(uint32_t address, uint32_t bytes, void* context) {
  auto& frame = *static_cast<Frame*>(context);
  uint8_t raw[4]{};
  if (!bytes || bytes > sizeof raw) {
    frame.valid = false;
    return 0;
  }

  const uint32_t hash = address * 0x9e3779b1u ^ bytes * 0x85ebca6bu;
  auto& sample = frame.samples[(hash ^ (hash >> 16)) % readSlots];
  if (sample.epoch != frame.epoch || sample.address != address || sample.length != bytes) {
    sample = {frame.epoch, address, 0, static_cast<uint8_t>(bytes),
              frame.read(frame.data, address, raw, bytes)};
    if (sample.valid) {
      for (uint32_t i = 0; i < bytes; ++i) sample.value |= uint32_t(raw[i]) << (i * 8);
    }
  }
  if (!sample.valid) frame.valid = false;
  return sample.value;
}

void AchievementRuntime::frame(Read read, void* data) {
  if (!enabled || !read) return;
  std::lock_guard<std::mutex> lock(mutex);
  if (!enabled) return;

  auto& eval = *currentFrame;
  eval.begin(read, data);
  // Follow rc_runtime_do_frame's reverse activation order.
  for (auto it = rules.rbegin(); it != rules.rend(); ++it) {
    auto& rule = *it;
    if (rule.awarded) continue;
    eval.valid = true;
    const int state = rc_evaluate_trigger(rule.trigger, peek, &eval, nullptr);
    if (!eval.valid) {
      rule.reset();
    } else if (state == RC_TRIGGER_STATE_TRIGGERED) {
      triggered.push_back(rule.id);
      rule.awarded = true;
    }
  }

  for (auto& board : boards) {
    if (boardEvents.overflow) break;
    int32_t value = 0;
    eval.valid = true;
    const int previous = board.state;
    const int state = rc_evaluate_lboard(board.parsed, &value, peek, &eval, nullptr);
    if (!eval.valid) {
      if (previous == RC_LBOARD_STATE_STARTED)
        recordBoardEvent({board.id, BoardEventType::Canceled, 0});
      board.reset();
      continue;
    }
    board.state = state;
    if (state == previous) continue;
    if (state == RC_LBOARD_STATE_STARTED)
      recordBoardEvent({board.id, BoardEventType::Started, value});
    else if (state == RC_LBOARD_STATE_CANCELED && previous == RC_LBOARD_STATE_STARTED)
      recordBoardEvent({board.id, BoardEventType::Canceled, value});
    else if (state == RC_LBOARD_STATE_TRIGGERED)
      recordBoardEvent({board.id, BoardEventType::Finished, value});
  }

  if (presence) {
    eval.valid = true;
    const auto length = rc_evaluate_richpresence(presence->parsed, presence->text.data(),
        presence->text.size(), peek, &eval, nullptr);
    if (!eval.valid) presence->reset();
    else if (length < 0 || static_cast<size_t>(length) >= presence->text.size())
      presence->text.fill(0);
  }
}

std::vector<uint32_t> AchievementRuntime::takeTriggered() {
  std::lock_guard<std::mutex> lock(mutex);
  std::vector<uint32_t> out;
  out.swap(triggered);
  return out;
}
} // namespace retrokit
