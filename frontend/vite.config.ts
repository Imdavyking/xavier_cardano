import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// MeshJS's runtime surface is pre-bundled by scripts/bundle-mesh.mjs (run
// automatically before `dev`/`build` — see package.json's "predev"/
// "prebuild") into src/generated/mesh-bundle.js, a flat ESM file with no
// require() calls left in it. Vite/Rollup then just treats it as ordinary
// application source — see that script's header comment for why this is
// necessary (a real circular-require bug in one of Mesh's own transitive
// dependencies that only surfaces when Rollup's commonjs interop processes
// it, not when esbuild does).
//
// The generated bundle still references the bare globals `Buffer`/`process`
// (same as @meshsdk/core's own dist does) rather than importing them;
// src/polyfills.ts assigns both onto `globalThis` before anything else runs
// (imported first, in main.tsx).
export default defineConfig({
  plugins: [react()],
  build: {
    chunkSizeWarningLimit: 10_000,
  },
});
