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
  CHECKED_WRANGLER,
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
    calls.push({ tool, args, capture: !!opts.capture, env: opts.env });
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
