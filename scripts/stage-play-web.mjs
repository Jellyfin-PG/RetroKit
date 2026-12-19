#!/usr/bin/env node
// Validate and stage the stable Play! web release pair without touching a live demo.
import { copyFileSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { basename, join, resolve } from "node:path";

const args = process.argv.slice(2);
const [input, destination, ...options] = args;
if (!input || !destination || options.some((arg) => !["--require-symbols", "--require-frame-counter"].includes(arg))) {
  throw Error("Usage: node scripts/stage-play-web.mjs BUILD_DIRECTORY NEW_OUTPUT_DIRECTORY [--require-symbols] [--require-frame-counter]");
}
let source = resolve(input);
const output = resolve(destination);
const nonempty = (path) => {
  try {
    const stat = statSync(path);
    return stat.isFile() && stat.size > 0;
  } catch (err) {
    if (err.code === "ENOENT") return false;
    throw err;
  }
};
if (nonempty(join(source, "Release", "Play.wasm"))) source = join(source, "Release");
const pair = ["Play.js", "Play.wasm"];
for (const file of pair) {
  if (!nonempty(join(source, file))) throw Error(`Missing Play! runtime file: ${file}`);
}

const js = readFileSync(join(source, "Play.js"), "utf8");
const syntax = spawnSync(process.execPath, ["--input-type=module", "--check"], {
  input: js,
  encoding: "utf8",
});
if (syntax.error) throw syntax.error;
if (syntax.status !== 0) throw Error(syntax.stderr || "Play.js did not parse as an ES module");
const binary = readFileSync(join(source, "Play.wasm"));
new WebAssembly.Module(binary);
if (options.includes("--require-frame-counter") && !js.includes("_retrokit_get_video_frame_count")) {
  throw Error("Missing shared RetroKit FPS export in Play.js");
}
function containsBinding(name) {
  return binary.includes(Buffer.from(name + "\0"));
}
const required = [
  "retrokitGetRamPointer", "retrokitGetRamSize",
  "retrokitBeginState", "retrokitPollState", "retrokitGetMemoryCardPath", "retrokitDiscWorkerProtocol",
  "retrokitEePairFused", "retrokitEePairBuilds",
  "retrokitSetButton", "retrokitSetAxis", "retrokitResetInput",
];
const scratchOnly = [
  "retrokitQaPause", "retrokitQaStart", "retrokitQaHash",
  "retrokitSetEeTrace", "retrokitStartEeTrace", "retrokitSetEeDirectTrace",
  "playRustCaptureArm",
];
for (const name of required) {
  if (!containsBinding(name)) throw Error(`Missing Play! binding: ${name}`);
}
for (const name of scratchOnly) {
  if (containsBinding(name)) throw Error(`Refusing scratch Play! build: ${name}`);
}
const files = [...pair];
const symbols = nonempty(join(source, "Play.js.symbols"));
if (options.includes("--require-symbols") && !symbols) throw Error("Missing Play.js.symbols");
if (symbols) files.push("Play.js.symbols");
if (nonempty(join(source, "Play.worker.js"))) files.push("Play.worker.js");
else if (js.includes("Play.worker.js")) throw Error("Play.js references a missing worker");

const info = [
  ["ps2web", process.env.PS2WEB_REF],
  ["play", process.env.PLAY_SRC_SHA],
  ["codegen", process.env.PLAY_CODEGEN_SHA],
  ["emsdk", process.env.EMSDK_VERSION],
  ["retrokit", process.env.GITHUB_SHA],
].filter(([, value]) => value);
const selected = files.map((file) => [join(source, file), file]);
// Never mix a prior worker, symbols, or WebAssembly binary with a new release.
mkdirSync(output);
for (const [path, file] of selected) copyFileSync(path, join(output, file));
const sums = selected.map(([path, file]) =>
  `${createHash("sha256").update(readFileSync(path)).digest("hex")}  ${basename(file)}`);
writeFileSync(join(output, "SHA256SUMS"), sums.join("\n") + "\n");
if (info.length) writeFileSync(join(output, "build-info.txt"),
  info.map(([key, value]) => `${key}=${value}`).join("\n") + "\n");
console.log(`Validated stable Play! runtime; staged ${files.join(", ")}`);

