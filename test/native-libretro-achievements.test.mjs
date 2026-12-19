import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import ts from 'typescript';
import { LibretroAdapter } from '../dist/retrokit.js';

const source = await readFile(
  new URL('../src/utils/nativeLibretroAchievements.ts', import.meta.url),
  'utf8',
);
const js = ts.transpileModule(source, { compilerOptions: {
  module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022,
} }).outputText;
const { createNativeLibretroAchievements } = await import(
  'data:text/javascript,' + encodeURIComponent(js)
);
const page = 'https://example.test/web/';
const endpoint = '/connect';
const config = { endpoint, username: 'fixture', connectToken: 'not-a-real-token' };
const upstream = 'https://retroachievements.org/dorequest.php';

test('native Libretro uses only its app proxy and preserves upstream response', async () => {
  const client = createNativeLibretroAchievements(config, page, async (url, input) => {
    assert.equal(url.href, 'https://example.test/connect');
    assert.equal(input.method, 'POST');
    assert.equal(input.redirect, 'error');
    assert.equal(input.body.get('r'), 'startsession');
    assert.equal(input.body.get('h'), '0');
    return new Response('{"Success":true}', { status: 200 });
  });
  assert.match(client.configLines.join('\n'), /cheevos_hardcore_mode_enable = "false"/);
  const result = await client.request(upstream, 'r=startsession&u=fixture&t=not-a-real-token&h=0');
  assert.equal(result.status, 200);
  assert.deepEqual(JSON.parse(new TextDecoder().decode(result.body)), { Success: true });
});

test('native Libretro blocks foreign origins, account changes, and competitive requests', async () => {
  const never = () => assert.fail('Must not call the network');
  assert.throws(() => createNativeLibretroAchievements({ ...config, endpoint: 'https://other.test' }, page, never));
  assert.throws(() => createNativeLibretroAchievements({ ...config, username: 'fixture"\ncheevos_enable' }, page, never));
  const client = createNativeLibretroAchievements(config, page, never);
  await assert.rejects(client.request('https://other.test/dorequest.php', 'r=login2'));
  await assert.rejects(client.request(upstream, 'r=login2&u=other'));
  await assert.rejects(client.request(upstream, 'r=login2&u=fixture&t=other'));
  await assert.rejects(client.request(upstream, 'r=awardachievement&h=1'));
  await assert.rejects(client.request(upstream, 'r=submitlbentry'));
  await assert.rejects(client.request(upstream, 'r=patch&r=awardachievement'));
});

test('native Libretro aborts pending activity after the game closes', async () => {
  const client = createNativeLibretroAchievements(config, page, (_url, { signal }) =>
    new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true })),
  );
  const pending = client.request(upstream, 'r=ping');
  client.close();
  await assert.rejects(pending, { name: 'AbortError' });
});

test('RetroKit drains upstream practice scores and server-confirmed ranks separately', async () => {
  const adapter = new LibretroAdapter('gambatte', 'Gambatte', 'gbc', {});
  adapter._nativeRa = {};
  adapter._module = {
    retrokitRaRequest() {},
    _retrokit_ra_status: () => 1,
    cwrap: () => () => 'Fixture scene',
  };
  adapter._recordNativeRaEvent(1, 50, 0, '', '');
  adapter._recordNativeRaEvent(5, 50, 0, '-21', '');
  adapter._recordNativeRaEvent(5, 51, 0, '0', '');
  adapter._recordNativeRaEvent(3, 52, 2, '12:00', '12:00');
  const state = await adapter.pollNativeAchievements();
  assert.equal(state.mode, 'casual');
  assert.equal(state.richPresence, 'Fixture scene');
  assert.deepEqual(state.events, [
    { type: 'leaderboardStarted', id: 50 },
    { type: 'leaderboardFinished', id: 50, value: -21 },
    { type: 'leaderboardFinished', id: 51, value: 0 },
    { type: 'leaderboardAccepted', id: 52, rank: 2, score: '12:00', best: '12:00' },
  ]);
  assert.deepEqual((await adapter.pollNativeAchievements()).events, []);
});
