#pragma once

#include <algorithm>
#include <array>
#include <atomic>
#include <chrono>
#include <cstdint>
#include <cstring>
#include <future>
#include <utility>
#include "AppConfig.h"
#include "PS2VM_Preferences.h"
#include "../../retrokit_frame_counter.h"
#include "retrokit_achievement_runtime.h"

// Supplied by the pinned PS2WEB frontend. Retain its legacy embind API.
int getTotalFrames();
RETROKIT_EXPORT_FRAME_COUNT(getTotalFrames())

// Included by the pinned standalone frontend after its VM global is defined.
namespace
{
	using Button = PS2::CControllerInfo::BUTTON;
	constexpr unsigned PAD_COUNT = 2;
	constexpr std::array<Button, 16> RETRO_BUTTONS = {
	    Button::CROSS, Button::SQUARE, Button::SELECT, Button::START,
	    Button::DPAD_UP, Button::DPAD_DOWN, Button::DPAD_LEFT, Button::DPAD_RIGHT,
	    Button::CIRCLE, Button::TRIANGLE, Button::L1, Button::R1,
	    Button::L2, Button::R2, Button::L3, Button::R3,
	};
	struct Pad
	{
		std::atomic<bool> active{false};
		std::atomic<uint32_t> buttons{0};
		std::array<std::atomic<int>, 4> axes{};
	};
	std::array<Pad, PAD_COUNT> pads{};
	std::future<bool> stateJob;
	retrokit::AchievementRuntime achievementRuntime;
	std::atomic<bool> achievementStateLoading{false};

	bool readAchievementBytes(void* context, uint32_t address, uint8_t* target, uint32_t length)
	{
		constexpr uint32_t scratchBase = PS2::EE_BASE_RAM_SIZE;
		constexpr uint32_t limit = scratchBase + PS2::EE_SPR_SIZE;
		const auto* ee = static_cast<const Ee::CSubSystem*>(context);
		if(!ee || address >= limit || length > limit - address) return false;
		if(address < scratchBase)
		{
			if(!ee->m_ram) return false;
			const auto mainLength = std::min(length, scratchBase - address);
			std::memcpy(target, ee->m_ram + address, mainLength);
			target += mainLength;
			address += mainLength;
			length -= mainLength;
		}
		if(length)
		{
			if(!ee->m_spr) return false;
			std::memcpy(target, ee->m_spr + (address - scratchBase), length);
		}
		return true;
	}

	class RetroKitPadHandler final : public CPH_GenericInput
	{
	public:
		void Update(uint8* ram) override
		{
			CPH_GenericInput::Update(ram); // Preserve the native keyboard bindings.
			for(unsigned port = 0; port < pads.size(); ++port)
			{
				const auto& pad = pads[port];
				if(!pad.active.load()) continue;
				const auto buttons = pad.buttons.load();
				for(auto* target : m_interfaces)
				{
					for(unsigned id = 0; id < RETRO_BUTTONS.size(); ++id)
						target->SetButtonState(port, RETRO_BUTTONS[id], (buttons & (1U << id)) != 0, ram);
					for(unsigned axis = 0; axis < pad.axes.size(); ++axis)
						target->SetAxisState(port, static_cast<Button>(axis),
						    static_cast<uint8>((pad.axes[axis].load() + 32768) >> 8), ram);
				}
			}
		}
	};
}

// Called by CPS2VM::OnNewFrame on the EE emulation thread, not the GS worker.
void retrokitPlayAchievementFrame()
{
	if(!achievementStateLoading.load() && g_virtualMachine && g_virtualMachine->m_ee)
		achievementRuntime.frame(readAchievementBytes, g_virtualMachine->m_ee.get());
}

EMSCRIPTEN_BINDINGS(RetroKitPlay)
{
	using namespace emscripten;
	function("retrokitGetRamPointer", +[]() -> uint32_t {
		const auto* ee = g_virtualMachine ? g_virtualMachine->m_ee.get() : nullptr;
		return ee ? static_cast<uint32_t>(reinterpret_cast<uintptr_t>(ee->m_ram)) : 0;
	});
	function("retrokitGetRamSize", +[]() -> uint32_t {
		return g_virtualMachine && g_virtualMachine->m_ee && g_virtualMachine->m_ee->m_ram
		    ? PS2::EE_BASE_RAM_SIZE : 0;
	});
	function("retrokitGetScratchpadPointer", +[]() -> uint32_t {
		const auto* ee = g_virtualMachine ? g_virtualMachine->m_ee.get() : nullptr;
		return ee ? static_cast<uint32_t>(reinterpret_cast<uintptr_t>(ee->m_spr)) : 0;
	});
	function("retrokitClearAchievements", +[]() { achievementRuntime.clear(); });
	function("retrokitAddAchievement", +[](uint32_t id, const std::string& rule) {
		return achievementRuntime.add(id, rule.c_str());
	});
	function("retrokitAddLeaderboard", +[](uint32_t id, const std::string& rule) {
        return !stateJob.valid() && achievementRuntime.addLeaderboard(id, rule.c_str());
    });
    function("retrokitSetRichPresence", +[](const std::string& script) {
        return !stateJob.valid() && achievementRuntime.setRichPresence(script.c_str());
    });
    function("retrokitGetRichPresence", +[]() { return achievementRuntime.richPresence(); });
    function("retrokitTakeLeaderboardEvents", +[]() {
        const auto stream = achievementRuntime.takeLeaderboardEvents();
        auto result = val::object();
        auto events = val::array();
        for(unsigned i = 0; i < stream.events.size(); ++i)
        {
            const auto& event = stream.events[i];
            auto entry = val::object();
            entry.set("id", event.id);
            entry.set("type", static_cast<unsigned>(event.type));
            entry.set("value", event.value);
            events.set(i, entry);
        }
        result.set("events", events);
        result.set("overflow", stream.overflow);
        return result;
    });
	function("retrokitEnableAchievements", +[]() { achievementRuntime.enable(); });
	function("retrokitTakeAchievementUnlocks", +[]() {
		auto array = val::array();
		const auto unlocked = achievementRuntime.takeTriggered();
		for(unsigned index = 0; index < unlocked.size(); ++index)
			array.set(index, unlocked[index]);
		return array;
	});
	function("retrokitRestrictSession", +[]() {
        if(!g_virtualMachine || stateJob.valid() || !s_retrokitSession.request()) return false;
        setFrameLimit(1);
        setLimiterMode(0);
        return true;
    });
	function("retrokitDiscWorkerProtocol", +[]() { return 1; });
	function("retrokitGetMemoryCardPath", +[](unsigned slot) -> std::string {
		if(!g_virtualMachine || slot > 1) return {};
		const auto* preference = slot == 0 ? PREF_PS2_MC0_DIRECTORY : PREF_PS2_MC1_DIRECTORY;
		return CAppConfig::GetInstance().GetPreferencePath(preference).string();
	});
	function("retrokitBeginState", +[](std::string path, bool load) {
		if(!g_virtualMachine || stateJob.valid() || !s_retrokitSession.allowsStateOperation(load)) return false;
		if(load)
		{
			achievementStateLoading.store(true);
			achievementRuntime.resetProgress();
		}
		stateJob = load ? g_virtualMachine->LoadState(path) : g_virtualMachine->SaveState(path);
		return true;
	});
	function("retrokitPollState", +[]() {
		if(!stateJob.valid()) return -1;
		if(stateJob.wait_for(std::chrono::seconds(0)) != std::future_status::ready) return 0;
		const bool success = stateJob.get();
		if(achievementStateLoading.load())
		{
			achievementRuntime.resetProgress();
			achievementStateLoading.store(false);
		}
		return success ? 1 : -1;
	});
	function("retrokitSetButton", +[](unsigned port, unsigned id, bool pressed) {
		if(port >= pads.size() || id >= RETRO_BUTTONS.size()) return;
		auto& pad = pads[port];
		if(pressed) pad.buttons.fetch_or(1U << id);
		else pad.buttons.fetch_and(~(1U << id));
		pad.active.store(true);
	});
	function("retrokitSetAxis", +[](unsigned port, unsigned id, int value) {
		if(port >= pads.size() || id >= pads[port].axes.size()) return;
		pads[port].axes[id].store(std::clamp(value, -32768, 32767));
		pads[port].active.store(true);
	});
	function("retrokitResetInput", +[]() {
		for(auto& pad : pads)
		{
			pad.active.store(false);
			pad.buttons.store(0);
			for(auto& axis : pad.axes) axis.store(0);
		}
	});
}
