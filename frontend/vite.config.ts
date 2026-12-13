import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

// The relayer SDK runs TFHE in WebAssembly; cross-origin isolation enables its threaded mode in dev.
export default defineConfig({
  base: "./",
  plugins: [react()],
  server: {
    headers: {
      "Cross-Origin-Opener-Policy": "same-origin",
      "Cross-Origin-Embedder-Policy": "require-corp",
    },
  },
  optimizeDeps: { exclude: ["@zama-fhe/relayer-sdk"] },
});
