import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { CoreRegistry, SramManager, InputManager, RetroKit } = require('../dist/retrokit.umd.cjs');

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

