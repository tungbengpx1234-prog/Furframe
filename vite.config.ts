import { copyFileSync, existsSync, mkdirSync } from "node:fs";
import { defineConfig, type Plugin } from "vite";
import { devApi } from "./server/dev-api";

const ISOLATION = {
  "Cross-Origin-Opener-Policy": "same-origin",
  "Cross-Origin-Embedder-Policy": "credentialless",
  "Origin-Agent-Cluster": "?1",
};

function copyOrt(): Plugin {
  const copy = () => {
    const src = "node_modules/onnxruntime-web/dist";
    if (!existsSync(src)) return;
    mkdirSync("public/ort", { recursive: true });
    for (const file of ["ort-wasm-simd-threaded.wasm", "ort-wasm-simd-threaded.mjs"]) {
      copyFileSync(`${src}/${file}`, `public/ort/${file}`);
    }
  };
  return {
    name: "copy-ort",
    buildStart: copy,
    configureServer: copy,
  };
}

export default defineConfig({
  plugins: [copyOrt(), devApi()],
  optimizeDeps: { exclude: ["onnxruntime-web"] },
  server: { host: "127.0.0.1", port: 5173, headers: ISOLATION },
  preview: { host: "127.0.0.1", port: 4173, headers: ISOLATION },
  build: { target: "es2022", sourcemap: false },
});
