import { readFileSync } from 'node:fs';

const path = process.argv[2];
if (!path) throw new Error('Usage: node scripts/check-dolphin-webgpu-bridge.mjs dolphin.wasm');

const wasm = readFileSync(path);
new WebAssembly.Module(wasm);

// Check native reply names, which cross the Wasm/JS boundary as strings.
// LLVM may inline the request comparison and omit the original command text.
const replies = [
  'retrokit-ram',
  'retrokit-ra-hash',
  'retrokit-ra-events',
  'retrokit-ra-control',
  'retrokit-ra-boards',
  'retrokit-ra-presence',
];
const missing = replies.filter((reply) => !wasm.includes(Buffer.from(reply + '\0')));
if (missing.length) throw new Error('Dolphin Wasm is missing bridge replies: ' + missing.join(', '));

console.log('Dolphin Wasm contains all required native bridge replies.');
