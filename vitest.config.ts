import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { configDefaults, defineConfig } from "vitest/config";
import { unstable_readConfig } from "wrangler";

const migrationsDir = decodeURIComponent(new URL("./migrations", import.meta.url).pathname);
// Tests serve a small fixture panel instead of ui/dist, so they do not depend on a panel build.
// The rest of wrangler.jsonc's `assets` (binding, single-page-application, run_worker_first) still applies.
const panelFixtureDir = decodeURIComponent(new URL("./test/fixtures/panel", import.meta.url).pathname);

export default defineConfig(async () => {
  const migrations = await readD1Migrations(migrationsDir);
  // The Worker-first routing is done by Cloudflare's asset router, which tests that call the Worker
  // directly never pass through, so test/panel.test.ts checks the parsed config instead.
  const assetsConfig = unstable_readConfig({ config: "./wrangler.jsonc" }).assets;
  return {
    plugins: [
      cloudflareTest({
        wrangler: { configPath: "./wrangler.jsonc" },
        miniflare: {
          // Read here in Node, applied inside the Workers runtime by test/apply-migrations.ts.
          bindings: { TEST_MIGRATIONS: migrations, TEST_ASSETS_CONFIG: JSON.stringify(assetsConfig ?? null) },
          assets: { directory: panelFixtureDir },
        },
      }),
    ],
    test: {
      setupFiles: ["./test/apply-migrations.ts"],
      // The panel (ui/) has its own Vitest setup in jsdom; keep it out of the Workers runtime.
      exclude: [...configDefaults.exclude, "ui/**"],
    },
  };
});
