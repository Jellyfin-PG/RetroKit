#pragma once

#include <algorithm>
#include <array>
#include <atomic>
#include <chrono>
#include <cstdint>
#include <future>
#include <utility>
#include "AppConfig.h"
#include "PS2VM_Preferences.h"
#include "../../retrokit_frame_counter.h"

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
	function("retrokitDiscWorkerProtocol", +[]() { return 1; });
	function("retrokitGetMemoryCardPath", +[](unsigned slot) -> std::string {
		if(!g_virtualMachine || slot > 1) return {};
		const auto* preference = slot == 0 ? PREF_PS2_MC0_DIRECTORY : PREF_PS2_MC1_DIRECTORY;
		return CAppConfig::GetInstance().GetPreferencePath(preference).string();
	});
	function("retrokitBeginState", +[](std::string path, bool load) {
		if(!g_virtualMachine || stateJob.valid()) return false;
		stateJob = load ? g_virtualMachine->LoadState(path) : g_virtualMachine->SaveState(path);
		return true;
	});
	function("retrokitPollState", +[]() {
		if(!stateJob.valid()) return -1;
		if(stateJob.wait_for(std::chrono::seconds(0)) != std::future_status::ready) return 0;
		return stateJob.get() ? 1 : -1;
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
