#!/usr/bin/env node
// Deploy Kite to your own Cloudflare account. Plain Node, no dependencies.
//
//   node scripts/deploy.mjs check              validate .env and tools; change nothing
//   node scripts/deploy.mjs config             write wrangler.local.jsonc from wrangler.jsonc + .env
//   node scripts/deploy.mjs deploy [--dry-run] check, config, build, queue, deploy, migrations
//
// Every function takes its file system root and command runner as arguments, so the tests in
// scripts/deploy.test.mjs run it against a temp folder and a fake runner. Wrangler behaviour this
// relies on is recorded in docs/cloudflare-notes.md ("Deploying").

import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const TEMPLATE_FILE = "wrangler.jsonc";
export const LOCAL_FILE = "wrangler.local.jsonc";
export const ENV_FILE = ".env";
export const MIN_NODE = "22.19.0"; // wrangler 4's own engines field
export const MIN_WRANGLER = "4.124.0";
export const CHECKED_WRANGLER = "4.176.0"; // the version whose behaviour docs/cloudflare-notes.md records

export const DEFAULTS = {
  KITE_WORKER_NAME: "kite",
  KITE_D1_DATABASE: "kite",
  KITE_R2_BUCKET: "kite-mail",
  KITE_EVENTS_QUEUE: "kite-email-events",
};

const REQUIRED = ["KITE_HOSTNAME", "ACCESS_TEAM_DOMAIN", "ACCESS_AUD", "CLOUDFLARE_ACCOUNT_ID"];
const PLACEHOLDER_ID = "00000000-0000-0000-0000-000000000000";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const NAME = /^[a-z0-9](?:[a-z0-9-]{1,61}[a-z0-9])$/; // workers, D1, R2 and queue names Kite accepts
const LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
// Keys that must never reach the generated config: it is a plain file, and vars are not secret.
const SECRET_KEY = /TOKEN|SECRET|PASSWORD|API_KEY|PRIVATE/i;

// ---------------------------------------------------------------------------------------------
// .env

/** Parses KEY=VALUE lines: `#` comments, optional `export`, optional single or double quotes. */
export function parseDotEnv(text) {
  const out = {};
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const m = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (!m) continue;
    let value = m[2];
    const quoted = /^(["'])(.*)\1$/.exec(value);
    if (quoted) value = quoted[2];
    else value = value.replace(/\s+#.*$/, "").trim();
    out[m[1]] = value;
  }
  return out;
}

function isHostname(value) {
  const labels = value.split(".");
  return labels.length >= 2 && labels.every((l) => LABEL.test(l)) && /^[a-z]{2,63}$/.test(labels.at(-1));
}

/**
 * Checks the deploy settings. Returns `{ values, errors, warnings }`: `values` has the defaults
 * filled in; `errors` stop a deploy. Messages name keys, never secret values.
 */
export function validateEnv(env) {
  const errors = [];
  const warnings = [];
  const values = { ...DEFAULTS };
  for (const [key, value] of Object.entries(env)) if (value !== "") values[key] = value;

  for (const key of REQUIRED) if (!values[key]) errors.push(`${key} is missing. See .env.example.`);

  const host = values.KITE_HOSTNAME;
  if (host) {
    if (/^[a-z]+:\/\//i.test(host)) errors.push("KITE_HOSTNAME: write the host name only, without https://.");
    else if (/[/:?#]/.test(host)) errors.push("KITE_HOSTNAME: no path, port or query; just the host name, e.g. mail.example.com.");
    else if (host.includes("*")) errors.push("KITE_HOSTNAME: a Custom Domain cannot be a wildcard.");
    else if (host !== host.toLowerCase()) errors.push("KITE_HOSTNAME: use lower case.");
    else if (!isHostname(host)) errors.push(`KITE_HOSTNAME: "${host}" is not a host name like mail.example.com.`);
    else if (/\.(workers\.dev|cloudflareaccess\.com)$/.test(host)) errors.push("KITE_HOSTNAME must be a host on your own zone, not workers.dev or cloudflareaccess.com.");
  }

  const team = values.ACCESS_TEAM_DOMAIN;
  if (team) {
    if (/^[a-z]+:\/\//i.test(team)) errors.push("ACCESS_TEAM_DOMAIN: write it without https://, e.g. your-team.cloudflareaccess.com.");
    else if (!/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.cloudflareaccess\.com$/.test(team)) {
      errors.push("ACCESS_TEAM_DOMAIN should look like your-team.cloudflareaccess.com (shown in Zero Trust settings).");
    }
  }

  if (values.ACCESS_AUD && !/^[0-9a-f]{64}$/.test(values.ACCESS_AUD)) {
    errors.push("ACCESS_AUD should be the application's AUD tag: 64 lower-case hex characters (Access application › Additional settings).");
  }
  if (values.CLOUDFLARE_ACCOUNT_ID && !/^[0-9a-f]{32}$/.test(values.CLOUDFLARE_ACCOUNT_ID)) {
    errors.push("CLOUDFLARE_ACCOUNT_ID should be 32 lower-case hex characters (dashboard › Account home › Account ID).");
  }

  for (const key of Object.keys(DEFAULTS)) {
    if (!NAME.test(values[key])) errors.push(`${key}: "${values[key]}" must be 3-63 lower-case letters, digits and dashes, not starting or ending with a dash.`);
  }

  if (env.KITE_SETUP_API_TOKEN !== undefined) {
    warnings.push("KITE_SETUP_API_TOKEN in .env is not used. Set Kite's setup token with `npx wrangler secret put CLOUDFLARE_API_TOKEN --config wrangler.local.jsonc` and remove it from .env.");
  }
  // An error, not a warning: without it `wrangler dev` (when there is no .dev.vars) loads .env
  // into the local Worker, where a deploy token would act as Kite's setup token.
  if (env.CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV !== "false") {
    errors.push("CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV=false is missing from .env (see .env.example). Without it `wrangler dev` loads .env into the local Worker, deploy token included.");
  }
  return { values, errors, warnings };
}

/** One line per setting for the check output. Anything that looks like a secret is masked. */
export function describeSettings(values, env) {
  const keys = [...REQUIRED, ...Object.keys(DEFAULTS)];
  const lines = keys.map((k) => `  ${k.padEnd(22)} ${values[k] ?? "(missing)"}${env[k] ? "" : DEFAULTS[k] ? "  (default)" : ""}`);
  for (const k of Object.keys(env).filter((k) => SECRET_KEY.test(k))) lines.push(`  ${k.padEnd(22)} set (hidden)`);
  return lines;
}

// ---------------------------------------------------------------------------------------------
// Config

/** JSON with comments and trailing commas, as wrangler.jsonc allows. Strings are left alone. */
export function parseJsonc(text) {
  let out = "";
  let i = 0;
  while (i < text.length) {
    const c = text[i];
    if (c === '"') {
      let j = i + 1;
      while (j < text.length && text[j] !== '"') j += text[j] === "\\" ? 2 : 1;
      out += text.slice(i, j + 1);
      i = j + 1;
    } else if (c === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") i++;
    } else if (c === "/" && text[i + 1] === "*") {
      i = text.indexOf("*/", i + 2);
      if (i === -1) throw new Error("Unterminated /* comment");
      i += 2;
    } else {
      out += c;
      i++;
    }
  }
  return JSON.parse(out.replace(/,(\s*[}\]])/g, "$1"));
}

function realId(id) {
  return typeof id === "string" && UUID.test(id) && id !== PLACEHOLDER_ID;
}

/**
 * The deploy config: the template with this deployer's name, Custom Domain, vars and resource
 * names. A D1 id already in the previous local config is kept when the database name is the same,
 * so re-running never loses the id wrangler wrote back after provisioning. The template's
 * placeholder id is dropped: with no id, wrangler finds the database by name or creates it.
 */
export function buildLocalConfig(template, values, previous = null) {
  const config = structuredClone(template);
  config.name = values.KITE_WORKER_NAME;
  config.account_id = values.CLOUDFLARE_ACCOUNT_ID;
  config.workers_dev = false;
  config.preview_urls = false;
  config.routes = [{ pattern: values.KITE_HOSTNAME, custom_domain: true }];

  config.vars = {
    ...(template.vars ?? {}),
    ACCESS_TEAM_DOMAIN: values.ACCESS_TEAM_DOMAIN,
    ACCESS_AUD: values.ACCESS_AUD,
    CLOUDFLARE_ACCOUNT_ID: values.CLOUDFLARE_ACCOUNT_ID,
    KITE_WORKER_NAME: values.KITE_WORKER_NAME,
    KITE_EVENTS_QUEUE: values.KITE_EVENTS_QUEUE,
  };
  delete config.vars.DEV_OWNER_EMAIL; // the localhost shortcut must never reach a deploy

  const db = config.d1_databases?.find((d) => d.binding === "DB");
  if (!db) throw new Error(`${TEMPLATE_FILE} has no D1 binding named DB`);
  db.database_name = values.KITE_D1_DATABASE;
  delete db.database_id;
  const prevDb = previous?.d1_databases?.find((d) => d.binding === "DB");
  if (prevDb && prevDb.database_name === db.database_name && realId(prevDb.database_id)) db.database_id = prevDb.database_id;

  const bucket = config.r2_buckets?.find((b) => b.binding === "MAIL");
  if (!bucket) throw new Error(`${TEMPLATE_FILE} has no R2 binding named MAIL`);
  bucket.bucket_name = values.KITE_R2_BUCKET;

  const consumers = config.queues?.consumers ?? [];
  if (consumers.length !== 1) throw new Error(`${TEMPLATE_FILE} should have exactly one queue consumer`);
  consumers[0].queue = values.KITE_EVENTS_QUEUE;

  for (const key of Object.keys(config.vars)) {
    if (SECRET_KEY.test(key)) throw new Error(`Refusing to write ${key} into ${LOCAL_FILE}: set secrets with wrangler secret put`);
  }
  return config;
}

export function renderLocalConfig(config) {
  return [
    `// Generated by \`npm run deploy:config\` from ${TEMPLATE_FILE} and .env. Do not commit (it is in .gitignore).`,
    "// Re-running overwrites it and keeps only the D1 database id. Change .env or the template instead.",
    JSON.stringify(config, null, 2),
    "",
  ].join("\n");
}

/** Writes wrangler.local.jsonc. Returns `{ config, changed }`; an unchanged file is not rewritten. */
export function writeLocalConfig(root, values) {
  const template = parseJsonc(readFileSync(join(root, TEMPLATE_FILE), "utf8"));
  const localPath = join(root, LOCAL_FILE);
  const before = existsSync(localPath) ? readFileSync(localPath, "utf8") : null;
  let previous = null;
  if (before !== null) {
    try {
      previous = parseJsonc(before);
    } catch {
      throw new Error(`${LOCAL_FILE} exists but cannot be read. Fix or delete it, then run again.`);
    }
  }
  const config = buildLocalConfig(template, values, previous);
  const text = renderLocalConfig(config);
  if (text !== before) writeFileSync(localPath, text);
  return { config, changed: text !== before };
}

// ---------------------------------------------------------------------------------------------
// Commands

const show = (args) => ["npx", "wrangler", ...args].join(" ");
const cfg = ["--config", LOCAL_FILE];

/**
 * What `deploy` does after the check and config steps, in order. `account: true` steps talk to
 * Cloudflare and are only printed by --dry-run.
 */
export function deploySteps(values) {
  const queue = values.KITE_EVENTS_QUEUE;
  return [
    { title: "Build the panel", tool: "npm", args: ["run", "build"], account: false },
    {
      title: `Make sure the queue "${queue}" exists`,
      kind: "ensure-queue",
      tool: "wrangler",
      args: ["queues", "info", queue, ...cfg],
      create: ["queues", "create", queue, ...cfg],
      account: true,
    },
    // Deploy first: on a first deploy wrangler creates the D1 database and R2 bucket here, so
    // there is no database to migrate before it (docs/cloudflare-notes.md, "Deploying").
    { title: "Deploy the Worker (creates the database and bucket on first deploy)", tool: "wrangler", args: ["deploy", ...cfg], account: true },
    { title: "Apply database migrations", tool: "wrangler", args: ["d1", "migrations", "apply", "DB", "--remote", ...cfg], account: true },
  ];
}

function display(step) {
  return step.tool === "npm" ? `npm ${step.args.join(" ")}` : show(step.args);
}

function compareVersions(a, b) {
  const pa = a.split(".").map(Number);
  const pb = b.split(".").map(Number);
  for (let i = 0; i < 3; i++) if ((pa[i] ?? 0) !== (pb[i] ?? 0)) return (pa[i] ?? 0) - (pb[i] ?? 0);
  return 0;
}

function installedWrangler(root) {
  try {
    return JSON.parse(readFileSync(join(root, "node_modules/wrangler/package.json"), "utf8")).version;
  } catch {
    return null;
  }
}

/**
 * Runs a command. `capture: true` collects output instead of showing it. Wrangler runs with the
 * terminal attached otherwise: it asks before taking over an existing DNS record for the Custom
 * Domain only when its output is a terminal, and overrides silently when it is not.
 */
export function defaultRunner(root) {
  return (tool, args, { capture = false, env } = {}) =>
    new Promise((done) => {
      const [cmd, cmdArgs] =
        tool === "wrangler" ? [process.execPath, [join(root, "node_modules/wrangler/bin/wrangler.js"), ...args]] : ["npm", args];
      const child = spawn(cmd, cmdArgs, {
        cwd: root,
        env: { ...process.env, ...env },
        stdio: capture ? ["ignore", "pipe", "pipe"] : "inherit",
        shell: tool === "npm" && process.platform === "win32",
      });
      let stdout = "";
      let stderr = "";
      child.stdout?.on("data", (d) => (stdout += d));
      child.stderr?.on("data", (d) => (stderr += d));
      child.on("error", (e) => done({ code: 127, stdout, stderr: String(e) }));
      child.on("close", (code) => done({ code: code ?? 1, stdout, stderr }));
    });
}

function loadEnv(root) {
  const path = join(root, ENV_FILE);
  if (!existsSync(path)) return null;
  return parseDotEnv(readFileSync(path, "utf8"));
}

/**
 * `check`: validates .env, Node, wrangler and wrangler's login. Changes nothing. With dryRun the
 * login check is skipped (it calls Cloudflare). Returns `{ ok, values }`.
 */
export async function check({ root, run, log, dryRun = false, nodeVersion = process.versions.node }) {
  const env = loadEnv(root);
  if (!env) {
    log(`✗ No ${ENV_FILE}. Copy .env.example to .env and fill it in.`);
    return { ok: false };
  }
  const { values, errors, warnings } = validateEnv(env);
  log("Settings from .env:");
  for (const line of describeSettings(values, env)) log(line);

  if (compareVersions(nodeVersion, MIN_NODE) < 0) errors.push(`Node ${nodeVersion} is too old; Kite needs Node ${MIN_NODE} or later.`);
  else if (Number(nodeVersion.split(".")[0]) % 2 === 1) warnings.push(`Node ${nodeVersion} is not an LTS release; some panel dependencies do not support it. Node 22 or 24 is safer.`);
  const wv = installedWrangler(root);
  if (!wv) errors.push("wrangler is not installed. Run `npm install` (add --legacy-peer-deps if npm reports a peer conflict).");
  else if (compareVersions(wv, MIN_WRANGLER) < 0) errors.push(`wrangler ${wv} is too old; run \`npm install\`.`);
  else if (wv !== CHECKED_WRANGLER) warnings.push(`wrangler ${wv}: the deploy notes were checked against ${CHECKED_WRANGLER}.`);
  if (!existsSync(join(root, "ui/node_modules"))) errors.push("The panel's dependencies are missing. Run `npm install` at the root (it installs ui/ too).");

  if (errors.length === 0) {
    if (dryRun) log("· Wrangler login: not checked (--dry-run does not contact Cloudflare).");
    else errors.push(...(await checkLogin(run, values)));
  }

  for (const w of warnings) log(`! ${w}`);
  for (const e of errors) log(`✗ ${e}`);
  if (errors.length) return { ok: false, values };
  log(`✓ Node ${nodeVersion}, wrangler ${wv}, .env valid.`);
  return { ok: true, values };
}

async function checkLogin(run, values) {
  const res = await run("wrangler", ["whoami", "--json"], { capture: true, env: { CLOUDFLARE_ACCOUNT_ID: values.CLOUDFLARE_ACCOUNT_ID } });
  // `--json` prints only the JSON (no banner, per wrangler's source), but take the outermost
  // braces in case a warning lands on stdout too.
  let info = null;
  const start = res.stdout.indexOf("{");
  const end = res.stdout.lastIndexOf("}");
  try {
    if (start !== -1 && end > start) info = JSON.parse(res.stdout.slice(start, end + 1));
  } catch {
    info = null;
  }
  if (info === null) {
    const output = (res.stderr || res.stdout).trim();
    return [`\`wrangler whoami --json\` failed (exit ${res.code}) without a readable answer${output ? `:\n${output}` : "."}`];
  }
  if (!info.loggedIn) {
    return ["Wrangler is not logged in. Run `npx wrangler login`, or set CLOUDFLARE_API_TOKEN (a deploy token, see README) in your shell or .env."];
  }
  const accounts = Array.isArray(info.accounts) ? info.accounts : [];
  if (accounts.length > 0 && !accounts.some((a) => a.id === values.CLOUDFLARE_ACCOUNT_ID)) {
    return ["Wrangler is logged in, but not to the account in CLOUDFLARE_ACCOUNT_ID. Log in to that account or fix the id."];
  }
  return [];
}

function printPlan(log, values) {
  log("");
  log("`npm run deploy` will:");
  log(`  1. write ${LOCAL_FILE} (Worker "${values.KITE_WORKER_NAME}" on https://${values.KITE_HOSTNAME}, workers.dev and preview URLs off)`);
  deploySteps(values).forEach((s, i) => log(`  ${i + 2}. ${s.title}: ${display(s)}${s.kind === "ensure-queue" ? `, then ${show(s.create)} if missing` : ""}`));
  log(`  Resources: D1 "${values.KITE_D1_DATABASE}", R2 "${values.KITE_R2_BUCKET}", queue "${values.KITE_EVENTS_QUEUE}" (created when missing, reused when present).`);
  log(`  Before deploying: ${values.KITE_HOSTNAME} must not have a CNAME record (a Custom Domain cannot be created on one),`);
  log("  and its zone must be active in this account. Wrangler asks before replacing any other existing record.");
}

function checklist(log, values) {
  const host = values.KITE_HOSTNAME;
  log("");
  log("Deployed. Check it (a new Custom Domain can take a few minutes to get its certificate):");
  log(`  curl -sI https://${host}/          # 302 to ${values.ACCESS_TEAM_DOMAIN}: Access guards the panel`);
  log(`  curl -sI https://${host}/api/me    # 302 to Access as well`);
  log(`  curl -s -X POST https://${host}/mcp -H 'content-type: application/json' -d '{}'`);
  log("                                     # 401 with Kite's JSON error: /mcp is public and wants an agent key");
  log(`  Dashboard › Workers & Pages › ${values.KITE_WORKER_NAME} › Settings › Domains & Routes: only ${host},`);
  log("  with workers.dev and Preview URLs off. A workers.dev address would not be behind Access.");
  log("");
  log("Next:");
  log("  - Open the panel in a browser and sign in through Access.");
  log(`  - Optional, for one-click domain setup: npx wrangler secret put CLOUDFLARE_API_TOKEN --config ${LOCAL_FILE}`);
  log("    (Kite's own setup token, not your deploy token; permissions in README, step 7).");
  log("  - Add your first project in the panel (README, step 8).");
  log("  - If you declined the migrations prompt, run: npx wrangler d1 migrations apply DB --remote --config wrangler.local.jsonc");
}

/** `deploy`. Stops at the first failure and prints the command to retry. Returns an exit code. */
export async function deploy({ root, run, log, dryRun = false, nodeVersion }) {
  const checked = await check({ root, run, log, dryRun, nodeVersion });
  if (!checked.ok) return fail(log, "check", "npm run deploy:check");
  const { values } = checked;
  printPlan(log, values);

  log("");
  log(`→ Write ${LOCAL_FILE}`);
  try {
    const { changed } = writeLocalConfig(root, values);
    log(changed ? `  wrote ${LOCAL_FILE}` : `  ${LOCAL_FILE} is up to date`);
  } catch (e) {
    log(`✗ ${e.message}`);
    return fail(log, "config", "npm run deploy:config");
  }

  // Wrangler reads .env itself too; passing the account id makes every command use the same one.
  const env = { CLOUDFLARE_ACCOUNT_ID: values.CLOUDFLARE_ACCOUNT_ID };
  for (const step of deploySteps(values)) {
    log("");
    log(`→ ${step.title}`);
    if (dryRun && step.account) {
      if (step.args[0] === "deploy") {
        const outdir = mkdtempSync(join(tmpdir(), "kite-dry-run-"));
        const args = ["deploy", "--dry-run", "--outdir", outdir, ...cfg];
        log(`  would run: ${display(step)}`);
        log(`  instead: ${show(args)} (bundles and checks the config without uploading)`);
        const res = await run("wrangler", args, { env });
        rmSync(outdir, { recursive: true, force: true });
        if (res.code !== 0) return fail(log, step.title, show(args));
      } else {
        log(`  would run: ${display(step)}${step.kind === "ensure-queue" ? `, then ${show(step.create)} if missing` : ""}`);
      }
      continue;
    }
    log(`  $ ${display(step)}`);
    if (step.kind === "ensure-queue") {
      const res = await run("wrangler", step.args, { capture: true, env });
      if (res.code === 0) {
        log("  the queue exists");
        continue;
      }
      if (!/does not exist/i.test(res.stdout + res.stderr)) {
        log((res.stderr || res.stdout).trim());
        return fail(log, step.title, display(step));
      }
      log(`  $ ${show(step.create)}`);
      const created = await run("wrangler", step.create, { env });
      if (created.code !== 0) return fail(log, step.title, show(step.create));
      continue;
    }
    const res = await run(step.tool, step.args, { env });
    if (res.code !== 0) return fail(log, step.title, display(step));
  }

  if (dryRun) {
    log("");
    log("Dry run finished: nothing was sent to Cloudflare.");
    return 0;
  }
  checklist(log, values);
  return 0;
}

function fail(log, what, retry) {
  log("");
  log(`Stopped at: ${what}. Fix the problem above, then run \`${retry}\`, or \`npm run deploy\` again (safe to re-run).`);
  return 1;
}

export async function main(argv, { root, run = defaultRunner(root), log = console.log } = {}) {
  const [command, ...flags] = argv;
  const dryRun = flags.includes("--dry-run");
  if (command === "check") {
    const res = await check({ root, run, log });
    if (res.ok) printPlan(log, res.values);
    return res.ok ? 0 : 1;
  }
  if (command === "config") {
    const env = loadEnv(root);
    if (!env) {
      log(`✗ No ${ENV_FILE}. Copy .env.example to .env and fill it in.`);
      return 1;
    }
    const { values, errors, warnings } = validateEnv(env);
    for (const w of warnings) log(`! ${w}`);
    for (const e of errors) log(`✗ ${e}`);
    if (errors.length) return 1;
    try {
      const { changed } = writeLocalConfig(root, values);
      log(changed ? `Wrote ${LOCAL_FILE}.` : `${LOCAL_FILE} is up to date.`);
      return 0;
    } catch (e) {
      log(`✗ ${e.message}`);
      return 1;
    }
  }
  if (command === "deploy") return deploy({ root, run, log, dryRun });
  log("Usage: node scripts/deploy.mjs check | config | deploy [--dry-run]");
  return 2;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = resolve(fileURLToPath(new URL("..", import.meta.url)));
  process.exitCode = await main(process.argv.slice(2), { root });
}
