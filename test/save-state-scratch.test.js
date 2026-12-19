import assert from 'node:assert/strict';
import test from 'node:test';
import { LibretroAdapter } from '../dist/retrokit.js';

const CACHE_LIMIT = 1024 * 1024;

function makeAdapter(module) {
  const adapter = new LibretroAdapter('sample', 'Sample', 'test', {
    saveStates: true,
  });
  adapter._module = module;
  return adapter;
}

function makeModule(size = 8) {
  const memory = new WebAssembly.Memory({ initial: 1 });
  const allocated = new Map();
  const calls = { malloc: [], free: [], save: [], load: [], lifecycle: [] };
  let next = 16;
  const module = {
    HEAPU8: new Uint8Array(memory.buffer),
    size,
    value: 0x21,
    calls,
    allocated,
    grow(pages) {
      memory.grow(pages);
      this.HEAPU8 = new Uint8Array(memory.buffer);
    },
    _malloc(length) {
      calls.malloc.push(length);
      if (this.outOfMemory) return 0;
      const ptr = next;
      next += Math.max(1, length);
      if (next > this.HEAPU8.byteLength) {
        this.grow(Math.ceil((next - this.HEAPU8.byteLength) / 65536));
      }
      allocated.set(ptr, length);
      return ptr;
    },
    _free(ptr) {
      assert.ok(allocated.delete(ptr), 'must free once on the owning module');
      calls.free.push(ptr);
      calls.lifecycle.push('free');
    },
    _retro_serialize_size() {
      return this.size;
    },
    _retro_serialize(ptr, length) {
      assert.ok(allocated.get(ptr) >= length);
      calls.save.push(ptr);
      if (this.beforeSave) this.beforeSave();
      if (this.rejectSave) return false;
      this.HEAPU8.fill(this.value, ptr, ptr + length);
      return true;
    },
    _retro_unserialize(ptr, length) {
      assert.ok(allocated.get(ptr) >= length);
      calls.load.push(this.HEAPU8.slice(ptr, ptr + length));
      if (this.rejectLoad) return false;
      return true;
    },
    abort() {
      calls.lifecycle.push('abort');
      assert.equal(allocated.size, 0, 'release before stopping the runtime');
    },
  };
  return module;
}

test('native saves and loads share one small allocation and return independent snapshots', async () => {
  const module = makeModule(64 * 1024);
  const adapter = makeAdapter(module);
  const first = await adapter.rawSaveState();
  module.value = 0x43;
  for (let i = 0; i < 50; i++) {
    const state = await adapter.rawSaveState();
    assert.equal(state.byteLength, module.size);
    assert.equal(state[0], 0x43);
    assert.ok(await adapter.rawLoadState(state));
    assert.equal(module.calls.load.at(-1)[0], 0x43);
  }
  assert.deepEqual(first, new Uint8Array(module.size).fill(0x21));
  assert.deepEqual(module.calls.malloc, [module.size]);
  assert.equal(module.calls.free.length, 0);
  assert.equal(module.allocated.size, 1);
  await adapter.destroy();
  assert.deepEqual(module.calls.lifecycle, ['free', 'abort']);
  assert.equal(module.allocated.size, 0);
  await adapter.destroy();
  assert.equal(module.calls.free.length, 1);
});

test('native save refreshes the heap after serialization and protects borrowed load bytes before growth', async () => {
  const module = makeModule();
  const adapter = makeAdapter(module);
  const original = module.HEAPU8;
  module.beforeSave = () => module.grow(1);
  assert.deepEqual(await adapter.rawSaveState(), new Uint8Array(8).fill(0x21));
  assert.equal(original.byteLength, 0);
  module.beforeSave = null;

  const borrowed = Buffer.from(module.HEAPU8.buffer, 1);
  const length = borrowed.byteLength;
  borrowed.fill(0x6a);
  assert.ok(await adapter.rawLoadState(borrowed));
  assert.equal(borrowed.byteLength, 0);
  assert.deepEqual(module.calls.load.at(-1), new Uint8Array(length).fill(0x6a));
  await adapter.destroy();
});

test('large states stay supported but are not retained; module changes release old scratch', async () => {
  const first = makeModule();
  const adapter = makeAdapter(first);
  await adapter.rawSaveState();

  const second = makeModule();
  adapter._module = second;
  await adapter.rawSaveState();
  assert.equal(first.allocated.size, 0);
  assert.equal(second.allocated.size, 1);

  second.size = CACHE_LIMIT + 1;
  assert.equal((await adapter.rawSaveState()).byteLength, second.size);
  assert.ok(await adapter.rawLoadState(new Uint8Array(second.size)));
  assert.deepEqual(second.calls.malloc, [8, second.size, second.size]);
  assert.equal(second.calls.free.length, 3);
  assert.equal(second.allocated.size, 0);
  await adapter.destroy();
});

test('failed or throwing operations cannot leave stale scratch or call native code with a null pointer', async () => {
  const module = makeModule();
  const adapter = makeAdapter(module);
  module.outOfMemory = true;
  assert.equal(await adapter.rawSaveState(), null);
  assert.equal(await adapter.rawLoadState(new Uint8Array(8)), false);
  assert.equal(module.calls.save.length, 0);
  assert.equal(module.calls.load.length, 0);
  assert.equal(module.calls.free.length, 0);

  module.outOfMemory = false;
  module.rejectSave = true;
  assert.equal(await adapter.rawSaveState(), null);
  assert.equal(module.allocated.size, 0);

  module.rejectSave = false;
  module.beforeSave = () => {
    throw new Error('native error');
  };
  await assert.rejects(adapter.rawSaveState(), /native error/);
  assert.equal(module.allocated.size, 0);

  module.beforeSave = null;
  module.rejectLoad = true;
  assert.equal(await adapter.rawLoadState(new Uint8Array(8)), false);
  assert.equal(module.allocated.size, 0);
  module.rejectLoad = false;
  assert.ok(await adapter.rawLoadState(new Uint8Array(8)));
  await adapter.destroy();
});

test('a reentrant ABI callback does not share an active scratch pointer', async () => {
  const module = makeModule();
  const adapter = makeAdapter(module);
  let nested;
  module.beforeSave = () => {
    nested = adapter.rawLoadState(Uint8Array.of(1, 2, 3));
  };

  assert.ok(await adapter.rawSaveState());
  assert.ok(await nested);
  assert.deepEqual(module.calls.malloc, [8, 3]);
  assert.equal(module.allocated.size, 1);
  await adapter.destroy();
});

test('existing EmulatorJS state APIs do not use native scratch', async () => {
  const module = makeModule();
  const initial = Uint8Array.of(1, 2, 3);
  let loaded;
  module.gameManager = {
    getState: () => initial,
    loadState: (bytes) => {
      loaded = bytes;
    },
  };
  const adapter = makeAdapter(module);
  assert.deepEqual(await adapter.rawSaveState(), initial);
  assert.ok(await adapter.rawLoadState(initial));
  assert.equal(loaded, initial);
  assert.deepEqual(module.calls.malloc, []);
  await adapter.destroy();
});

test('RetroArch queued save and load still bypass the native scratch for Asyncify cores', async () => {
  const module = makeModule();
  const expected = Uint8Array.of(1, 2, 3);
  const writes = new Map();
  const commands = [];
  module.FS = {
    writeFile: (path, bytes) => writes.set(path, bytes),
  };
  module.EmscriptenSendCommand = (cmd) => {
    commands.push(cmd);
  };
  const adapter = makeAdapter(module);
  adapter._ensureDirectories = () => {};
  adapter._findStateFiles = () => [];
  adapter._saveStateViaFs = async (useHotkey) => {
    assert.equal(useHotkey, false);
    return expected;
  };

  assert.equal(await adapter.rawSaveState(), expected);
  assert.ok(await adapter.rawLoadState(expected));
  assert.deepEqual(commands, ['LOAD_STATE']);
  assert.deepEqual([...writes.values()], [expected]);
  assert.deepEqual(module.calls.malloc, []);
  await adapter.destroy();
});
