import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { CoreRegistry, SramManager, InputManager, RetroKit, LibretroAdapter, AchievementManager } = require('../dist/retrokit.umd.cjs');

test('CoreRegistry has all expected cores and systems', () => {
  const allCores = CoreRegistry.getAllCores();
  assert.ok(allCores.length >= 100, `Expected at least 100 cores, found ${allCores.length}`);

  const psp = CoreRegistry.getCore('ppsspp');
  assert.ok(psp, 'PPSSPP core should be registered');
  assert.equal(psp.family, 'libretro');

  const azahar = CoreRegistry.getCore('azahar');
  assert.ok(azahar, 'Azahar (3DS) core should be registered');
  assert.equal(azahar.family, 'libretro');

  const dos = CoreRegistry.getCore('dosbox_pure');
  assert.ok(dos, 'DOSBox Pure core should be registered');
  assert.equal(dos.system, 'dos');

  const pico8 = CoreRegistry.getCore('pico8');
  assert.ok(pico8, 'PICO-8 core should be registered');
  assert.equal(pico8.family, 'pico8');

  const love = CoreRegistry.getCore('love');
  assert.ok(love, 'LÖVE core should be registered');
  assert.equal(love.family, 'love');
});

test('CoreRegistry resolves cores by file extension', () => {
  const pspCore = CoreRegistry.resolveCoreFromFileName('game.iso', 'psp');
  assert.equal(pspCore?.id, 'ppsspp');

  const loveCore = CoreRegistry.resolveCoreFromFileName('bookbinder.love');
  assert.equal(loveCore?.id, 'love');

  const pico8Core = CoreRegistry.resolveCoreFromFileName('celeste.p8.png');
  assert.equal(pico8Core?.id, 'pico8');
});

test('InputManager initializes standard players and hotkeys', () => {
  const input = new InputManager(() => null, 4);
  assert.equal(input.getMaxPlayers(), 4);
  assert.ok(input.player(0), 'Player 0 input channel should exist');
  assert.ok(input.player(3), 'Player 3 input channel should exist');
  assert.throws(() => input.player(4), /Invalid player index/);
  input.destroy();
});

test('RetroKit setCoresDirectory and coresDirectory methods', async () => {
  const emu = new RetroKit({
    canvas: {},
    assetBaseUrl: '/initial-cores',
  });
  assert.equal(emu.coresDirectory, '/initial-cores');
  assert.equal(emu.assetBaseUrl, '/initial-cores');
  assert.equal(emu.getCoresDirectory(), '/initial-cores');
  assert.equal(emu.getAssetBaseUrl(), '/initial-cores');

  emu.setCoresDirectory('/custom/cdn/cores');
  assert.equal(emu.coresDirectory, '/custom/cdn/cores');
  assert.equal(emu.assetBaseUrl, '/custom/cdn/cores');

  emu.setAssetBaseUrl('https://cores.example.com');
  assert.equal(emu.coresDirectory, 'https://cores.example.com');
  await emu.destroy();
});

test('RetroKit supports existing canvas and setCanvas', async () => {
  const emu = new RetroKit({
    preserveCanvas: true,
  });
  assert.equal(emu.canvas, undefined);

  const mockCanvas = { id: 'existing-gl-canvas' };
  emu.setCanvas(mockCanvas, { useExistingCanvas: true });
  assert.equal(emu.canvas, mockCanvas);
  assert.equal(emu.canvas.id, 'existing-gl-canvas');
  await emu.destroy();
});

test('WorkerLibretroAdapter checks OffscreenCanvas support and RetroKit accepts useWorker', async () => {
  const { WorkerLibretroAdapter } = await import('../dist/retrokit.js');
  assert.equal(WorkerLibretroAdapter.isSupported(null), false);
  assert.equal(WorkerLibretroAdapter.isSupported({}), false);

  const emu = new RetroKit({ useWorker: true, preserveCanvas: true });
  assert.ok(emu);
  await emu.destroy();
});



test('legacy FPS stays backward-compatible; only opt-in metrics use unavailable or zero', () => {
  const intervals = [];
  const install = globalThis.setInterval;
  let emu;
  try {
    globalThis.setInterval = (fn, interval) => {
      intervals.push({ fn, interval });
      return { unref() {} };
    };
    emu = new RetroKit({ preserveCanvas: true });
    emu._isRunning = true;
    const output = [];
    emu.on('fps', (data) => output.push(data));
    emu._startFpsMonitoring();
    const sample = intervals.find(({ interval }) => interval === 1000).fn;
    emu._adapter = { rawGetFps: () => 0 };
    sample();
    emu._adapter = { rawGetFps: () => 42 };
    sample();
    emu._adapter = {
      rawGetFps: () => { throw new Error('must not use legacy FPS for opted-in metrics'); },
      rawGetFrameMetrics: () => ({ fps: Number.NaN }),
    };
    sample();
    emu._adapter.rawGetFrameMetrics = () => ({
      fps: 0, vblanksPerSecond: 50, targetVblanksPerSecond: 50,
    });
    sample();
    assert.deepEqual(output, [
      { fps: 60 }, { fps: 42 }, { fps: Number.NaN },
      { fps: 0, vblanksPerSecond: 50, targetVblanksPerSecond: 50 },
    ]);
  } finally {
    globalThis.setInterval = install;
    emu?.sram.destroy();
    emu?._input?.destroy();
  }
});

test('SRAM watchdog always polls legacy cores and skips only an unchanged, available revision', async () => {
  let tick;
  const install = globalThis.setInterval;
  let reads = 0;
  let value = 1;
  const legacy = {
    capabilities: { sram: true },
    rawGetSram: async () => { reads++; return Uint8Array.of(value); },
  };
  let active = legacy;
  let manager;
  try {
    globalThis.setInterval = (fn) => {
      tick = fn;
      return { unref() {} };
    };
    manager = new SramManager(() => active);
  } finally {
    globalThis.setInterval = install;
  }
  try {
    const observed = [];
    manager.onSramModified((data) => observed.push([...data]));
    await tick();
    await tick();
    value = 2;
    await tick();
    assert.equal(reads, 3);

    let revision = 1;
    active = { ...legacy, rawGetSramRevision: () => revision };
    await tick();
    await tick();
    assert.equal(reads, 4);
    value = 3;
    revision++;
    await tick();
    assert.equal(reads, 5);
    revision = undefined;
    value = 4;
    await tick();
    await tick();
    assert.equal(reads, 7);
    assert.deepEqual(observed, [[1], [2], [3], [4]]);
  } finally {
    manager.destroy();
  }
});

test('SRAM watchdog does not emit an old adapter snapshot after a game switch', async () => {
  const install = globalThis.setInterval;
  let tick;
  let resolveRead;
  let active = {
    capabilities: { sram: true },
    rawGetSramRevision: () => 1,
    rawGetSram: () => new Promise((resolve) => { resolveRead = resolve; }),
  };
  let manager;
  try {
    globalThis.setInterval = (fn) => {
      tick = fn;
      return { unref() {} };
    };
    manager = new SramManager(() => active);
  } finally {
    globalThis.setInterval = install;
  }
  try {
    const seen = [];
    manager.onSramModified((data) => seen.push([...data]));
    const pending = tick();
    active = { capabilities: { sram: true }, rawGetSram: async () => Uint8Array.of(2) };
    resolveRead(Uint8Array.of(1));
    await pending;
    await tick();
    assert.deepEqual(seen, [[2]]);
  } finally {
    manager.destroy();
  }
});

test('PPSSPP uses system RAM for inspection without changing other cores or save RAM', async () => {
  const psp = CoreRegistry.getCore('ppsspp');
  const nes = CoreRegistry.getCore('fceumm');
  const pspAdapter = new LibretroAdapter(psp.id, psp.name, psp.system, psp.capabilities);
  const nesAdapter = new LibretroAdapter(nes.id, nes.name, nes.system, nes.capabilities);
  const module = {
    HEAPU8: Uint8Array.of(0, 11, 22, 33, 0, 77, 88),
    _retro_get_memory_data: (region) => region === 2 ? 1 : 5,
    _retro_get_memory_size: (region) => region === 2 ? 3 : 2,
  };
  pspAdapter._module = nesAdapter._module = module;
  pspAdapter._started = true;

  assert.equal(pspAdapter.rawGetMemorySize(), 3);
  assert.deepEqual(pspAdapter.rawReadMemory(1, 2), Uint8Array.of(22, 33));
  assert.equal(pspAdapter.rawReadMemory(2, 2), null);
  assert.deepEqual(await pspAdapter.rawGetSram(), Uint8Array.of(77, 88));
  assert.equal(nesAdapter.rawGetMemorySize(), 2);
  assert.deepEqual(nesAdapter.rawReadMemory(0, 2), Uint8Array.of(77, 88));
});

test('PSP image matching hashes the disc files, skips unrelated bytes, and loads its achievement list', async () => {
  const sector = 2048;
  const disc = Buffer.alloc(30 * sector);
  const record = (name, lba, size, directory) => {
    const filename = Buffer.from(name);
    const data = Buffer.alloc(33 + filename.length + (filename.length % 2 === 0 ? 1 : 0));
    data[0] = data.length;
    data.writeUInt32LE(lba, 2);
    data.writeUInt32BE(lba, 6);
    data.writeUInt32LE(size, 10);
    data.writeUInt32BE(size, 14);
    data[25] = directory ? 2 : 0;
    data[32] = filename.length;
    filename.copy(data, 33);
    return data;
  };
  const meta = Buffer.from('PSP metadata');
  const boot = Buffer.from('PSP executable');
  disc.write('CD001', 16 * sector + 1);
  disc[16 * sector] = 1;
  disc.writeUInt16LE(sector, 16 * sector + 128);
  record('\0', 20, sector, true).copy(disc, 16 * sector + 156);
  record('PSP_GAME', 21, sector, true).copy(disc, 20 * sector);
  Buffer.concat([record('PARAM.SFO;1', 23, meta.length), record('SYSDIR', 22, sector, true)]).copy(disc, 21 * sector);
  record('EBOOT.BIN;1', 24, boot.length).copy(disc, 22 * sector);
  meta.copy(disc, 23 * sector);
  boot.copy(disc, 24 * sector);
  const hash = createHash('md5').update(meta).update(boot).digest('hex');
  const calls = [];
  const events = [];
  const manager = new AchievementManager(() => null, (name, value) => events.push([name, value]));
  const fetchOriginal = globalThis.fetch;
  let match = true;
  globalThis.fetch = async (path) => {
    const query = new URL(path, 'http://localhost').searchParams;
    calls.push(query);
    switch (query.get('r')) {
      case 'login': return Response.json({ Success: true, User: 'test', Token: 'test' });
      case 'gameid': return Response.json({ Success: true, GameID: match ? 4242 : 0 });
      case 'patch': return Response.json({ Success: true, PatchData: { Title: 'PSP Test', Achievements: [{ ID: 10, Title: '<b>Fixture</b>', Points: 5 }] } });
      default: throw Error('Unexpected request');
    }
  };
  try {
    await manager.identifyPspGame(new Blob([disc]), 'fixture.iso', () => true);
    assert.equal(calls.length, 0);
    assert.equal(manager.gameHash, hash);
    await manager.login('test', 'test');
    // Login refreshes an already loaded game's list without reopening it.
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(calls[1].get('m'), hash);
    assert.equal(calls[2].get('g'), '4242');
    assert.equal(manager.gameId, 4242);
    assert.equal(manager.achievements[0].id, 10);
    assert.equal(events.at(-1)[1].psp, true);

    disc[29 * sector] = 55;
    match = false;
    await manager.identifyPspGame(disc, 'second.iso', () => true);
    assert.equal(manager.gameHash, hash);
    assert.equal(manager.gameId, null);
    assert.match(events.at(-1)[1].message, /No RetroAchievements match/);

    await manager.identifyPspGame(disc.subarray(0, 23 * sector), 'truncated.iso', () => true);
    assert.match(events.at(-1)[1].message, /Truncated/);
    assert.equal(manager.gameHash, null);

    const pbp = Buffer.from([0, 80, 66, 80, 1, 2, 3]);
    await manager.identifyPspGame(pbp, 'fixture.pbp', () => true);
    assert.equal(manager.gameHash, createHash('md5').update(pbp).digest('hex'));
  } finally {
    globalThis.fetch = fetchOriginal;
  }
});

test('Libretro FPS uses monotonic native frame counts, including zero and unsigned wrap', () => {
  const psp = CoreRegistry.getCore('ppsspp');
  const adapter = new LibretroAdapter(psp.id, psp.name, psp.system, psp.capabilities);
  assert.equal(Number.isNaN(adapter.rawGetFrameMetrics(0).fps), true);
  let frames = 0x7ffffff0;
  adapter._module = { _retrokit_get_video_frame_count: () => frames | 0 };
  assert.equal(Number.isNaN(adapter.rawGetFrameMetrics(0).fps), true);
  frames += 30;
  assert.equal(adapter.rawGetFrameMetrics(1000).fps, 30);
  frames += 12;
  assert.equal(adapter.rawGetFrameMetrics(1800).fps, 15);
  assert.equal(adapter.rawGetFrameMetrics(2800).fps, 0);
  frames = 0xfffffff0;
  adapter._resetFrameSample();
  adapter.rawGetFrameMetrics(3000);
  frames = 14;
  assert.equal(adapter.rawGetFrameMetrics(4000).fps, 30);
  adapter.pause();
  assert.equal(Number.isNaN(adapter.rawGetFrameMetrics(5000).fps), true);
  const legacy = new LibretroAdapter('fceumm', 'NES', 'nes', psp.capabilities);
  assert.equal(legacy.rawGetFrameMetrics(0), undefined);
  assert.equal(legacy.rawGetFps(), 60);
});

test('The public core options API lists PPSSPP, Play!, and empty Dolphin controls', async () => {
  const { PlayAdapter, GameCubeAdapter } = require('../dist/retrokit.umd.cjs');
  const emu = new RetroKit({ canvas: {} });
  const id = 'ppsspp_internal_resolution';
  assert.deepEqual(emu.options.getOptions(), []);

  const psp = CoreRegistry.getCore('ppsspp');
  const pspAdapter = new LibretroAdapter(psp.id, psp.name, psp.system, psp.capabilities);
  emu._adapter = pspAdapter;
  const options = emu.options.getOptions();
  assert.deepEqual(options.map((option) => option.id), [
    id, 'ppsspp_texture_filtering', 'ppsspp_frameskip',
  ]);
  assert.equal(emu.options.getOption(id), '480x272');
  assert.ok(options.every((option) => option.requiresReload));
  assert.equal(options[0].choices[1].value, '960x544');
  let reloads = 0;
  pspAdapter._module = { _cmd_reload_config() { reloads++; } };
  emu.options.setOption(id, '960x544');
  assert.equal(emu.options.getOption(id), '960x544');
  assert.equal(pspAdapter._coreOptionsMap[id], '960x544');
  emu.options.setOption(id, 'invalid');
  assert.equal(emu.options.getOption(id), '960x544');
  assert.equal(reloads, 0);
  emu.options.resetOption(id);
  assert.equal(emu.options.getOption(id), '480x272');

  const play = new PlayAdapter();
  emu._adapter = play;
  const nativeCalls = [];
  play._playModule = { setFrameLimit(value) { nativeCalls.push(value); } };
  assert.deepEqual(emu.options.getOptions().map((option) => option.id), ['frameLimiter']);
  emu.options.setOption('frameLimiter', 'false');
  assert.deepEqual(nativeCalls, [0]);

  emu._adapter = new GameCubeAdapter();
  assert.deepEqual(emu.options.getOptions(), []);
  assert.equal(emu.options.getOption('frameLimiter'), undefined);
  emu.options.setOption('frameLimiter', 'true');
  emu.options.resetOption('frameLimiter');
  assert.equal(emu.options.getOption('frameLimiter'), undefined);
  emu._adapter = play;
  assert.equal(emu.options.getOption('frameLimiter'), 'false');
  emu._adapter = null;
  await emu.destroy();
});
