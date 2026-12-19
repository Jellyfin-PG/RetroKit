import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';

// Synthetic, locally authored PowerPC disc; no commercial game or network award.
const destination = path.resolve(process.argv[2] ?? '.');
if (!fs.existsSync(path.join(destination, 'web', 'retrokit-gamecube.js')) ||
    !fs.existsSync(path.join(destination, 'web', 'dolphin.wasm')))
  throw new Error('Pass the prepared, built GameCube source tree as the first argument.');

const disc = Buffer.alloc(1024 * 1024);
const write = (offset, n) => disc.writeUInt32BE(n >>> 0, offset);
const fill = (offset, words) => words.forEach((n, i) => write(offset + i * 4, n));
const lis = (r, n) => 0x3c000000 | (r << 21) | n;
const li = (r, n) => 0x38000000 | (r << 21) | n;
const ori = (r, n) => 0x60000000 | (r << 21) | (r << 16) | n;
const stw = (r, b, o) => 0x90000000 | (r << 21) | (b << 16) | o;
const lwz = (r, b, o) => 0x80000000 | (r << 21) | (b << 16) | o;
const stb = (r, b, o) => 0x98000000 | (r << 21) | (b << 16) | o;
const blr = 0x4e800020;

disc.write('RAHE01', 0);
disc.write('RetroKit GameCube Achievements Browser Fixture', 0x20);
write(0x1c, 0xc2339f3d);
write(0x420, 0x5000);
write(0x424, 0x8000);
write(0x428, 12);
write(0x42c, 12);
write(0x8000, 0x01000000);
write(0x8008, 1);

const app = 0x2460;
disc.write('2026/12/19', 0x2440);
write(0x2450, 0x81200000);
write(0x2454, 0xa4);
write(0x2458, 0);
// Apploader entry installs the three standard callbacks.
fill(app, [lis(6, 0x8120), ori(6, 0x40), stw(6, 3, 0), ori(6, 4), stw(6, 4, 0),
  lis(6, 0x8120), ori(6, 0x90), stw(6, 5, 0), blr]);
fill(app + 0x40, [blr]);
// The load callback requests a single app code segment on its first invocation.
const loadSegment = [lis(6, 0x8120), lwz(7, 6, 0xa0), 0x2c070000, 0x40820000,
  li(7, 1), stw(7, 6, 0xa0), lis(7, 0x8000), ori(7, 0x4000), stw(7, 3, 0),
  li(7, 0x20), stw(7, 4, 0), li(7, 0x5100), stw(7, 5, 0), li(3, 1), blr, li(3, 0), blr];
loadSegment[3] |= (15 - 3) * 4;
fill(app + 0x44, loadSegment);
fill(app + 0x90, [lis(3, 0x8000), ori(3, 0x4000), blr]);
// Guest code writes a changing time-base bit to RAM at 0x80010000.
fill(0x5100, [lis(4, 0x8001), 0x7c6c42e6,
  0x54000000 | (3 << 21) | (3 << 16) | (8 << 11) | (31 << 6) | (31 << 1),
  stb(3, 4, 0), 0x4bfffff4]);
write(0x5000, 0x100);
write(0x5048, 0x80004000);
write(0x5090, 0x20);
write(0x50e0, 0x80004000);
const expected = createHash('md5').update(disc.subarray(0, app + 0xa4))
  .update(disc.subarray(0x100, 0x120)).digest('hex');
fs.writeFileSync(path.join(destination, 'retrokit-achievement-fixture.iso'), disc);
fs.writeFileSync(path.join(destination, 'retrokit-achievement-fixture.html'), `<!DOCTYPE html>
<meta charset="utf-8"><canvas width="320" height="240"></canvas>
<script type="module">
const result = window.fixture = { phase: 'start', logs: [] };
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let core;
try {
  const { createGameCube } = await import('/web/retrokit-gamecube.js');
  core = await createGameCube({
    canvas: document.querySelector('canvas'),
    onEvent: (event) => {
      if (event.t === 'fatal' || event.t === 'notify') result.logs.push(event);
    },
  });
  const restricted = new URLSearchParams(location.search).has('restricted');
  if (restricted && !await core.restrictSession()) throw Error('Native core did not acknowledge the pre-boot restriction');
  const image = await (await fetch('/retrokit-achievement-fixture.iso')).blob();
  result.phase = 'boot';
  await core.loadGame(image, { name: 'fixture.iso', gameId: 'retrokit-fixture' });
  if (restricted) {
    if (!await core.saveState(1)) throw Error('Restricted slot save failed');
    if (await core.loadState(1)) throw Error('Restricted slot load succeeded');
    const bytes = await core.exportState();
    if (!bytes?.length) throw Error('Restricted state creation was blocked');
    if (await core.importState(bytes)) throw Error('Restricted core restored its own valid snapshot');
  } else if (core.restrictSession && await core.restrictSession()) {
    throw Error('Casual boot accepted a late restriction');
  }
  result.phase = 'hash';
  result.hash = await core.identifyAchievementMedia();
  if (result.hash !== '${expected}') throw Error('Wrong disc hash: ' + result.hash);
  result.before = (await core.readMemory(0x10000, 1))?.[0];
  result.phase = 'configure';
  if (!await core.configureAchievementRules([{ id: 9, memAddr: '0xH010000=1' }], {
    leaderboards: [{ id: 10, memAddr: 'STA:0xH010000=1::CAN:0=1::SUB:0xH010000=0::VAL:0xH010000' }],
    richPresence: 'Display:\\nRetroKit fixture',
  })) throw Error('Native core rejected the fixture rules');
  result.phase = 'drain';
  for (let i = 0; i < 60; i++) {
    await wait(125);
    const unlocked = await core.drainAchievementUnlocks();
    if (unlocked.length) { result.unlocked = unlocked; break; }
  }
  if (JSON.stringify(result.unlocked) !== '[9]') throw Error('No unique fixture trigger');
  if ((await core.drainAchievementUnlocks()).length) throw Error('Duplicate native trigger');
  result.richPresence = await core.getRichPresence();
  if (result.richPresence !== 'RetroKit fixture') throw Error('Incorrect Rich Presence');
  for (let i = 0; i < 60; i++) {
    const stream = await core.drainLeaderboardEvents();
    if (stream?.overflow) throw Error('Leaderboard event overflow');
    const finish = stream?.events.find((event) => event.id === 10 && event.type === 2);
    if (finish) { result.leaderboard = finish.value; break; }
    await wait(125);
  }
  if (result.leaderboard !== 0) throw Error('Missing or incorrect local leaderboard result');
  await core.stopAchievementTracking();
  if ((await core.drainAchievementUnlocks()).length) throw Error('Trigger after stop');
  await core.destroy();
  result.phase = 'passed';
} catch (error) {
  result.phase = 'failed';
  result.error = error.stack || String(error);
  if (core) await core.destroy().catch(() => {});
}
</script>
`);
console.log('Open /retrokit-achievement-fixture.html. Expected disc hash:', expected);
