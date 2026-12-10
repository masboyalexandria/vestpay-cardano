import { fileURLToPath } from "node:url";

import react from "@vitejs/plugin-react";
import { defineConfig, type Plugin } from "vite";
import { nodePolyfills } from "vite-plugin-node-polyfills";
import wasm from "vite-plugin-wasm";

// @harmoniclabs/cbor (pulled in by Mesh) is a circular CJS cluster:
// CborString -> Cbor -> SubCborRef -> CborString. It only initializes
// safely when entered through the package index (which loads Cbor
// first). Rollup's production ordering evaluates the inline
// CanBeCborString module before the index, entering the cycle through
// CborString and crashing with "Class extends value undefined".
// Swap CanBeCborString for a shim that defers its CborString require
// to call time (see shims/can-be-cbor-string.cjs).
function cborCycleShim(): Plugin {
  const shim = fileURLToPath(new URL("./shims/can-be-cbor-string.cjs", import.meta.url));
  return {
    name: "vestpay-cbor-cycle-shim",
    enforce: "pre",
    resolveId(source, importer) {
      if (
        importer?.includes("@harmoniclabs/cbor/") &&
        source.endsWith("CanBeCborString.js")
      ) {
        return shim;
      }
      return null;
    },
  };
}

// MeshJS 2.x pulls in WASM (CSL) modules and a few Node builtins (crypto
// pbkdf2 in @meshsdk/core-cst); the wasm + node-polyfills plugins let Vite
// bundle them for the browser. Build target esnext keeps top-level await
// native, so no TLA transform plugin is needed.
//
// Koios preprod sends no Access-Control-Allow-Origin on actual responses,
// so browsers block direct calls. Route Koios same-origin at /api/koios:
// this proxy covers local dev/preview; production uses the equivalent
// rewrite in vercel.json.
const koiosProxy = {
  "/api/koios": {
    target: "https://preprod.koios.rest",
    changeOrigin: true,
    rewrite: (path: string) => path.replace(/^\/api\/koios/, "/api/v1"),
  },
};

export default defineConfig({
  plugins: [
    cborCycleShim(),
    react(),
    wasm(),
    nodePolyfills({ globals: { Buffer: true, process: true } }),
  ],
  server: {
    proxy: koiosProxy,
  },
  preview: {
    proxy: koiosProxy,
  },
  build: {
    target: "esnext",
  },
  optimizeDeps: {
    exclude: ["@meshsdk/core", "@meshsdk/core-cst"],
  },
});
