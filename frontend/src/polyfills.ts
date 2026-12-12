import { Buffer } from "buffer";

// MeshJS's compiled output, and some of its own Node-built-in polyfill
// dependencies (crypto/stream shims, bip39, ...), reference the bare globals
// `Buffer` and `process` directly rather than importing them, so both must
// already exist on `globalThis` before any Mesh code runs. Import this file
// first, before anything else, in main.tsx. See vite.config.ts for why
// vite-plugin-node-polyfills' usual auto-inject can't be used for this.
if (typeof globalThis.Buffer === "undefined") {
  globalThis.Buffer = Buffer;
}
if (typeof (globalThis as { global?: unknown }).global === "undefined") {
  // crypto-browserify's `randombytes` shim reads `global.crypto` directly.
  (globalThis as unknown as { global: typeof globalThis }).global = globalThis;
}
if (typeof globalThis.process === "undefined") {
  // A minimal stand-in — just enough for code that checks `process.env.*` or
  // `process.browser`, or defers work with `process.nextTick`. This app
  // never runs in Node, so nothing reads real environment variables here.
  globalThis.process = {
    env: {},
    browser: true,
    version: "",
    nextTick: (cb: (...args: unknown[]) => void, ...args: unknown[]) =>
      Promise.resolve().then(() => cb(...args)),
  } as unknown as NodeJS.Process;
}
