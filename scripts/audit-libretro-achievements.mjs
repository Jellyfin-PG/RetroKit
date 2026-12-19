// Reports compile-time evidence, not server connectivity or per-game compliance.
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';
const args = process.argv.slice(2);
const requireNative = args.includes('--require-native');
const paths = args.filter(arg => arg !== '--require-native');
const files = [];
for (const path of paths) {
  if (statSync(path).isDirectory()) {
    for (const entry of readdirSync(path, { recursive: true }).sort()) {
      if (entry.endsWith('_libretro.wasm')) files.push(join(path, entry));
    }
  } else {
    files.push(path);
  }
}
if (!files.length) throw Error('Pass a Libretro Wasm artifact or a directory containing *_libretro.wasm');
for (const file of files) {
  const bytes = readFileSync(file);
  if (bytes.length < 8 || bytes.readUInt32LE(0) !== 0x6d736100) throw Error(file + ' is not WebAssembly');
  const markers = ['RichPresencePatch', 'submitlbentry', 'startsession'];
  const present = markers.filter(marker => bytes.includes(marker));
  const native = present.length === markers.length;
  console.log(`${basename(file)}: ${native ? 'official client strings found' : 'official client not detected'} (${present.join(', ') || 'no distinctive strings'})`);
  if (requireNative) {
    const js = readFileSync(file.replace(/\.wasm$/, '.js'), 'utf8');
    const bridge = ['_retrokit_ra_status', '_retrokit_ra_presence', '_retrokit_ra_http_done'];
    const missing = bridge.filter(name => !js.includes(name));
    if (missing.length) console.error(basename(file) + ': missing runtime exports ' + missing.join(', '));
    if (!native || missing.length) process.exitCode = 1;
  }
}
