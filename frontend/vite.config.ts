import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

// The relayer SDK runs TFHE in WebAssembly; cross-origin isolation enables its threaded mode.
const isolation = {
  "Cross-Origin-Opener-Policy": "same-origin",
  "Cross-Origin-Embedder-Policy": "require-corp",
};

export default defineConfig({
  base: "./",
  plugins: [react()],
  // Same headers in production: see vercel.json.
  server: { headers: isolation },
  preview: { headers: isolation },
  optimizeDeps: { exclude: ["@zama-fhe/relayer-sdk"] },
});
