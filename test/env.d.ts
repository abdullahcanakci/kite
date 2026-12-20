import type { D1Migration } from "cloudflare:test";
import type { Env as KiteEnv } from "../src/env";

// Types `env` from "cloudflare:workers" in tests: the app's bindings plus the migrations.
declare global {
  namespace Cloudflare {
    interface Env extends KiteEnv {
      TEST_MIGRATIONS: D1Migration[];
      /** wrangler.jsonc's `assets`, as Wrangler parses it (vitest.config.ts). */
      TEST_ASSETS_CONFIG: string;
    }
  }
}
