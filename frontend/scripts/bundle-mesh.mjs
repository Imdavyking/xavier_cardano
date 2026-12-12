#!/usr/bin/env node
// Pre-bundles src/meshFacade.ts (which just re-exports what this app needs
// from @meshsdk/core and xavier_cardano-off-chain) into one flat ESM file,
// src/generated/mesh-bundle.js, using esbuild.
//
// Why: @harmoniclabs/cbor (pulled in transitively by @meshsdk/core's local
// script evaluator) has real circular `require()`s between its own files
// (Cbor/index.js <-> SubCborRef.js, via CborString). Node's CJS loader
// handles that fine, and so does esbuild's bundler — but Vite's production
// build runs CJS dependencies through @rollup/plugin-commonjs, which
// resolves this particular cycle in the wrong order and throws "Class
// extends value undefined is not a constructor or null" at import time
// (confirmed in a cardano-init-on-Cardano sandbox by bundling @harmoniclabs/cbor
// alone with esbuild and dynamically importing the result: it loads cleanly,
// where the Rollup-commonjs-processed build does not).
//
// esbuild resolving this in one pass (rather than Rollup's module-by-module
// commonjs interop) sidesteps the bug entirely: the generated file has no
// require() calls left for Rollup's commonjs plugin to touch, so Vite just
// treats it as ordinary ESM source. Re-run automatically before `vite
// build`/`vite dev` (see package.json's "prebuild"/"predev" scripts) —
// nothing needs to be committed.

import { build } from "esbuild";
import stdLibBrowser from "node-stdlib-browser";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const entry = resolve(here, "../src/meshFacade.ts");
const outfile = resolve(here, "../src/generated/mesh-bundle.js");

await build({
  entryPoints: [entry],
  outfile,
  bundle: true,
  format: "esm",
  platform: "browser",
  target: "es2022",
  // Some of @meshsdk/core's dependencies (its CST layer, mainly) import real
  // Node built-ins (`crypto`'s pbkdf2Sync, `stream`, `events`, ...) that a
  // browser doesn't have. node-stdlib-browser (already a transitive
  // dependency, via vite-plugin-node-polyfills) is the same alias map that
  // plugin uses inside Vite; esbuild's own `alias` option applies it here.
  alias: Object.fromEntries(
    Object.entries(stdLibBrowser).filter(([, target]) => target !== false),
  ),
  // Buffer/process are left as bare globals (same as @meshsdk/core's own
  // dist) — src/polyfills.ts supplies them before this module is imported.
  logLevel: "info",
});

console.log(`Bundled mesh facade -> ${outfile}`);
