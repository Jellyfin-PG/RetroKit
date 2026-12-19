import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, mkdir, copyFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createGameCubeBridge, decodeRamReply } from '../patches/gamecube/gamecube-webgpu-bridge.mjs';

const fixtureHash = '0123456789abcdef0123456789abcdef';
const names = ['A', 'B', 'X', 'Y', 'Z', 'Start', 'L', 'R', 'DU', 'DD', 'DL', 'DR',
  'MU', 'MD', 'ML', 'MR', 'CU', 'CD', 'CL', 'CR', 'LA', 'RA'];

function fixture() {
  const seen = [];
  const bridge = createGameCubeBridge({
    names,
    commit: () => seen.push(['input']),
    memory: async (offset, length) => {
      seen.push(['read', offset, length]);
      return { size: 24 * 1024 * 1024, bytes: new Uint8Array(length).fill(42) };
    },
    saveSlot: async (slot) => { seen.push(['save', slot]); return slot !== 3; },
    loadSlot: async (slot) => { seen.push(['load', slot]); return slot !== 3; },
  });
  return { bridge, seen };
}

test('GameCube bridge maps buttons, analog directions and trigger travel', () => {
  const { bridge, seen } = fixture();
  assert.equal(bridge.setButton('L', true), true);
  assert.equal(bridge.input[names.indexOf('LA')], 1);
  assert.equal(bridge.input[names.indexOf('L')], 1);
  assert.equal(bridge.setButton('L', false), true);
  assert.equal(bridge.setAxis(0, -0.5), true);
  assert.equal(bridge.input[names.indexOf('ML')], 0.5);
  assert.equal(bridge.setAxis(0, 2), true);
  assert.equal(bridge.input[names.indexOf('ML')], 0);
  assert.equal(bridge.input[names.indexOf('MR')], 1);
  assert.equal(bridge.setAxis(4, 1), false);
  assert.equal(bridge.setAxis(0, NaN), false);
  assert.equal(bridge.setButton('unknown', true), false);
  bridge.clearInput();
  assert.ok(bridge.input.every((v) => v === 0));
  assert.equal(seen.length, 5);
});

test('GameCube bridge validates memory requests and handles actual save results', async () => {
  const { bridge, seen } = fixture();
  assert.equal(await bridge.getMemorySize(), 24 * 1024 * 1024);
  assert.deepEqual(await bridge.readMemory(10, 2), Uint8Array.of(42, 42));
  for (const [offset, length] of [[-1, 2], [2 ** 32, 1], [0, 4097], [0, 0], [1.5, 1]]) {
    assert.equal(await bridge.readMemory(offset, length), null);
  }
  assert.equal(await bridge.saveState(0), false);
  assert.equal(await bridge.saveState(1), true);
  assert.equal(await bridge.loadState(3), false);
  assert.deepEqual(seen, [['read', 0, 0], ['read', 10, 2], ['save', 1], ['load', 3]]);
});

test('GameCube RAM replies reject truncated and unavailable reads', () => {
  assert.deepEqual(decodeRamReply('7:25165824:002aff', 3),
    { size: 25165824, bytes: Uint8Array.of(0, 42, 255) });
  assert.equal(decodeRamReply('7:0:', 0), null);
  assert.equal(decodeRamReply('7:99:ff', 2), null);
  assert.equal(decodeRamReply('7:99:gg', 1), null);
});

test('headless GameCube client uses a caller canvas, streams a Blob and flushes before termination', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'retrokit-gc-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(join(dir, 'web'));
  await mkdir(join(dir, 'audio'));
  await writeFile(join(dir, 'package.json'), '{"type":"module"}');
  const module = (name, code) => writeFile(join(dir, name), code);
  await Promise.all([
    copyFile(new URL('../patches/gamecube/gamecube-webgpu-runtime.mjs', import.meta.url), join(dir, 'web/runtime.js')),
    copyFile(new URL('../patches/gamecube/gamecube-webgpu-bridge.mjs', import.meta.url), join(dir, 'web/retrokit-bridge.js')),
    module('web/shared.js', 'export const CORE_STATE=148,PAD=0,GPU_CAPS=200,ABORT_WAIT=212,SW_ACK=208,FRAMES_DONE=196; export const PAD_INPUTS=' + JSON.stringify(names)),
    module('web/gpu.js', 'export async function initGPU(){return {dualSrc:true}}; export class GpuRenderer { constructor(_, canvas) { canvas.renderAttached=true; } frame(){} destroy(){} }'),
    module('audio/audio.js', 'export function attachAudio(){} export function detachAudio(){} export function unlockAudio(){}'),
    module('web/memory-budget.js', 'export function emulatorMemoryBudget() { return {initialMiB:320,fixed:false}; }'),
    module('web/state-files.js', 'export function makeStateFile(){} export function isStateFile(){} export function stateDirectory(){}'),
    module('web/state-slots.js', 'export function removeSlotFile(){} export function withStateSlot(){}'),
  ]);
  const heap = new SharedArrayBuffer(512);
  const u32 = new Uint32Array(heap);
  u32[148 / 4] = 100;
  const events = [];
  class WorkerMock {
    constructor() {
      setTimeout(() => {
        this.onmessage({ data: {t:'memory', buffer: heap, shared: 0} });
        this.onmessage({ data: {t:'notify', kind:'ready'} });
      }, 0);
    }

    postMessage(m) {
      events.push(m);
      if (m.t === 'file') {
        u32[148 / 4] = 2;
        this.onmessage({data:{t:'notify',kind:'booted'}});
      } else if (m.t === 'cmd' && m.text.startsWith('retrokit-ram ')) {
        const [, id, , len] = m.text.split(' ');
        this.onmessage({data:{t:'notify',kind:'retrokit-ram',text:id + ':25165824:' + '2a'.repeat(Number(len))}});
      } else if (m.t === 'cmd' && m.text.startsWith('retrokit-ra-')) {
        const [request, ...payload] = m.text.split('\n');
        const [cmd, id] = request.split(' ');
        if (cmd === 'retrokit-ra-config') assert.deepEqual(payload, [
          '9 0xH000010=1', 'L 9 board', 'P Display:', 'Score',
        ]);
        const replies = {
          'retrokit-ra-hash': ['retrokit-ra-hash', fixtureHash],
          'retrokit-ra-drain': ['retrokit-ra-events', '9'],
          'retrokit-ra-boards': ['retrokit-ra-boards', '0;9,2,-17'],
          'retrokit-ra-presence': ['retrokit-ra-presence', 'Score 4:17'],
        };
        const [kind, body] = replies[cmd] ?? ['retrokit-ra-control', '1'];
        this.onmessage({data:{t:'notify',kind,text:id + ':' + body}});
      } else if (m.t === 'stop-and-flush') {
        u32[148 / 4] = 100;
        this.onmessage({data:{t:'fsdata',id:m.id,data:null}});
      }
    }

    terminate() { events.push({t:'terminated'}); }
  }

  for (const [key, value] of Object.entries({
    crossOriginIsolated: true,
    navigator: {gpu:{}, userAgent:'test'},
    matchMedia: () => ({matches:false}),
    requestAnimationFrame: () => 1,
    cancelAnimationFrame: () => {},
    Worker: WorkerMock,
  })) {
    const original = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { configurable: true, value });
    t.after(() => original ? Object.defineProperty(globalThis, key, original) : delete globalThis[key]);
  }

  const {createGameCube} = await import(pathToFileURL(join(dir, 'web/runtime.js')));
  const canvas = {getContext: () => ({})};
  const core = await createGameCube({canvas});
  assert.equal(canvas.renderAttached, true);
  const disc = new Blob(['fixture']);
  await assert.rejects(core.loadGame(disc, {name: '../bad.iso', gameId: 'bad'}));
  await core.loadGame(disc, {name: 'fixture.iso', gameId: 'fixture'});
  assert.equal(events.find((e) => e.t === 'file').file, disc);
  core.setButton('A', true);
  assert.equal(new Float32Array(heap)[0], 1);
  assert.deepEqual(await core.readMemory(0, 2), Uint8Array.of(42, 42));
  assert.deepEqual(await core.drainAchievementUnlocks(), []);
  assert.equal(await core.identifyAchievementMedia(), fixtureHash);
  assert.equal(await core.configureAchievementRules([{ id: 9, memAddr: 'bad\nrule' }]), false);
  assert.equal(await core.configureAchievementRules([{ id: 9, memAddr: '0xH000010=1' }], {
    leaderboards: [{ id: 9, memAddr: 'board' }], richPresence: 'Display:\nScore',
  }), true);
  assert.equal(await core.getRichPresence(), 'Score 4:17');
  assert.deepEqual(await core.drainLeaderboardEvents(), {
    overflow: false, events: [{ id: 9, type: 2, value: -17 }],
  });
  assert.deepEqual(await core.drainAchievementUnlocks(), [9]);
  await core.stopAchievementTracking();
  assert.deepEqual(await core.drainAchievementUnlocks(), []);
  assert.equal(await core.getRichPresence(), null);
  assert.equal(await core.drainLeaderboardEvents(), null);
  await core.destroy();
  assert.equal(await core.identifyAchievementMedia(), null);
  assert.deepEqual(events.slice(-2).map((e) => e.t), ['stop-and-flush', 'terminated']);
});
