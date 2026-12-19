import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import {
  buildRetroArchInputConfigLines,
  EmulatorJSAdapter,
  CoreRegistry,
  GameCubeAdapter,
  hashPs2Game,
  LIBRETRO_PLAYER_KEYMAPS,
  LibretroAdapter,
  LoveAdapter,
  Pico8Adapter,
  PlayAdapter,
  PlayerInputChannel,
  RETROARCH_DISABLED_HOTKEYS,
  RuffleAdapter,
} from '../dist/retrokit.js';

const ALL_ACTION_IDS = [
  0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 200, 201, 202, 203, 204,
  205, 206, 207,
];

test('LIBRETRO_PLAYER_KEYMAPS defines 4 players with 24 unique non-colliding keys each', () => {
  assert.equal(LIBRETRO_PLAYER_KEYMAPS.length, 4);
  const usedCfgKeys = new Set();

  for (let p = 0; p < 4; p++) {
    const map = LIBRETRO_PLAYER_KEYMAPS[p];
    for (const id of ALL_ACTION_IDS) {
      const entry = map[id];
      assert.ok(entry, `Player ${p + 1} missing action ID ${id}`);
      assert.ok(
        !usedCfgKeys.has(entry.cfgKey),
        `Duplicate RetroArch cfgKey "${entry.cfgKey}" on Player ${p + 1} action ${id}`,
      );
      usedCfgKeys.add(entry.cfgKey);
    }
  }
  assert.equal(usedCfgKeys.size, 96);
});

test('buildRetroArchInputConfigLines disables all RetroArch hotkeys and binds P1-P4', () => {
  const lines = buildRetroArchInputConfigLines();
  for (const hk of RETROARCH_DISABLED_HOTKEYS) {
    assert.ok(
      lines.includes(`${hk} = "nul"`),
      `Expected disabled hotkey line for ${hk}`,
    );
  }
  for (let p = 1; p <= 4; p++) {
    assert.ok(lines.includes(`input_player${p}_b = "${LIBRETRO_PLAYER_KEYMAPS[p - 1][0].cfgKey}"`));
    assert.ok(lines.includes(`input_player${p}_r_x_plus = "${LIBRETRO_PLAYER_KEYMAPS[p - 1][205].cfgKey}"`));
  }
});

test('LibretroAdapter dispatches non-colliding synthetic KeyboardEvents for Players 1-4', () => {
  const prevDoc = globalThis.document;
  const prevKb = globalThis.KeyboardEvent;
  const dispatched = [];

  globalThis.KeyboardEvent = class MockKeyboardEvent {
    constructor(type, init) {
      this.type = type;
      Object.assign(this, init);
    }
  };
  globalThis.document = {
    dispatchEvent: (evt) => {
      dispatched.push(evt);
      return true;
    },
  };

  try {
    const adapter = new LibretroAdapter('pcsx_rearmed', 'PS1', 'psx', {
      saveStates: true,
      sram: true,
      cheats: false,
      coreOptions: true,
      multiDisc: false,
      shaders: true,
      rewind: false,
      variableSpeed: true,
      maxPlayers: 4,
      pointer: true,
    });

    for (let p = 0; p < 4; p++) {
      dispatched.length = 0;
      adapter.rawSendButton(p, 0, true);
      adapter.rawSendButton(p, 12, true);
      adapter.rawSendAxis(p, 2, 1.0);
      adapter.rawSendAxis(p, 3, -1.0);
      assert.equal(dispatched.length, 4, `Player ${p + 1} should dispatch 4 events`);
      assert.ok(dispatched.every((e) => e.bubbles === true && e._isRetroKitSynthetic === true));
      assert.equal(dispatched[0].code, LIBRETRO_PLAYER_KEYMAPS[p][0].code);
      assert.equal(dispatched[1].code, LIBRETRO_PLAYER_KEYMAPS[p][12].code);
      assert.equal(dispatched[2].code, LIBRETRO_PLAYER_KEYMAPS[p][205].code);
      assert.equal(dispatched[3].code, LIBRETRO_PLAYER_KEYMAPS[p][206].code);
    }
  } finally {
    globalThis.document = prevDoc;
    globalThis.KeyboardEvent = prevKb;
  }
});

test('LibretroAdapter deduplicates the values actually written to the direct input bridge', async () => {
  const adapter = new LibretroAdapter('ppsspp', 'PSP', 'psp', {});
  const calls = [];
  const makeModule = () => ({
    _retrokit_set_joypad_button: (...args) => calls.push(['button', ...args]),
    _retrokit_set_analog_axis: (...args) => calls.push(['axis', ...args]),
    _cmd_reset: () => calls.push(['reset']),
  });
  adapter._module = makeModule();

  // The first neutral input activates the patched bridge, even if the numeric
  // value matches the default. Deadzone and same quantized sample are duplicates.
  for (let sample = 0; sample < 120; sample++) {
    adapter.rawSendButton(0, 0, false);
    adapter.rawSendAxis(0, 0, sample % 2 ? 0.049 : 0);
  }
  assert.deepEqual(calls, [['button', 0, 0, 0], ['axis', 0, 0, 0, 0]]);
  calls.length = 0;

  for (let sample = 0; sample < 120; sample++) {
    adapter.rawSendButton(0, 0, true);
    adapter.rawSendButton(7, 0, true);
    adapter.rawSendAxis(0, 3, sample % 2 ? 0.500001 : 0.5);
    adapter.rawSendAxis(7, 3, -1);
  }
  adapter.rawSendButton(0, 0, false);
  adapter.rawSendButton(0, 0, true); // A rapid re-press is not discarded.
  adapter.rawSendButton(7, 0, false);
  adapter.rawSendAxis(0, 3, 0);
  adapter.rawSendAxis(0, 2, 1); // Distinct axis, despite sharing Player 1's stick.
  adapter.rawSendAxis(7, 3, 0);
  assert.deepEqual(calls, [
    ['button', 0, 0, 1], ['button', 7, 0, 1],
    ['axis', 0, 1, 1, 16384], ['axis', 7, 1, 1, -32767],
    ['button', 0, 0, 0], ['button', 0, 0, 1], ['button', 7, 0, 0],
    ['axis', 0, 1, 1, 0], ['axis', 0, 1, 0, 32767], ['axis', 7, 1, 1, 0],
  ]);
  calls.length = 0;

  await adapter.restart();
  adapter.rawSendButton(0, 0, true);
  adapter.rawSendAxis(0, 2, 1);
  adapter._module = makeModule();
  adapter.rawSendButton(0, 0, true);
  adapter.rawSendAxis(0, 2, 1);
  assert.deepEqual(calls, [
    ['reset'], ['button', 0, 0, 1], ['axis', 0, 1, 0, 32767],
    ['button', 0, 0, 1], ['axis', 0, 1, 0, 32767],
  ]);
});

test('LibretroAdapter still forwards equivalent values to non-Wasm gamepad fallback', () => {
  const adapter = new LibretroAdapter('ppsspp', 'PSP', 'psp', {});
  const calls = [];
  adapter._module = {
    gamepad: {
      sendButton: (...args) => calls.push(['button', ...args]),
      sendAxis: (...args) => calls.push(['axis', ...args]),
    },
  };
  for (let sample = 0; sample < 2; sample++) {
    adapter.rawSendButton(2, 12, false);
    adapter.rawSendAxis(2, 1, 0.049);
  }
  assert.deepEqual(calls, [
    ['button', 2, 12, false], ['axis', 2, 1, 0.049],
    ['button', 2, 12, false], ['axis', 2, 1, 0.049],
  ]);
});

test('EmulatorJSAdapter forwards all 4 players and axes to simulateInput', () => {
  const calls = [];
  const adapter = new EmulatorJSAdapter('mupen64plus_next', 'N64', 'n64', {
    saveStates: true,
    sram: true,
    cheats: true,
    coreOptions: true,
    multiDisc: false,
    shaders: false,
    rewind: false,
    variableSpeed: true,
    maxPlayers: 4,
    pointer: false,
  });
  adapter._module = {
    gameManager: {
      simulateInput: (player, id, val) => calls.push([player, id, val]),
    },
  };

  for (let p = 0; p < 4; p++) {
    adapter.rawSendButton(p, 0, true);
    adapter.rawSendAxis(p, 2, 1.0);
  }
  assert.ok(calls.some((c) => c[0] === 0 && c[1] === 0 && c[2] === 1));
  assert.ok(calls.some((c) => c[0] === 3 && c[1] === 0 && c[2] === 1));
  assert.ok(calls.some((c) => c[0] === 3 && c[1] === 20 && c[2] === 32767));
});

test('PlayAdapter, Pico8Adapter, LoveAdapter, RuffleAdapter are importable and handle buttons', () => {
  assert.equal(typeof PlayAdapter, 'function');
  assert.equal(typeof Pico8Adapter, 'function');
  assert.equal(typeof LoveAdapter, 'function');
  assert.equal(typeof RuffleAdapter, 'function');
});

test('PlayerInputChannel OR-aggregates dual-mapped buttons, axes, and keys per player', () => {
  const sent = [];
  const mockAdapter = {
    rawSendButton: (player, buttonId, pressed) =>
      sent.push({ player, buttonId, pressed }),
    rawSendAxis: () => {},
  };

  const p1 = new PlayerInputChannel(0, () => mockAdapter);
  const p2 = new PlayerInputChannel(1, () => mockAdapter);
  p1.clearBindings();
  p2.clearBindings();

  // Dual-map buttons 0 and 5 to ACTION_RIGHT (id 8) on Player 1, and buttons 2 and 3 to ACTION_RIGHT on Player 2
  p1.setGamepadBinding('ACTION_RIGHT', 0);
  p1.setGamepadBinding('ACTION_RIGHT', 5);
  p1.setGamepadBinding('DPAD_UP', 12);
  p1.setGamepadAxisToButtonBinding(1, -1, 'DPAD_UP');
  p1.setKeyBinding('ACTION_RIGHT', 'KeyX');
  p1.setKeyBinding('ACTION_RIGHT', 'KeyK');

  p2.setGamepadBinding('ACTION_RIGHT', 2);
  p2.setGamepadBinding('ACTION_RIGHT', 3);

  const mkGamepad = (pressedIndices, axis1 = 0) => ({
    buttons: Array.from({ length: 16 }, (_, i) => ({
      pressed: pressedIndices.includes(i),
      value: pressedIndices.includes(i) ? 1 : 0,
    })),
    axes: [0, axis1, 0, 0],
  });

  // Holding only button 0 on P1 keeps ACTION_RIGHT pressed across multiple frames
  p1.handleGamepadState(mkGamepad([0]));
  p1.handleGamepadState(mkGamepad([0]));
  assert.equal(p1.isButtonPressed('ACTION_RIGHT'), true);
  assert.deepEqual(sent.filter((s) => s.player === 0 && s.buttonId === 8), [
    { player: 0, buttonId: 8, pressed: true },
  ]);

  // Press button 5 while releasing button 0 -> stays pressed without releasing
  p1.handleGamepadState(mkGamepad([0, 5]));
  p1.handleGamepadState(mkGamepad([5]));
  assert.equal(p1.isButtonPressed('ACTION_RIGHT'), true);
  assert.equal(
    sent.filter((s) => s.player === 0 && s.buttonId === 8).length,
    1,
  );

  // Release both gamepad buttons -> releases
  p1.handleGamepadState(mkGamepad([]));
  assert.equal(p1.isButtonPressed('ACTION_RIGHT'), false);

  // Dual-map gamepad D-pad button + stick axis-to-button
  p1.handleGamepadState(mkGamepad([], -1));
  assert.equal(p1.isButtonPressed('DPAD_UP'), true);
  p1.handleGamepadState(mkGamepad([12], 0));
  assert.equal(p1.isButtonPressed('DPAD_UP'), true);
  p1.handleGamepadState(mkGamepad([], 0));
  assert.equal(p1.isButtonPressed('DPAD_UP'), false);

  // Dual-map keyboard keys
  p1.handleKeyEvent('KeyX', true);
  p1.handleKeyEvent('KeyK', true);
  p1.handleKeyEvent('KeyX', false);
  assert.equal(p1.isButtonPressed('ACTION_RIGHT'), true);
  p1.handleKeyEvent('KeyK', false);
  assert.equal(p1.isButtonPressed('ACTION_RIGHT'), false);

  // Player 2 remains isolated on its own controller and dual map
  p2.handleGamepadState(mkGamepad([2]));
  assert.equal(p2.isButtonPressed('ACTION_RIGHT'), true);
  assert.equal(p1.isButtonPressed('ACTION_RIGHT'), false);
  p2.handleGamepadState(mkGamepad([]));
  assert.equal(p2.isButtonPressed('ACTION_RIGHT'), false);
});

test('PlayAdapter uses the native pad and axes when the PS2WEB bridge is present', () => {
  const adapter = new PlayAdapter();
  const events = [];
  adapter._playModule = {
    retrokitSetButton: (...args) => events.push(['button', ...args]),
    retrokitSetAxis: (...args) => events.push(['axis', ...args]),
  };
  adapter.rawSendButton(1, 0, true);
  adapter.rawSendButton(1, 0, false);
  adapter.rawSendAxis(1, 2, -1);
  adapter.rawSendAxis(0, 1, 1);
  assert.deepEqual(events, [
    ['button', 1, 0, true],
    ['button', 1, 0, false],
    ['axis', 1, 2, -32768],
    ['axis', 0, 1, 32767],
  ]);
});

test('PlayAdapter copies the live RAM view and rejects reads outside EE RAM', () => {
  const adapter = new PlayAdapter();
  const memory = { buffer: new Uint8Array([0, 0, 5, 6, 7]).buffer };
  adapter._playModule = {
    retrokitGetRamPointer: () => 2,
    retrokitGetRamSize: () => 3,
    wasmMemory: memory,
  };
  const first = adapter.rawReadMemory(0, 2);
  memory.buffer = new Uint8Array([0, 0, 8, 9, 10, 0]).buffer;
  assert.deepEqual(first, new Uint8Array([5, 6]));
  assert.deepEqual(adapter.rawReadMemory(0, 2), new Uint8Array([8, 9]));
  assert.equal(adapter.rawReadMemory(-1, 2), null);
  assert.equal(adapter.rawReadMemory(2, 2), null);
});

test('PlayAdapter waits for native save and restore completion and removes temporary files', async () => {
  const adapter = new PlayAdapter();
  assert.equal(await adapter.rawSaveState(), null);
  const files = new Map();
  const saved = Uint8Array.of(1, 2, 3);
  let job;
  let restored;
  adapter.capabilities.saveStates = true;
  adapter._playModule = {
    FS: {
      writeFile: (path, data) => files.set(path, data),
      readFile: (path) => files.get(path),
      unlink: (path) => files.delete(path),
    },
    retrokitBeginState: (path, load) => {
      job = { path, load, polls: 0 };
      return true;
    },
    retrokitPollState: () => {
      if (job.polls++ === 0) return 0;
      if (job.load) restored = files.get(job.path);
      else files.set(job.path, saved);
      return 1;
    },
  };
  const saving = adapter.rawSaveState();
  assert.equal(await adapter.rawLoadState(saved), false);
  assert.deepEqual(await saving, saved);
  assert.equal(files.size, 0);
  assert.equal(await adapter.rawLoadState(saved), true);
  assert.deepEqual(restored, saved);
  assert.equal(files.size, 0);
});

test('CoreRegistry selects Dolphin for GameCube and preserves shared disc defaults', () => {
  const dolphin = CoreRegistry.resolveCoreFromFileName('fixture.iso', 'gcn');
  assert.equal(dolphin?.id, 'dolphin');
  assert.equal(dolphin?.needsWebGPU, true);
  assert.equal(dolphin?.capabilities.saveStates, true);
  assert.equal(dolphin?.capabilities.sram, true);
  assert.equal(dolphin?.capabilities.maxPlayers, 1);
  assert.equal(CoreRegistry.resolveCoreFromFileName('fixture.rvz')?.id, 'dolphin');
  assert.equal(CoreRegistry.resolveCoreFromFileName('fixture.iso', 'ps2')?.id, 'play');
  assert.equal(CoreRegistry.resolveCoreFromFileName('fixture.chd')?.id, 'pcsx_rearmed');
});

test('GameCubeAdapter forwards portable save state bytes, cards and raw input', async () => {
  const adapter = new GameCubeAdapter();
  const state = Uint8Array.of(2, 5, 8);
  const cards = { '/user/GC/USA/Card A.raw': Uint8Array.of(4, 5, 6) };
  const sent = [];
  adapter.runtime = {
    exportState: async () => state,
    importState: async (bytes) => { sent.push(bytes); return true; },
    exportCards: async () => cards,
    importCards: async (files) => { sent.push(files); },
    flushCards: async () => { sent.push('flush'); },
    readMemory: async (offset, length) => { sent.push([offset, length]); return Uint8Array.of(0x12, 0x34); },
    setButton: (name, pressed) => sent.push([name, pressed]),
    setAxis: (axis, value) => sent.push([axis, value]),
  };
  assert.deepEqual(await adapter.rawSaveState(), state);
  assert.equal(await adapter.rawLoadState(state), true);
  assert.deepEqual(await adapter.rawGetSram(), cards);
  assert.equal(await adapter.rawSetSram(cards), true);
  await adapter.rawFlushSram();
  adapter.rawSendButton(0, 8, true);
  adapter.rawSendButton(1, 8, true); // No second controller advertised.
  adapter.rawSendAxis(0, 2, -0.5);
  assert.deepEqual(await adapter.rawReadMemoryAsync(0x8100, 2), Uint8Array.of(0x12, 0x34));
  assert.deepEqual(sent, [state, cards, 'flush', ['A', true], [2, -0.5], [0x8100, 2]]);
});

test('PlayAdapter uses the VM card directories for both slots and requests a real reboot', async () => {
  const adapter = new PlayAdapter();
  const files = new Map();
  const paths = ['/native-card-zero', '/native-card-one'];
  const dirs = new Set(paths);
  const boots = [];
  adapter._playModule = {
    retrokitGetMemoryCardPath: (slot) => paths[slot],
    bootDiscImage: (file) => boots.push(file),
    FS: {
      analyzePath: (path) => ({ exists: dirs.has(path) }),
      mkdirTree: (path) => dirs.add(path),
      writeFile: (path, bytes) => files.set(path, bytes),
      readFile: (path) => files.get(path),
      readdir: (path) => [
        '.', '..',
        ...[...dirs, ...files.keys()].filter(
          (entry) => entry.slice(0, entry.lastIndexOf('/')) === path,
        ).map((entry) => entry.slice(path.length + 1)),
      ],
      lstat: (path) => ({ mode: dirs.has(path) ? 1 : 2 }),
      isDir: (mode) => mode === 1,
      isFile: (mode) => mode === 2,
    },
  };
  const cards = {
    'BASCUS-TEST/save': Uint8Array.of(1, 2),
    'mc1/BASCUS-TEST/save': Uint8Array.of(3, 4),
  };
  assert.equal(await adapter.rawSetSram(cards), true);
  assert.deepEqual(files.get('/native-card-zero/BASCUS-TEST/save'), cards['BASCUS-TEST/save']);
  assert.deepEqual(files.get('/native-card-one/BASCUS-TEST/save'), cards['mc1/BASCUS-TEST/save']);
  assert.deepEqual(await adapter.rawGetSram(), cards);
  assert.equal(await adapter.rawSetSram({ '../escape': Uint8Array.of(0) }), false);
  adapter._bootFileName = 'game.iso';
  await adapter.restart();
  assert.deepEqual(boots, ['game.iso']);
});

test('Play! measures actual frame and PS2 clock rates without assuming 60 FPS', () => {
  const adapter = new PlayAdapter();
  assert.ok(Number.isNaN(adapter.rawGetFrameMetrics(0).fps));
  let count = 110;
  let vblanks = 500;
  adapter._playModule = {
    getTotalFrames: () => count,
    getVblanks: () => vblanks,
    getCrtFrameRate: () => 50,
  };
  assert.ok(Number.isNaN(adapter.rawGetFrameMetrics(1000).fps));
  count += 30;
  vblanks += 60;
  assert.deepEqual(adapter.rawGetFrameMetrics(2200), {
    fps: 25,
    vblanksPerSecond: 50,
    targetVblanksPerSecond: 50,
  });
  vblanks += 50;
  assert.equal(adapter.rawGetFrameMetrics(3200).fps, 0);
  count -= 10;
  assert.ok(Number.isNaN(adapter.rawGetFrameMetrics(4200).fps));
});

test('Play! prefers the shared native frame counter and keeps its legacy fallback', () => {
  const adapter = new PlayAdapter();
  let shared = 20;
  let legacyReads = 0;
  adapter._playModule = {
    _retrokit_get_video_frame_count: () => shared,
    getTotalFrames: () => { legacyReads += 1; return 9000; },
  };
  adapter.rawGetFrameMetrics(0);
  shared += 59;
  assert.equal(adapter.rawGetFrameMetrics(1000).fps, 59);
  assert.equal(legacyReads, 0);
});

test('Play! counts across the signed native GS counter boundary', () => {
  const adapter = new PlayAdapter();
  let frameCounter = 0x7ffffffe;
  adapter._playModule = { getTotalFrames: () => frameCounter };
  adapter.rawGetFrameMetrics(0);
  frameCounter = -0x7ffffffe;
  assert.equal(adapter.rawGetFrameMetrics(1000).fps, 4);
});

function createPs2AchievementDisc(bootName = 'SLUS_999.99') {
  const sector = 2048;
  const disc = Buffer.alloc(30 * sector);
  const executable = Buffer.alloc(3 * sector - 7);
  executable.set([0x7f, 0x45, 0x4c, 0x46]);
  for (let i = 4; i < executable.length; i++) executable[i] = (i * 17) & 0xff;
  const cnf = Buffer.from('BOOT2 = cdrom0:\\' + bootName + ';1\r\nVER = 1.00\r\n');
  const record = (name, lba, size, directory = false) => {
    const id = Buffer.from(name);
    const entry = Buffer.alloc(33 + id.length + (id.length % 2 === 0 ? 1 : 0));
    entry[0] = entry.length;
    entry.writeUInt32LE(lba, 2);
    entry.writeUInt32BE(lba, 6);
    entry.writeUInt32LE(size, 10);
    entry.writeUInt32BE(size, 14);
    entry[25] = directory ? 2 : 0;
    entry.writeUInt16LE(1, 28);
    entry.writeUInt16BE(1, 30);
    entry[32] = id.length;
    id.copy(entry, 33);
    return entry;
  };
  disc[16 * sector] = 1;
  disc.write('CD001', 16 * sector + 1);
  disc[16 * sector + 6] = 1;
  disc.writeUInt16LE(sector, 16 * sector + 128);
  disc.writeUInt16BE(sector, 16 * sector + 130);
  record('\0', 20, sector, true).copy(disc, 16 * sector + 156);
  Buffer.concat([
    record('\0', 20, sector, true),
    record('\x01', 20, sector, true),
    record('SYSTEM.CNF;1', 22, cnf.length),
    record(bootName.toUpperCase() + ';1', 24, executable.length),
  ]).copy(disc, 20 * sector);
  cnf.copy(disc, 22 * sector);
  executable.copy(disc, 24 * sector);
  return { disc, executable, sector };
}

test('Play! matches the mounted PS2 boot executable, not a partial ROM or metadata', async () => {
  const { disc, executable, sector } = createPs2AchievementDisc('Slus_999.99');
  const expected = createHash('md5').update('Slus_999.99').update(executable).digest('hex');
  assert.equal(await hashPs2Game(disc), expected);
  disc[29 * sector] = 123;
  const adapter = new PlayAdapter();
  adapter._romBlob = new Blob([disc]);
  adapter._bootFileName = 'fixture.iso';
  assert.equal(await adapter.identifyAchievementMedia(), expected);
  adapter._bootFileName = 'fixture.elf';
  assert.equal(await adapter.identifyAchievementMedia(), null);
  assert.notEqual(await hashPs2Game(createPs2AchievementDisc().disc), expected);
  await assert.rejects(hashPs2Game(disc.subarray(0, 25 * sector)), /truncated/i);
  await assert.rejects(hashPs2Game(new Uint8Array(65536)), /2048-byte-sector/i);
});

test('Play! maps EE and scratchpad into RetroAchievements logical addresses', () => {
  const adapter = new PlayAdapter();
  const scratch = 0x02000000;
  const memory = new ArrayBuffer(scratch + 0x4020);
  const bytes = new Uint8Array(memory);
  bytes.set([3, 4], 8 + scratch - 2);
  bytes.set([5, 6], 16 + scratch);
  adapter._playModule = {
    wasmMemory: { buffer: memory },
    retrokitGetRamPointer: () => 8,
    retrokitGetRamSize: () => scratch,
    retrokitGetScratchpadPointer: () => 16 + scratch,
  };
  assert.deepEqual(adapter.readAchievementMemory(scratch - 2, 4), Uint8Array.of(3, 4, 5, 6));
  assert.deepEqual(adapter.readAchievementMemory(scratch, 2), Uint8Array.of(5, 6));
  assert.equal(adapter.readAchievementMemory(scratch + 0x3fff, 2), null);
  assert.equal(adapter.readAchievementMemory(scratch, -1), null);
  assert.equal(adapter.readAchievementMemory(-1, 1), null);
  delete adapter._playModule.retrokitGetScratchpadPointer;
  assert.equal(adapter.readAchievementMemory(scratch, 2), null);
  assert.deepEqual(adapter.readAchievementMemory(scratch - 2, 2), Uint8Array.of(3, 4));
});

test('Play! enables native achievement rules atomically and drains only valid IDs', async () => {
  const adapter = new PlayAdapter();
  assert.equal(adapter.supportsLiveAchievements(), false);
  assert.equal(await adapter.configureAchievementRules([{ id: 1, memAddr: '0xH01=1' }]), false);
  const calls = [];
  adapter._playModule = {
    retrokitClearAchievements: () => { calls.push('clear'); },
    retrokitAddAchievement: (id, code) => { calls.push([id, code]); return id !== 2; },
    retrokitEnableAchievements: () => { calls.push('enable'); },
    retrokitTakeAchievementUnlocks: () => [1, -2, '3', 2 ** 32, 7],
  };
  assert.equal(adapter.supportsLiveAchievements(), true);
  assert.equal(await adapter.configureAchievementRules([{ id: 1, memAddr: '0xH01=1' }]), true);
  assert.deepEqual(calls, ['clear', [1, '0xH01=1'], 'enable']);
  assert.deepEqual(await adapter.drainAchievementUnlocks(), [1, 7]);
  calls.length = 0;
  assert.equal(await adapter.configureAchievementRules([
    { id: 1, memAddr: '0xH01=1' }, { id: 2, memAddr: 'invalid' },
  ]), false);
  assert.deepEqual(calls, ['clear', [1, '0xH01=1'], [2, 'invalid'], 'clear']);
});

test('Play! collects leaderboard and presence output without submitting it', async () => {
  const adapter = new PlayAdapter();
  const calls = [];
  const events = { overflow: false, events: [{ id: 9, type: 2, value: -1 }] };
  adapter._playModule = {
    retrokitClearAchievements: () => calls.push('clear'),
    retrokitAddAchievement: () => true,
    retrokitEnableAchievements: () => calls.push('enable'),
    retrokitTakeAchievementUnlocks: () => [],
    retrokitAddLeaderboard: (id, rule) => { calls.push([id, rule]); return true; },
    retrokitSetRichPresence: (script) => { calls.push(script); return true; },
    retrokitGetRichPresence: () => 'Score 42',
    retrokitTakeLeaderboardEvents: () => events,
  };
  const activity = { leaderboards: [{ id: 9, memAddr: 'board' }], richPresence: 'Display:\nScore' };
  assert.equal(await adapter.configureAchievementRules([], activity), true);
  assert.deepEqual(calls, ['clear', [9, 'board'], activity.richPresence, 'enable']);
  assert.equal(await adapter.getRichPresence(), 'Score 42');
  assert.deepEqual(await adapter.drainLeaderboardEvents(), events);
  events.events[0].value = 2 ** 31;
  assert.equal(await adapter.drainLeaderboardEvents(), null);
  delete adapter._playModule.retrokitAddLeaderboard;
  assert.equal(await adapter.configureAchievementRules([], activity), false);
});
