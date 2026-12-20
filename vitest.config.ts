import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { configDefaults, defineConfig } from "vitest/config";
import { unstable_readConfig } from "wrangler";

const migrationsDir = decodeURIComponent(new URL("./migrations", import.meta.url).pathname);
// Tests serve a small fixture panel instead of ui/dist, so they do not depend on a panel build.
// The rest of wrangler.jsonc's `assets` (binding, single-page-application, run_worker_first) still applies.
const panelFixtureDir = decodeURIComponent(new URL("./test/fixtures/panel", import.meta.url).pathname);

// Without a .dev.vars file the plugin loads .env as Worker variables, and .env holds the deploy
// settings (README, "Deploy your own"). Tests must not depend on whether a deployer has one.
process.env.CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV = "false";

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
      // scripts/ are plain Node (the deploy tooling), tested with node:test, not in workerd.
      exclude: [...configDefaults.exclude, "ui/**", "scripts/**"],
    },
  };
});
