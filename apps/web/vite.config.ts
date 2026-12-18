/// <reference types="vitest/config" />
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

const API = process.env.AKTORIS_API ?? "http://127.0.0.1:4317";

export default defineConfig({
  plugins: [react(), tailwindcss()],
  // `vite` (dev) proxies the API to a running `aktoris dev` server; the production build is served by that server itself.
  server: { port: 5173, proxy: { "/v1": API, "/healthz": API } },
  build: { outDir: "dist", sourcemap: false },
  test: { environment: "jsdom", setupFiles: ["./src/test-setup.ts"], css: false },
});
