// SPDX-License-Identifier: GPL-2.0-or-later
import * as S from './shared.js';
import { initGPU, GpuRenderer } from './gpu.js';
import { createGameCubeBridge, decodeRamReply } from './retrokit-bridge.js';
import { attachAudio, detachAudio, unlockAudio } from '../audio/audio.js';
import { emulatorMemoryBudget } from './memory-budget.js';
import { isStateFile, makeStateFile, stateDirectory } from './state-files.js';
import { removeSlotFile, withStateSlot } from './state-slots.js';

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function openSlots() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open('retrokit-gamecube-slots', 1);
    request.onupgradeneeded = () => request.result.createObjectStore('slots');
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
    request.onblocked = () => reject(new Error('GameCube save storage is blocked.'));
  });
}

function slotOperation(db, key, next) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction('slots', next ? 'readwrite' : 'readonly');
    const slots = tx.objectStore('slots');
    const get = slots.get(key);
    let old;
    get.onsuccess = () => {
      old = get.result;
      if (next) slots.put(next, key);
    };
    tx.oncomplete = () => resolve(old);
    tx.onabort = tx.onerror = () => reject(tx.error);
  });
}

/** A single headless WebGPU runtime. The host owns the canvas and UI. */
export async function createGameCube({ canvas, onEvent = () => {} } = {}) {
  if (!canvas?.getContext || !globalThis.crossOriginIsolated || !navigator.gpu) {
    throw new Error('A canvas, WebGPU, and COOP/COEP cross-origin isolation are required.');
  }
  const gpu = await initGPU();
  const url = new URL('./host-worker.js', import.meta.url);
  const budget = emulatorMemoryBudget({
    coarse: matchMedia('(pointer:coarse)').matches, userAgent: navigator.userAgent,
    platform: navigator.platform, maxTouchPoints: navigator.maxTouchPoints,
  });
  url.searchParams.set('mem', String(budget.initialMiB));
  if (budget.fixed) url.searchParams.set('grow', '0');
  const worker = new Worker(url, { type: 'module' });

  const replies = new Map(), reads = new Map(), hashes = new Map();
  const achievements = new Map();
  let achievementEnabled = false, achievementGeneration = 0, restrictedSession = false;
  let heap, shared, audio, renderer, raf, db, bootResult, gameKey;
  let ready, abort, readyFlag = false, nextId = 0, nextReadId = 0, busy = false, destroyed = false;
  const readiness = new Promise((resolve, reject) => { ready = resolve; abort = reject; });
  const view = () => new Uint32Array(heap);
  const state = () => heap ? Atomics.load(view(), (shared + S.CORE_STATE) >> 2) : 100;
  const cmd = (text) => worker.postMessage({ t: 'cmd', text });
  const emit = (message) => { try { onEvent(message); } catch { /* host callbacks do not drive the core */ } };
  function pending(map, id, ms, send, length) {
    return new Promise((resolve) => {
      const finish = (value) => { clearTimeout(timer); map.delete(id); resolve(value); };
      const timer = setTimeout(() => finish(null), ms);
      map.set(id, { finish, length });
      try { send(); } catch { finish(null); }
    });
  }
  function rpc(t, props, ms = 75000) {
    const id = ++nextId;
    return pending(replies, id, ms, () => worker.postMessage({ t, id, ...props }));
  }
  function achievementRequest(action, payload = '') {
    const id = ++nextId;
    return pending(achievements, id, 2500, () => cmd('retrokit-ra-' + action + ' ' + id + payload));
  }
  async function diskState(mode, path) {
    const reply = (await rpc('disk-state', { mode, path }))?.data;
    if (!reply?.ok) throw new Error(reply?.error ?? 'Dolphin did not confirm the save-state operation.');
    return reply;
  }
  function maybeReady() { if (heap && readyFlag) ready(); }

  worker.onerror = (event) => {
    const error = new Error(event.message || 'Dolphin worker failed.');
    abort(error);
    emit({ t: 'fatal', s: error.message });
  };
  worker.onmessage = ({ data: m }) => {
    if (m.t === 'fsdata') { replies.get(m.id)?.finish({ data: m.data }); return; }
    if (m.t === 'memory') {
      heap = m.buffer;
      shared = m.shared;
      audio = m.audio;
      maybeReady();
    } else if (m.t === 'fatal') {
      abort(new Error(m.s));
    } else if (m.t === 'notify') {
      if (m.kind === 'ready') { readyFlag = true; maybeReady(); }
      if (m.kind === 'booted' || m.kind === 'error') {
        bootResult?.(m.kind === 'booted' ? true : new Error(m.text));
      }
      if (m.kind === 'retrokit-ra-hash') {
        const reply = /^(\d+):([0-9a-f]{32})?$/.exec(m.text);
        if (reply) hashes.get(Number(reply[1]))?.finish(reply[2] ?? null);
        return;
      }
      if (m.kind === 'retrokit-ra-presence' || m.kind === 'retrokit-ra-boards') {
        const result = /^(\d+):([\s\S]*)$/.exec(m.text);
        if (result) achievements.get(Number(result[1]))?.finish(result[2]);
        return;
      }
      if (m.kind === 'retrokit-ra-control' || m.kind === 'retrokit-ra-events') {
        const result = /^(\d+):([\d,]*)$/.exec(m.text);
        if (result) achievements.get(Number(result[1]))?.finish(result[2]);
        return;
      }
      if (m.kind === 'retrokit-ram') {
        const id = Number(m.text.split(':', 1)[0]);
        const waiter = reads.get(id);
        if (waiter) waiter.finish(decodeRamReply(m.text, waiter.length));
        return;
      }
    }
    emit(m);
  };
  try {
    let timer;
    await Promise.race([readiness, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('Dolphin did not become ready.')), 30000);
    })]).finally(() => clearTimeout(timer));
    view()[(shared + S.GPU_CAPS) >> 2] = gpu.dualSrc ? 1 : 0;
    renderer = new GpuRenderer(gpu, canvas, heap, shared, (s) => emit({ t: 'log', s }));
    if (audio) attachAudio(heap, audio);
    const frame = () => { raf = requestAnimationFrame(frame); renderer.frame(); };
    raf = requestAnimationFrame(frame);
  } catch (error) {
    worker.terminate();
    throw error;
  }

  // Lifecycle and slot operations are serialized; callers never overlap a save with teardown.
  async function exclusive(run) {
    if (destroyed || busy) throw new Error('GameCube runtime is busy or closed.');
    busy = true;
    try { return await run(); } finally { busy = false; }
  }
  async function stop() {
    achievementGeneration++;
    achievementEnabled = false;
    for (const map of [hashes, achievements]) for (const waiter of map.values()) waiter.finish(null);
    const u32 = view();
    const i32 = new Int32Array(heap);
    Atomics.store(u32, (shared + S.ABORT_WAIT) >> 2, 1);
    Atomics.notify(i32, (shared + S.SW_ACK) >> 2);
    Atomics.notify(i32, (shared + S.FRAMES_DONE) >> 2);
    const result = await rpc('stop-and-flush', {}, 10000);
    if (!result || result.data !== null) throw new Error(result?.data ?? 'Dolphin did not confirm memory-card flush.');
    gameKey = null;
  }
  async function saveSlot(slot, load) {
    return exclusive(async () => {
      if (!gameKey || state() !== 2 || (load && restrictedSession)) return false;
      const key = JSON.stringify([gameKey, slot]);
      db ??= await openSlots();
      return withStateSlot(key, async () => {
        if (load) {
          const file = await slotOperation(db, key);
          if (!isStateFile(file)) return false;
          await diskState('load', file);
          return true;
        }
        const file = makeStateFile();
        let committed = false;
        try {
          await diskState('save', file);
          const previous = await slotOperation(db, key, file);
          committed = true;
          if (isStateFile(previous)) await removeSlotFile(previous).catch(() => {});
          return true;
        } finally {
          if (!committed) worker.postMessage({ t: 'disk-remove', path: file });
        }
      });
    });
  }
  const { input, ...bridge } = createGameCubeBridge({
    names: S.PAD_INPUTS,
    commit: () => { if (!destroyed) new Float32Array(heap).set(input, (shared + S.PAD) >> 2); },
    memory: (offset, length) => {
      if (destroyed || busy || !gameKey || state() !== 2 || reads.size >= 8) return Promise.resolve(null);
      const id = nextReadId = (nextReadId % 0xffffffff) + 1;
      return pending(reads, id, 1500, () => cmd('retrokit-ram ' + id + ' ' + offset + ' ' + length), length);
    },
    saveSlot: (slot) => saveSlot(slot, false),
    loadSlot: (slot) => saveSlot(slot, true),
  });

  async function stateBytes(data) {
    return exclusive(async () => {
      if (!gameKey || state() !== 2 || (data && restrictedSession)) return data ? false : null;
      const directory = await stateDirectory();
      const file = makeStateFile();
      try {
        if (data) {
          const writable = await (await directory.getFileHandle(file, { create: true })).createWritable();
          try { await writable.write(data); await writable.close(); }
          catch (error) { await writable.abort().catch(() => {}); throw error; }
          await diskState('load', file);
          return true;
        }
        await diskState('save', file);
        return new Uint8Array(await (await (await directory.getFileHandle(file)).getFile()).arrayBuffer());
      } finally {
        await directory.removeEntry(file).catch(() => {});
      }
    });
  }
  async function cardRequest(t, props = {}) {
    const reply = (await rpc(t, props, 10000))?.data;
    if (!reply?.ok) throw new Error(reply?.error ?? 'Dolphin did not confirm the memory-card operation.');
    return reply.cards;
  }

  return Object.freeze({
    ...bridge,
    unlockAudio,
    exportState: () => stateBytes(),
    importState: (bytes) => bytes instanceof Uint8Array && bytes.byteLength
      ? stateBytes(bytes) : Promise.resolve(false),
    exportCards: () => exclusive(() => cardRequest('retrokit-card-export')),
    importCards: (cards) => exclusive(() => cardRequest('retrokit-card-import', { cards })),
    flushCards: () => exclusive(() => cardRequest('retrokit-card-flush')),
    identifyAchievementMedia() {
      if (destroyed || busy || !gameKey || state() !== 2 || hashes.size)
        return Promise.resolve(null);
      const id = ++nextId;
      return pending(hashes, id, 10000, () => cmd('retrokit-ra-hash ' + id));
    },
    async configureAchievementRules(rules, { leaderboards = [], richPresence = '' } = {}) {
      if (destroyed || busy || !gameKey || state() !== 2 || !Array.isArray(rules) ||
          !Array.isArray(leaderboards) || leaderboards.length > 256 ||
          typeof richPresence !== 'string' || richPresence.length > 131072 || richPresence.includes('\0') ||
          (!rules.length && !leaderboards.length && !richPresence) ||
          rules.length > 2048 || achievements.size) return false;
      let size = 0;
      const ids = new Set();
      const records = [];
      for (const rule of rules) {
        if (!rule || !Number.isInteger(rule.id) || rule.id <= 0 || rule.id > 0xffffffff ||
            ids.has(rule.id) || typeof rule.memAddr !== 'string' || !rule.memAddr.length ||
            rule.memAddr.length > 32768 || !/^[\x20-\x7e]+$/.test(rule.memAddr)) return false;
        ids.add(rule.id);
        const record = rule.id + ' ' + rule.memAddr;
        size += record.length + 1;
        if (size > 4 * 1024 * 1024) return false;
        records.push(record);
      }
      ids.clear();
      for (const board of leaderboards) {
        if (!board || !Number.isInteger(board.id) || board.id <= 0 || board.id > 0xffffffff ||
            ids.has(board.id) || typeof board.memAddr !== 'string' || !board.memAddr.length ||
            board.memAddr.length > 32768 || !/^[\x20-\x7e]+$/.test(board.memAddr)) return false;
        ids.add(board.id);
        const record = 'L ' + board.id + ' ' + board.memAddr;
        size += record.length + 1;
        if (size > 4 * 1024 * 1024) return false;
        records.push(record);
      }
      if (richPresence) {
        size += new TextEncoder().encode(richPresence).byteLength + 3;
        if (size > 4 * 1024 * 1024) return false;
        records.push('P ' + richPresence);
      }
      const generation = ++achievementGeneration;
      achievementEnabled = false;
      const ready = await achievementRequest('config', '\n' + records.join('\n'));
      if (generation !== achievementGeneration) return false;
      achievementEnabled = ready === '1';
      if (!achievementEnabled && !destroyed && gameKey) cmd('retrokit-ra-clear ' + ++nextId);
      return achievementEnabled;
    },
    async drainAchievementUnlocks() {
      if (!achievementEnabled || destroyed || busy || !gameKey || state() !== 2 || achievements.size) return [];
      const result = await achievementRequest('drain');
      return achievementEnabled && result ? result.split(',').map(Number).filter((id) =>
        Number.isSafeInteger(id) && id > 0 && id <= 0xffffffff) : [];
    },
    async getRichPresence() {
      if (!achievementEnabled || destroyed || busy || !gameKey || state() !== 2 || achievements.size) return null;
      const generation = achievementGeneration;
      const result = await achievementRequest('presence');
      return generation === achievementGeneration && achievementEnabled ? result : null;
    },
    async drainLeaderboardEvents() {
      if (!achievementEnabled || destroyed || busy || !gameKey || state() !== 2 || achievements.size) return null;
      const generation = achievementGeneration;
      const result = await achievementRequest('boards');
      if (!result || generation !== achievementGeneration || !achievementEnabled) return null;
      const [overflow, ...rows] = result.split(';');
      if (overflow === '1') return { overflow: true, events: [] };
      if (overflow !== '0' || rows.length > 1024) return null;
      const events = [];
      for (const row of rows) {
        if (!/^\d+,[012],-?\d+$/.test(row)) return null;
        const [id, type, value] = row.split(',').map(Number);
        if (!Number.isInteger(id) || id <= 0 || id > 0xffffffff ||
            !Number.isInteger(value) || value < -2147483648 || value > 2147483647) return null;
        events.push({ id, type, value });
      }
      return { overflow: false, events };
    },
    async stopAchievementTracking() {
      achievementGeneration++;
      achievementEnabled = false;
      for (const waiter of achievements.values()) waiter.finish(null);
      if (!destroyed && gameKey) await achievementRequest('clear');
    },
    restrictSession: () => exclusive(async () => {
      if (restrictedSession) return true;
      if (gameKey || state() !== 100 || achievements.size) return false;
      restrictedSession = (await achievementRequest('restrict')) === '1';
      return restrictedSession;
    }),
    getFps: () => destroyed ? 0 : new Float32Array(heap)[(shared + S.FPS) >> 2] ?? 0,
    setSpeed: (ratio) => {
      if (!destroyed && Number.isFinite(ratio) && ratio > 0 && (!restrictedSession || ratio >= 1)) cmd('set speed ' + ratio);
    },
    loadGame(file, { name = file?.name, gameId } = {}) {
      if (!(file instanceof Blob) || typeof name !== 'string' ||
          !/^[^/\\\r\n\0]+\.(iso|gcm|rvz|gcz|ciso|wia|dol|elf)$/i.test(name) ||
          typeof gameId !== 'string' || !gameId.length) {
        return Promise.reject(new Error('Provide a GameCube File/Blob, supported filename, and stable gameId.'));
      }
      return exclusive(async () => {
        if (gameKey || state() !== 100) await stop();
        bridge.clearInput();
        cmd('set backend WebGPU');
        cmd('set cpu 6');
        cmd('set dualcore 1');
        cmd('set ir 1');
        cmd('set speed 1');
        let timer;
        try {
          await new Promise((resolve, reject) => {
            bootResult = (result) => result === true ? resolve() : reject(result);
            timer = setTimeout(() => reject(new Error('Dolphin did not acknowledge boot.')), 30000);
            worker.postMessage({ t: 'file', file, name });
          });
          const deadline = Date.now() + 30000;
          while (state() !== 2) {
            if (Date.now() >= deadline) throw new Error('Dolphin acknowledged boot but did not enter gameplay.');
            await delay(50);
          }
          gameKey = gameId;
        } finally { bootResult = null; clearTimeout(timer); }
      });
    },
    stop: () => exclusive(stop),
    destroy: () => exclusive(async () => {
      await stop();
      destroyed = true;
      cancelAnimationFrame(raf);
      if (audio) detachAudio(heap);
      renderer.destroy();
      worker.terminate();
      db?.close();
      for (const map of [replies, reads, hashes, achievements]) for (const waiter of map.values()) waiter.finish(null);
    }),
  });
}
