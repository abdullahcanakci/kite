// Tests for scripts/deploy.mjs. Plain node:test, not Vitest: the root Vitest config runs every test
// inside workerd, where a Node script's file system and child processes do not exist. Run by
// `npm test` after Vitest. Each test works in its own temp folder with a copy of wrangler.jsonc and
// a fake command runner, so nothing is spawned and nothing reaches Cloudflare.

import assert from "node:assert/strict";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import { fileURLToPath } from "node:url";

import {
  ACCESS_PUBLIC_PATHS,
  CHECKED_WRANGLER,
  VAPID_SECRET,
  ensureVapidKey,
  parseSecretList,
  LOCAL_FILE,
  buildLocalConfig,
  deploy,
  deploySteps,
  main,
  parseDotEnv,
  parseJsonc,
  validateEnv,
} from "./deploy.mjs";

const repo = fileURLToPath(new URL("..", import.meta.url));
const AUD = "a".repeat(64);
const ACCOUNT = "0123456789abcdef0123456789abcdef";
const DB_ID = "11111111-2222-4333-8444-555555555555";
const KV_ID = "0123456789abcdef0123456789abcdef";
const VALID = {
  KITE_HOSTNAME: "mail.example.com",
  ACCESS_TEAM_DOMAIN: "your-team.cloudflareaccess.com",
  ACCESS_AUD: AUD,
  CLOUDFLARE_ACCOUNT_ID: ACCOUNT,
  CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV: "false",
};
const envText = (env) => Object.entries(env).map(([k, v]) => `${k}=${v}`).join("\n") + "\n";
const template = () => parseJsonc(readFileSync(join(repo, "wrangler.jsonc"), "utf8"));

describe("parseDotEnv", () => {
  test("reads comments, export, quotes and inline comments", () => {
    const env = parseDotEnv(`# comment\nA=1\nexport B = two \nC="x # y"\nD='q'\nE=v # note\n\nnot a line\n`);
    assert.deepEqual(env, { A: "1", B: "two", C: "x # y", D: "q", E: "v" });
  });
});

describe("validateEnv", () => {
  test("accepts a complete .env and fills the defaults", () => {
    const { values, errors, warnings } = validateEnv(VALID);
    assert.deepEqual(errors, []);
    assert.deepEqual(warnings, []);
    assert.equal(values.KITE_WORKER_NAME, "kite");
    assert.equal(values.KITE_D1_DATABASE, "kite");
    assert.equal(values.KITE_R2_BUCKET, "kite-mail");
    assert.equal(values.KITE_EVENTS_QUEUE, "kite-email-events");
  });

  test("names each missing required key", () => {
    const { errors } = validateEnv({});
    for (const key of ["KITE_HOSTNAME", "ACCESS_TEAM_DOMAIN", "ACCESS_AUD", "CLOUDFLARE_ACCOUNT_ID"]) {
      assert.ok(errors.some((e) => e.startsWith(key)), key);
    }
  });

  test("an empty value counts as missing and an empty optional as default", () => {
    const { values, errors } = validateEnv({ ...VALID, ACCESS_AUD: "", KITE_WORKER_NAME: "" });
    assert.ok(errors.some((e) => e.startsWith("ACCESS_AUD is missing")));
    assert.equal(values.KITE_WORKER_NAME, "kite");
  });

  const bad = {
    KITE_HOSTNAME: ["https://mail.example.com", "mail.example.com/panel", "mail.example.com:8443", "*.example.com", "Mail.Example.com", "localhost", "kite.workers.dev", "-a.example.com"],
    ACCESS_TEAM_DOMAIN: ["https://your-team.cloudflareaccess.com", "your-team", "your-team.example.com"],
    ACCESS_AUD: ["abc", "A".repeat(64), "g".repeat(64), "a".repeat(63)],
    CLOUDFLARE_ACCOUNT_ID: ["123", "0123456789ABCDEF0123456789ABCDEF", "z".repeat(32)],
    KITE_WORKER_NAME: ["Kite", "kite_mail", "-kite", "k"],
    KITE_R2_BUCKET: ["Kite.Mail", "a".repeat(64)],
  };
  for (const [key, list] of Object.entries(bad)) {
    for (const value of list) {
      test(`rejects ${key}=${value.length > 40 ? value.slice(0, 12) + "…" : value}`, () => {
        const { errors } = validateEnv({ ...VALID, [key]: value });
        assert.ok(errors.some((e) => e.startsWith(key)), `no error for ${key}: ${errors.join(" | ")}`);
      });
    }
  }

  test("accepts deeper hosts and custom names", () => {
    const { errors } = validateEnv({ ...VALID, KITE_HOSTNAME: "kite.mail.example.co.uk", KITE_WORKER_NAME: "kite-prod", KITE_R2_BUCKET: "my-mail-2" });
    assert.deepEqual(errors, []);
  });

  test("warns about a setup token in .env without echoing it", () => {
    const secret = "super-secret-value";
    const { warnings, errors } = validateEnv({ ...VALID, KITE_SETUP_API_TOKEN: secret });
    assert.deepEqual(errors, []);
    assert.equal(warnings.length, 1);
    assert.ok(!warnings[0].includes(secret));
  });

  test("refuses a .env without the switch that keeps wrangler dev from loading it", () => {
    const { CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV: _, ...rest } = VALID;
    for (const env of [rest, { ...VALID, CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV: "true" }]) {
      const { errors } = validateEnv(env);
      assert.ok(errors.some((e) => e.startsWith("CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV")));
    }
  });
});

describe("buildLocalConfig", () => {
  const values = validateEnv(VALID).values;

  test("sets name, Custom Domain, URLs off, vars and resource names", () => {
    const config = buildLocalConfig(template(), values);
    assert.equal(config.name, "kite");
    assert.equal(config.account_id, ACCOUNT);
    assert.deepEqual(config.routes, [{ pattern: "mail.example.com", custom_domain: true }]);
    assert.equal(config.workers_dev, false);
    assert.equal(config.preview_urls, false);
    assert.deepEqual(config.vars, {
      ACCESS_TEAM_DOMAIN: "your-team.cloudflareaccess.com",
      ACCESS_AUD: AUD,
      CLOUDFLARE_ACCOUNT_ID: ACCOUNT,
      KITE_WORKER_NAME: "kite",
      KITE_EVENTS_QUEUE: "kite-email-events",
      // Not in .env: defaults to the panel's own URL.
      VAPID_SUBJECT: "https://mail.example.com",
    });
    assert.equal(config.d1_databases[0].database_name, "kite");
    assert.equal(config.d1_databases[0].migrations_dir, "migrations");
    assert.equal(config.r2_buckets[0].bucket_name, "kite-mail");
    assert.equal(config.queues.consumers[0].queue, "kite-email-events");
    // Kept from the template as they are.
    assert.equal(config.main, "src/index.ts");
    assert.equal(config.assets.directory, "./ui/dist");
    assert.deepEqual(config.send_email, [{ name: "EMAIL" }]);
  });

  test("keeps the OAuth KV binding without an id, and the compatibility flag CIMD needs", () => {
    const config = buildLocalConfig(template(), values);
    assert.deepEqual(config.kv_namespaces, [{ binding: "OAUTH_KV" }]);
    assert.deepEqual(config.compatibility_flags, ["global_fetch_strictly_public"]);
  });

  test("keeps a KV id wrangler wrote back, and drops anything that is not one", () => {
    const previous = buildLocalConfig(template(), values);
    previous.kv_namespaces[0].id = KV_ID;
    assert.equal(buildLocalConfig(template(), values, previous).kv_namespaces[0].id, KV_ID);
    previous.kv_namespaces[0].id = "not-an-id";
    assert.equal("id" in buildLocalConfig(template(), values, previous).kv_namespaces[0], false);
    const withId = template();
    withId.kv_namespaces[0].id = KV_ID;
    assert.equal("id" in buildLocalConfig(withId, values).kv_namespaces[0], false);
  });

  test("refuses a template without the OAuth KV binding", () => {
    const t = template();
    delete t.kv_namespaces;
    assert.throws(() => buildLocalConfig(t, values), /no KV binding named OAUTH_KV/);
  });

  test("lists exactly the Access public paths that test/oauth.test.ts pins, plus /mcp", () => {
    assert.deepEqual([...ACCESS_PUBLIC_PATHS].sort(), [
      "/.well-known/oauth-authorization-server",
      "/.well-known/oauth-protected-resource",
      "/.well-known/oauth-protected-resource/mcp",
      "/mcp",
      "/oauth/register",
      "/oauth/token",
    ]);
  });

  test("drops the template's placeholder database id", () => {
    const config = buildLocalConfig(template(), values);
    assert.equal("database_id" in config.d1_databases[0], false);
  });

  test("keeps a real database id from the previous local config", () => {
    const previous = buildLocalConfig(template(), values);
    previous.d1_databases[0].database_id = DB_ID;
    const config = buildLocalConfig(template(), values, previous);
    assert.equal(config.d1_databases[0].database_id, DB_ID);
  });

  test("does not keep the id when the database name changed, or when it is the placeholder", () => {
    const previous = buildLocalConfig(template(), values);
    previous.d1_databases[0].database_id = DB_ID;
    const renamed = buildLocalConfig(template(), { ...values, KITE_D1_DATABASE: "kite-two" }, previous);
    assert.equal("database_id" in renamed.d1_databases[0], false);
    previous.d1_databases[0].database_id = "00000000-0000-0000-0000-000000000000";
    assert.equal("database_id" in buildLocalConfig(template(), values, previous).d1_databases[0], false);
  });

  test("never writes a secret or the localhost owner into the config", () => {
    const secretish = { ...VALID, CLOUDFLARE_API_TOKEN: "deploy-token-value", KITE_SETUP_API_TOKEN: "setup-token-value" };
    const t = template();
    t.vars = { DEV_OWNER_EMAIL: "owner@kite.example" };
    const config = buildLocalConfig(t, validateEnv(secretish).values);
    // A var named like a secret would replace and delete that secret on deploy.
    assert.equal("CLOUDFLARE_API_TOKEN" in config.vars, false);
    const text = JSON.stringify(config);
    assert.ok(!text.includes("token-value"));
    assert.ok(!/TOKEN|DEV_OWNER_EMAIL/.test(text));
  });

  test("writes VAPID_SUBJECT as a var, but never the push private key", () => {
    const withKey = { ...VALID, VAPID_SUBJECT: "mailto:owner@example.com", VAPID_PRIVATE_KEY: '{"kty":"EC","d":"private-key-value"}' };
    const { values: v, warnings } = validateEnv(withKey);
    assert.ok(warnings.some((w) => w.startsWith("VAPID_PRIVATE_KEY in .env is not used")));
    assert.ok(!warnings.join(" ").includes("private-key-value"));
    const config = buildLocalConfig(template(), v);
    assert.equal(config.vars.VAPID_SUBJECT, "mailto:owner@example.com");
    assert.ok(!JSON.stringify(config).includes("private-key-value"));
    assert.equal("VAPID_PRIVATE_KEY" in config.vars, false);
    // The guard still refuses it if it ever reached the vars.
    const t = template();
    t.vars = { VAPID_PRIVATE_KEY: "x" };
    assert.throws(() => buildLocalConfig(t, values), /Refusing to write VAPID_PRIVATE_KEY/);
  });

  test("refuses a VAPID_SUBJECT that is not mailto: or https:", () => {
    for (const bad of ["owner@example.com", "http://mail.example.com", "mailto:", "https://bad host"]) {
      const { errors } = validateEnv({ ...VALID, VAPID_SUBJECT: bad });
      assert.ok(errors.some((e) => e.startsWith("VAPID_SUBJECT")), bad);
    }
  });

  test("refuses a template var that looks like a secret", () => {
    const t = template();
    t.vars = { SOME_API_TOKEN: "x" };
    assert.throws(() => buildLocalConfig(t, values), /Refusing to write SOME_API_TOKEN/);
  });
});

describe("parseJsonc", () => {
  test("strips comments outside strings and trailing commas", () => {
    const value = parseJsonc(`{ // c\n "a": "http://x/*y*/", /* b */ "c": [1, 2,], }`);
    assert.deepEqual(value, { a: "http://x/*y*/", c: [1, 2] });
  });
});

// ---------------------------------------------------------------------------------------------

function fakeRunner(script = {}) {
  const calls = [];
  const run = async (tool, args, opts = {}) => {
    calls.push({ tool, args, capture: !!opts.capture, env: opts.env, input: opts.input });
    const key = `${tool} ${args.join(" ")}`;
    for (const [prefix, result] of Object.entries(script)) if (key.startsWith(prefix)) return { stdout: "", stderr: "", ...result };
    return { code: 0, stdout: "", stderr: "" };
  };
  return { run, calls };
}

const LOGGED_IN = { code: 0, stdout: JSON.stringify({ loggedIn: true, accounts: [{ id: ACCOUNT, name: "Example" }] }) };

describe("check, config and deploy", () => {
  let root;
  let out;
  const log = (line) => out.push(line);

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "kite-deploy-test-"));
    cpSync(join(repo, "wrangler.jsonc"), join(root, "wrangler.jsonc"));
    mkdirSync(join(root, "node_modules/wrangler"), { recursive: true });
    writeFileSync(join(root, "node_modules/wrangler/package.json"), JSON.stringify({ version: CHECKED_WRANGLER }));
    mkdirSync(join(root, "ui/node_modules"), { recursive: true });
    writeFileSync(join(root, ".env"), envText({ ...VALID, CLOUDFLARE_API_TOKEN: "deploy-token-value" }));
    out = [];
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  test("config writes the local config, is idempotent and keeps a written-back id", async () => {
    assert.equal(await main(["config"], { root, run: fakeRunner().run, log }), 0);
    const first = readFileSync(join(root, LOCAL_FILE), "utf8");
    assert.ok(!first.includes("deploy-token-value"));
    assert.equal(parseJsonc(first).routes[0].pattern, "mail.example.com");

    assert.equal(await main(["config"], { root, run: fakeRunner().run, log }), 0);
    assert.equal(readFileSync(join(root, LOCAL_FILE), "utf8"), first);
    assert.match(out.at(-1), /up to date/);

    // What wrangler does after provisioning: write the id into the file.
    const patched = parseJsonc(first);
    patched.d1_databases[0].database_id = DB_ID;
    writeFileSync(join(root, LOCAL_FILE), JSON.stringify(patched, null, 2));
    assert.equal(await main(["config"], { root, run: fakeRunner().run, log }), 0);
    assert.equal(parseJsonc(readFileSync(join(root, LOCAL_FILE), "utf8")).d1_databases[0].database_id, DB_ID);

    // The KV namespace id, written back on the deploy that created it, survives a re-run as well.
    const again = parseJsonc(readFileSync(join(root, LOCAL_FILE), "utf8"));
    again.kv_namespaces[0].id = KV_ID;
    writeFileSync(join(root, LOCAL_FILE), JSON.stringify(again, null, 2));
    assert.equal(await main(["config"], { root, run: fakeRunner().run, log }), 0);
    const kept = parseJsonc(readFileSync(join(root, LOCAL_FILE), "utf8"));
    assert.equal(kept.kv_namespaces[0].id, KV_ID);
    assert.equal(kept.d1_databases[0].database_id, DB_ID);
  });

  test("config refuses an invalid .env and writes nothing", async () => {
    writeFileSync(join(root, ".env"), envText({ ...VALID, ACCESS_AUD: "nope" }));
    assert.equal(await main(["config"], { root, run: fakeRunner().run, log }), 1);
    assert.equal(existsSync(join(root, LOCAL_FILE)), false);
  });

  test("check without .env says how to make one", async () => {
    rmSync(join(root, ".env"));
    assert.equal(await main(["check"], { root, run: fakeRunner().run, log }), 1);
    assert.match(out.join("\n"), /Copy \.env\.example to \.env/);
  });

  test("check reports a wrangler that is not logged in, and masks secrets", async () => {
    const { run, calls } = fakeRunner({ "wrangler whoami": { code: 1, stdout: JSON.stringify({ loggedIn: false }) } });
    assert.equal(await main(["check"], { root, run, log }), 1);
    assert.deepEqual(calls.map((c) => c.args.join(" ")), ["whoami --json"]);
    const text = out.join("\n");
    assert.match(text, /not logged in/);
    assert.match(text, /CLOUDFLARE_API_TOKEN\s+set \(hidden\)/);
    assert.ok(!text.includes("deploy-token-value"));
    assert.equal(existsSync(join(root, LOCAL_FILE)), false, "check changes nothing");
  });

  test("check reads whoami JSON with stray output around it", async () => {
    const noisy = { code: 0, stdout: `▲ [WARNING] something\n${LOGGED_IN.stdout}\n` };
    assert.equal(await main(["check"], { root, run: fakeRunner({ "wrangler whoami": noisy }).run, log }), 0);
  });

  test("check shows wrangler's own output when whoami fails without JSON", async () => {
    const broken = { code: 1, stdout: "", stderr: "✘ [ERROR] A request to the Cloudflare API failed." };
    assert.equal(await main(["check"], { root, run: fakeRunner({ "wrangler whoami": broken }).run, log }), 1);
    const text = out.join("\n");
    assert.match(text, /A request to the Cloudflare API failed/);
    assert.ok(!/not logged in/.test(text));
  });

  test("check refuses a login that cannot see the account", async () => {
    const other = { code: 0, stdout: JSON.stringify({ loggedIn: true, accounts: [{ id: "f".repeat(32) }] }) };
    assert.equal(await main(["check"], { root, run: fakeRunner({ "wrangler whoami": other }).run, log }), 1);
    assert.match(out.join("\n"), /not to the account/);
  });

  test("check passes and prints the plan", async () => {
    assert.equal(await main(["check"], { root, run: fakeRunner({ "wrangler whoami": LOGGED_IN }).run, log }), 0);
    const text = out.join("\n");
    assert.match(text, /npm run deploy` will/);
    assert.match(text, /npx wrangler deploy --config wrangler\.local\.jsonc/);
    assert.match(text, /must not have a CNAME record/);
    assert.match(text, /KV "kite-oauth-kv"/);
  });

  test("after a deploy, names every public path override connecting Claude apps needs", async () => {
    assert.equal(await deploy({ root, run: fakeRunner({ "wrangler whoami": LOGGED_IN }).run, log }), 0);
    const text = out.join("\n");
    for (const path of ACCESS_PUBLIC_PATHS) assert.ok(text.includes(path), path);
    assert.match(text, /\/oauth\/authorize stays behind Access/);
  });

  test("check refuses an old Node", async () => {
    const code = await deploy({ root, run: fakeRunner({ "wrangler whoami": LOGGED_IN }).run, log, nodeVersion: "20.11.0" });
    assert.equal(code, 1);
    assert.match(out.join("\n"), /Node 20\.11\.0 is too old/);
  });

  test("check only warns about a non-LTS Node", async () => {
    const code = await deploy({ root, run: fakeRunner({ "wrangler whoami": LOGGED_IN }).run, log, nodeVersion: "23.10.0", dryRun: true });
    assert.equal(code, 0);
    assert.match(out.join("\n"), /! Node 23\.10\.0 is not an LTS release/);
  });

  test("deploy runs the steps in order, with the terminal attached", async () => {
    const { run, calls } = fakeRunner({ "wrangler whoami": LOGGED_IN });
    assert.equal(await deploy({ root, run, log }), 0);
    assert.deepEqual(
      calls.map((c) => `${c.tool} ${c.args.join(" ")}`),
      [
        "wrangler whoami --json",
        "npm run build",
        "wrangler queues info kite-email-events --config wrangler.local.jsonc",
        "wrangler deploy --config wrangler.local.jsonc",
        "wrangler d1 migrations apply DB --remote --config wrangler.local.jsonc",
        // The fake answers with empty output, which is not a secret list: nothing is written.
        "wrangler secret list --config wrangler.local.jsonc",
      ],
    );
    const deployCall = calls.find((c) => c.args[0] === "deploy");
    assert.equal(deployCall.capture, false, "wrangler deploy must keep its prompts");
    assert.equal(deployCall.env.CLOUDFLARE_ACCOUNT_ID, ACCOUNT);
    assert.ok(existsSync(join(root, LOCAL_FILE)));
    const text = out.join("\n");
    assert.match(text, /curl -sI https:\/\/mail\.example\.com\//);
    assert.match(text, /curl -s -X POST https:\/\/mail\.example\.com\/mcp/);
    assert.match(text, /wrangler secret put CLOUDFLARE_API_TOKEN --config wrangler\.local\.jsonc/);
    assert.match(text, /workers\.dev and Preview URLs off/);
  });

  test("deploy creates the queue when it does not exist", async () => {
    const { run, calls } = fakeRunner({
      "wrangler whoami": LOGGED_IN,
      "wrangler queues info": { code: 1, stderr: '✘ [ERROR] Queue "kite-email-events" does not exist. To create it, run: ...' },
    });
    assert.equal(await deploy({ root, run, log }), 0);
    const names = calls.map((c) => c.args.slice(0, 2).join(" "));
    assert.deepEqual(names.slice(2, 5), ["queues info", "queues create", "deploy --config"]);
  });

  test("a queue lookup that fails for another reason stops the chain", async () => {
    const { run, calls } = fakeRunner({ "wrangler whoami": LOGGED_IN, "wrangler queues info": { code: 1, stderr: "Authentication error [code: 10000]" } });
    assert.equal(await deploy({ root, run, log }), 1);
    assert.ok(!calls.some((c) => c.args[0] === "deploy" || c.args.includes("create")));
    assert.match(out.join("\n"), /Authentication error/);
  });

  test("a failing deploy stops before migrations and prints the retry command", async () => {
    const { run, calls } = fakeRunner({ "wrangler whoami": LOGGED_IN, "wrangler deploy": { code: 1 } });
    assert.equal(await deploy({ root, run, log }), 1);
    assert.ok(!calls.some((c) => c.args[0] === "d1"));
    assert.match(out.at(-1), /Stopped at: Deploy the Worker.*npx wrangler deploy --config wrangler\.local\.jsonc/);
    assert.ok(!out.join("\n").includes("Deployed."));
  });

  test("a failing build stops before anything reaches Cloudflare", async () => {
    const { run, calls } = fakeRunner({ "wrangler whoami": LOGGED_IN, "npm run build": { code: 2 } });
    assert.equal(await deploy({ root, run, log }), 1);
    assert.deepEqual(calls.map((c) => c.args[0]), ["whoami", "run"]);
    assert.match(out.at(-1), /npm run build/);
  });

  test("a failed check stops everything", async () => {
    writeFileSync(join(root, ".env"), envText({ ...VALID, KITE_HOSTNAME: "https://mail.example.com" }));
    const { run, calls } = fakeRunner({ "wrangler whoami": LOGGED_IN });
    assert.equal(await deploy({ root, run, log }), 1);
    assert.deepEqual(calls, []);
    assert.equal(existsSync(join(root, LOCAL_FILE)), false);
  });

  test("--dry-run skips login and account steps and runs wrangler's own dry run", async () => {
    const { run, calls } = fakeRunner();
    assert.equal(await main(["deploy", "--dry-run"], { root, run, log }), 0);
    const ran = calls.map((c) => `${c.tool} ${c.args[0]} ${c.args[1] ?? ""}`.trim());
    assert.deepEqual(ran, ["npm run build", "wrangler deploy --dry-run"]);
    assert.ok(calls[1].args.includes("--outdir"));
    const text = out.join("\n");
    for (const step of deploySteps(validateEnv(VALID).values).filter((s) => s.account)) {
      assert.ok(text.includes(`would run: npx wrangler ${step.args.join(" ")}`), step.title);
    }
    assert.match(text, /nothing was sent to Cloudflare/);
  });
});

describe("push notification key", () => {
  const SECRETS = (...names) => ({ code: 0, stdout: JSON.stringify(names.map((name) => ({ name, type: "secret_text" })), null, "  ") });
  const FAKE_KEY = '{"kty":"EC","crv":"P-256","x":"x","y":"y","d":"fake-private-scalar"}';
  let root;
  let out;
  const log = (line) => out.push(line);

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "kite-deploy-test-"));
    cpSync(join(repo, "wrangler.jsonc"), join(root, "wrangler.jsonc"));
    mkdirSync(join(root, "node_modules/wrangler"), { recursive: true });
    writeFileSync(join(root, "node_modules/wrangler/package.json"), JSON.stringify({ version: CHECKED_WRANGLER }));
    mkdirSync(join(root, "ui/node_modules"), { recursive: true });
    writeFileSync(join(root, ".env"), envText(VALID));
    out = [];
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  test("reads wrangler's secret list, with stray output around it", () => {
    assert.deepEqual(parseSecretList(SECRETS("A", "VAPID_PRIVATE_KEY").stdout), ["A", "VAPID_PRIVATE_KEY"]);
    assert.deepEqual(parseSecretList(`▲ [WARNING] x\n[]\n`), []);
    assert.equal(parseSecretList(""), null);
    assert.equal(parseSecretList("{}"), null);
    assert.equal(parseSecretList("[not json"), null);
  });

  test("an existing key is left alone: no write", async () => {
    const { run, calls } = fakeRunner({ "wrangler secret list": SECRETS("CLOUDFLARE_API_TOKEN", VAPID_SECRET) });
    assert.equal(await ensureVapidKey({ run, log, generate: async () => FAKE_KEY }), true);
    assert.deepEqual(calls.map((c) => c.args.slice(0, 2).join(" ")), ["secret list"]);
    assert.match(out.join("\n"), /set; left unchanged/);
  });

  test("a missing key is generated, piped to secret put on stdin, and never printed", async () => {
    const { run, calls } = fakeRunner({ "wrangler secret list": SECRETS("CLOUDFLARE_API_TOKEN") });
    assert.equal(await ensureVapidKey({ run, log, env: { CLOUDFLARE_ACCOUNT_ID: ACCOUNT }, generate: async () => FAKE_KEY }), true);
    assert.deepEqual(calls.map((c) => c.args.join(" ")), [
      "secret list --config wrangler.local.jsonc",
      "secret put VAPID_PRIVATE_KEY --config wrangler.local.jsonc",
    ]);
    assert.equal(calls[1].input, FAKE_KEY);
    assert.ok(!calls[1].args.join(" ").includes("fake-private-scalar"), "not on the command line");
    assert.equal(calls[1].env.CLOUDFLARE_ACCOUNT_ID, ACCOUNT);
    assert.ok(!out.join("\n").includes("fake-private-scalar"), "not in the output");
  });

  test("the generated key is a P-256 private JWK", async () => {
    const { generateVapidKey } = await import("./deploy.mjs");
    const jwk = JSON.parse(await generateVapidKey());
    assert.deepEqual(Object.keys(jwk).sort(), ["crv", "d", "kty", "x", "y"]);
    assert.equal(jwk.kty, "EC");
    assert.equal(jwk.crv, "P-256");
    for (const part of ["x", "y", "d"]) assert.equal(Buffer.from(jwk[part], "base64url").length, 32);
  });

  test("an unreadable secret list writes nothing and prints the manual command", async () => {
    for (const answer of [{ code: 1, stderr: "Authentication error [code: 10000]" }, { code: 0, stdout: "" }, { code: 0, stdout: "something else" }]) {
      out = [];
      const { run, calls } = fakeRunner({ "wrangler secret list": answer });
      assert.equal(await ensureVapidKey({ run, log, generate: async () => FAKE_KEY }), false);
      assert.equal(calls.length, 1, "no secret put");
      assert.match(out.join("\n"), /npm run deploy:vapid/);
    }
  });

  test("a failing secret put does not stop the deploy, prints the manual command, and hides the key", async () => {
    const { run, calls } = fakeRunner({
      "wrangler whoami": LOGGED_IN,
      "wrangler secret list": SECRETS(),
      "wrangler secret put": { code: 1, stderr: "✘ [ERROR] failed for fake-private-scalar" },
    });
    // The real generator here: the test checks only that its value never shows up.
    assert.equal(await deploy({ root, run, log }), 0);
    const put = calls.find((c) => c.args[1] === "put");
    assert.ok(put.input && put.input.includes('"kty":"EC"'));
    const text = out.join("\n");
    assert.ok(!text.includes(JSON.parse(put.input).d), "the generated key is never printed");
    assert.match(text, /Setting VAPID_PRIVATE_KEY failed/);
    assert.match(text, /npm run deploy:vapid/);
    assert.match(text, /Deployed\./);
  });

  test("deploy runs the key step after the migrations, and a failing migration skips it", async () => {
    const ok = fakeRunner({ "wrangler whoami": LOGGED_IN, "wrangler secret list": SECRETS(VAPID_SECRET) });
    assert.equal(await deploy({ root, run: ok.run, log }), 0);
    const order = ok.calls.map((c) => c.args.slice(0, 2).join(" "));
    assert.ok(order.indexOf("secret list") > order.indexOf("d1 migrations"));

    const failing = fakeRunner({ "wrangler whoami": LOGGED_IN, "wrangler d1": { code: 1 } });
    assert.equal(await deploy({ root, run: failing.run, log }), 1);
    assert.ok(!failing.calls.some((c) => c.args[0] === "secret"));
  });

  test("--dry-run only prints the key step", async () => {
    const { run, calls } = fakeRunner();
    assert.equal(await main(["deploy", "--dry-run"], { root, run, log }), 0);
    assert.ok(!calls.some((c) => c.args[0] === "secret"));
    assert.match(out.join("\n"), /would run: npx wrangler secret list --config wrangler\.local\.jsonc, then npx wrangler secret put VAPID_PRIVATE_KEY/);
  });

  test("npm run deploy:vapid writes the config, then sets a missing key; exit 1 when it cannot", async () => {
    const missing = fakeRunner({ "wrangler secret list": SECRETS() });
    assert.equal(await main(["vapid"], { root, run: missing.run, log }), 0);
    assert.ok(existsSync(join(root, LOCAL_FILE)));
    assert.deepEqual(missing.calls.map((c) => c.args.slice(0, 2).join(" ")), ["secret list", "secret put"]);

    const broken = fakeRunner({ "wrangler secret list": { code: 1, stderr: "not logged in" } });
    assert.equal(await main(["vapid"], { root, run: broken.run, log }), 1);
  });
});
