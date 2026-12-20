import react from "@vitejs/plugin-react";
import { defineConfig } from "vitest/config";

/** `wrangler dev` serves the Worker, and so the API, here. */
const WORKER = "http://localhost:8787";
const DEV_PORT = 5173;
const DEV_ORIGINS = new Set([`http://localhost:${DEV_PORT}`, `http://127.0.0.1:${DEV_PORT}`]);

export default defineConfig({
  plugins: [react()],
  server: {
    port: DEV_PORT,
    strictPort: true,
    proxy: {
      "/api": {
        target: WORKER,
        changeOrigin: true,
        configure(proxy) {
          // The API refuses state-changing requests whose Origin is not its own (see src/api/app.ts).
          // Through this proxy the panel's origin is the dev server's, so rewrite it, but only when
          // it really is the dev server: any other site's Origin is passed on and refused.
          proxy.on("proxyReq", (proxyReq) => {
            const origin = proxyReq.getHeader("origin");
            if (typeof origin === "string" && DEV_ORIGINS.has(origin)) proxyReq.setHeader("origin", WORKER);
          });
        },
      },
    },
  },
  build: {
    outDir: "dist",
    emptyOutDir: true,
  },
  test: {
    environment: "jsdom",
    setupFiles: ["./test/setup.ts"],
    include: ["test/**/*.test.{ts,tsx}"],
    restoreMocks: true,
  },
});
