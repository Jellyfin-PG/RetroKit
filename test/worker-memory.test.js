import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';

const require = createRequire(import.meta.url);
const { CoreRegistry, LibretroAdapter, RetroKit, WorkerLibretroAdapter } = require('../dist/retrokit.umd.cjs');

function workerFixture(canShare = true) {
  const source = readFileSync(new URL('../src/adapters/worker/libretro.worker.ts', import.meta.url), 'utf8');
  const {outputText} = ts.transpileModule(source, {
    compilerOptions: {module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022},
  });
  const messages = [];
  const intervals = new Map();
  let nextInterval = 1;
  let now = 100;
  const stats = { fullCopies: 0, rangeBytes: 0, size: 4 * 1024 * 1024 };
  class FakeLibretroAdapter {
    async init() {}
    async loadGame() {}
    async stop() {}
    rawGetOptions() { return []; }
    rawGetDiscCount() { return 1; }
    getSramPath() { return 'test.srm'; }
    hasSramRevisionSupport() { return false; }
    rawGetMemorySize() { return stats.size; }
    rawReadMemory(offset, length) {
      stats.rangeBytes += length;
      return Uint8Array.from({ length }, (_, i) => (offset + i) & 255);
    }
    copyMemoryInto(_offset, target) {
      stats.fullCopies++;
      target[0] = 91;
      return true;
    }
  }
  const fakeSelf = { postMessage: msg => messages.push(msg) };
  runInNewContext(outputText, {
    require(name) {
      if (name === '../LibretroAdapter') return { LibretroAdapter: FakeLibretroAdapter };
      if (name === './workerDomShim') return { installWorkerShims: () => ({ destroy() {}, updateCanvasRect() {} }) };
      throw new Error('Unexpected worker import: ' + name);
    },
    exports: {}, self: fakeSelf, AudioContext: class {},
    Uint8Array, SharedArrayBuffer: canShare ? SharedArrayBuffer : undefined,
    Date: class extends Date { static now() { return now; } },
    setInterval(callback, delay) {
      const id = nextInterval++;
      intervals.set(id, { callback, delay });
      return id;
    },
    clearInterval(id) { intervals.delete(id); },
  });
  let callId = 0;
  return {
    stats, messages, intervals,
    advance(ms) { now += ms; },
    tickMemory() { [...intervals.values()].find(item => item.delay === 50)?.callback(); },
    async rpc(method, args = []) {
      await fakeSelf.onmessage({data:{type:'rpc',callId: ++callId,method,args}});
      const result = messages.findLast(x => x.type === 'rpcResult');
      assert.equal(result.ok, true, result.error);
      return result.result;
    },
  };
}

test('worker does no whole-RAM copies until requested and stops when a read lease expires', async () => {
  const worker = workerFixture();
  await worker.rpc('init', [{id:'test',name:'Test',system:'nes',capabilities:{},canvas:{},sampleRate:48000}]);
  await worker.rpc('loadGame', [new Uint8Array(1)]);
  assert.equal(worker.stats.fullCopies, 0);
  assert.deepEqual([...worker.intervals.values()].map(t => t.delay), [500]);
  assert.deepEqual(await worker.rpc('rawReadMemory', [17, 3]), Uint8Array.of(17,18,19));
  assert.equal(worker.stats.rangeBytes, 3);
  assert.equal(worker.stats.fullCopies, 0);

  assert.equal(await worker.rpc('setMemoryMirroring', [true, 2000]), true);
  assert.equal(worker.stats.fullCopies, 1);
  const metadata = () => worker.messages.findLast(item => item.type === 'syncMeta');
  assert.equal(new Uint8Array(metadata().memorySab)[0], 91);
  worker.tickMemory();
  assert.equal(worker.stats.fullCopies, 2);
  worker.stats.size = 8 * 1024 * 1024;
  worker.tickMemory();
  assert.equal(metadata().memorySab.byteLength, worker.stats.size);
  worker.advance(2100);
  worker.tickMemory();
  assert.equal(worker.stats.fullCopies, 3);
  assert.equal(metadata().memorySab, null);
  assert.deepEqual([...worker.intervals.values()].map(t => t.delay), [500]);

  assert.equal(await worker.rpc('setMemoryMirroring', [true]), true);
  worker.advance(5000);
  worker.tickMemory();
  assert.equal(worker.stats.fullCopies, 5);
  await worker.rpc('stop');
  assert.equal(metadata().memorySab, null);
  assert.equal(worker.intervals.size, 0);
});

test('worker range reads are available without SharedArrayBuffer', async () => {
  const worker = workerFixture(false);
  await worker.rpc('init', [{id:'test',name:'Test',system:'nes',capabilities:{},canvas:{},sampleRate:48000}]);
  await worker.rpc('loadGame', [new Uint8Array(1)]);
  assert.equal(await worker.rpc('setMemoryMirroring', [true]), false);
  assert.deepEqual(await worker.rpc('rawReadMemory', [7,2]), Uint8Array.of(7,8));
  assert.equal(worker.stats.fullCopies, 0);
});

test('RetroKit range reads do not start mirroring and validate bounds', async () => {
  const meta = CoreRegistry.getCore('fceumm');
  const adapter = new WorkerLibretroAdapter(meta.id, meta.name, meta.system, meta.capabilities);
  adapter._cachedMemorySize = 64;
  const requests = [];
  adapter._rpc = async (method, args) => {
    requests.push({method,args});
    return Uint8Array.of(24,25);
  };
  const emu = new RetroKit({canvas:{}});
  emu._adapter = adapter;
  try {
    assert.deepEqual(await emu.readMemory(24,2), Uint8Array.of(24,25));
    assert.equal(await emu.readMemory(63,2), null);
    assert.equal(await emu.readMemory(-1,2), null);
    assert.deepEqual(requests,[{method:'rawReadMemory',args:[24,2]}]);
  } finally {
    emu._adapter = null;
    await emu.destroy();
  }
});

test('direct worker copy uses the current heap and never exposes the original memory to callers', () => {
  const meta = CoreRegistry.getCore('fceumm');
  const a = new LibretroAdapter(meta.id, meta.name, meta.system, meta.capabilities);
  a._module = {
    HEAPU8: Uint8Array.of(0,2,3,4,5),
    _retro_get_memory_data: () => 1,
    _retro_get_memory_size: () => 4,
  };
  const target = new Uint8Array(new SharedArrayBuffer(2));
  assert.equal(a.copyMemoryInto(1,target), true);
  assert.deepEqual(target, Uint8Array.of(3,4));
  a._module.HEAPU8 = Uint8Array.of(0,8,9,10,11);
  assert.equal(a.copyMemoryInto(1,target), true);
  assert.deepEqual(target, Uint8Array.of(9,10));
  assert.equal(a.copyMemoryInto(3,target), false);
  const bytes = a.rawReadMemory(1,2);
  bytes[0] = 0;
  assert.equal(a._module.HEAPU8[2], 9);
});
