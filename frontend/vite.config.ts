import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";
import { nodePolyfills } from "vite-plugin-node-polyfills";
import wasm from "vite-plugin-wasm";

// MeshJS 2.x pulls in WASM (CSL) modules and a few Node builtins (crypto
// pbkdf2 in @meshsdk/core-cst); the wasm + node-polyfills plugins let Vite
// bundle them for the browser. Build target esnext keeps top-level await
// native, so no TLA transform plugin is needed.
export default defineConfig({
  plugins: [
    react(),
    wasm(),
    nodePolyfills({ globals: { Buffer: true, process: true } }),
  ],
  build: {
    target: "esnext",
  },
  optimizeDeps: {
    exclude: ["@meshsdk/core", "@meshsdk/core-cst"],
  },
});
