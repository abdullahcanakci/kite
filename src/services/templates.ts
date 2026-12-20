import { type Actor, reachable, require } from "../auth/actor";
import type { Env } from "../env";
import {
  AppError,
  badRequest,
  conflict,
  escapeHtml,
  htmlToText,
  newId,
  normalizeAddress,
  notFound,
  now,
  oneLine,
} from "../lib/util";
import { all, first, marks, run } from "./db";
import { getProject, senderAddress } from "./projects";

/** A template as stored. `samples` is JSON text. */
interface TemplateRow {
  id: string;
  project_id: string;
  name: string;
  subject: string;
  html: string;
  text: string;
  default_sender: string | null;
  samples: string;
  created_at: string;
  updated_at: string;
}

/** A template as services return it: samples parsed, variables listed. */
export interface Template extends Omit<TemplateRow, "samples"> {
  samples: Record<string, string>;
  variables: string[];
}

export interface TemplateInput {
  name?: unknown;
  subject?: unknown;
  html?: unknown;
  text?: unknown;
  default_sender?: unknown;
  samples?: unknown;
}

export interface RenderedTemplate {
  subject: string;
  html: string;
  text: string;
}

const NAME = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const NAME_MAX = 64;
const SUBJECT_MAX = 300;
const BODY_MAX_BYTES = 200 * 1024;
const SAMPLES_MAX = 100;
const SAMPLE_MAX = 2000;

/** `{{ name }}`: letters, digits and underscore, optional spaces inside the braces. */
const VARIABLE = /\{\{\s*([A-Za-z0-9_]+)\s*\}\}/g;

const bytes = (value: string): number => new TextEncoder().encode(value).length;

const toTemplate = (row: TemplateRow): Template => {
  const { samples, ...rest } = row;
  return { ...rest, samples: JSON.parse(samples) as Record<string, string>, variables: variablesOf(row) };
};

/** The sorted, unique variable names used in a template's subject, html and text. */
export function variablesOf(template: { subject: string; html: string; text: string }): string[] {
  const names = new Set<string>();
  for (const part of [template.subject, template.html, template.text]) {
    for (const match of part.matchAll(VARIABLE)) names.add(match[1]!);
  }
  return [...names].sort();
}

function valueText(name: string, value: unknown): string {
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  throw new AppError(422, "invalid_variables", `Variable ${name} must be text`, { invalid: [name] });
}

/**
 * Fills a template. Pure: no storage, no permission check.
 * Every variable must be supplied; extra values are ignored. Values are HTML-escaped in the html part,
 * inserted as-is in the text part, and kept to one line in the subject. An empty text part is
 * derived from the rendered html.
 */
export function renderTemplate(
  template: { subject: string; html: string; text: string },
  values: Record<string, unknown>,
): RenderedTemplate {
  const strings = new Map<string, string>();
  const missing: string[] = [];
  for (const name of variablesOf(template)) {
    const value = Object.hasOwn(values, name) ? values[name] : undefined;
    if (value === undefined || value === null) missing.push(name);
    else strings.set(name, valueText(name, value));
  }
  if (missing.length) {
    throw new AppError(422, "missing_variables", `Missing template variables: ${missing.join(", ")}`, { missing });
  }
  // One pass with a callback: a value is never re-expanded, and "$" in a value stays literal.
  const fill = (part: string, transform: (value: string) => string) =>
    part.replace(VARIABLE, (_match, name: string) => transform(strings.get(name)!));
  const html = fill(template.html, escapeHtml);
  const text = template.text ? fill(template.text, (value) => value) : htmlToText(html);
  return { subject: oneLine(fill(template.subject, oneLine)), html, text };
}

function readName(value: unknown): string {
  const name = String(value ?? "").trim();
  if (!name) throw badRequest("A template needs a name");
  if (name.length > NAME_MAX) throw badRequest(`A template name can be at most ${NAME_MAX} characters`);
  if (!NAME.test(name)) throw badRequest("A template name may use lower-case letters, digits and single hyphens");
  return name;
}

function readSubject(value: unknown): string {
  if (typeof value !== "string") throw badRequest("A template needs a subject");
  const subject = oneLine(value);
  if (!subject) throw badRequest("A template needs a subject");
  if (subject.length > SUBJECT_MAX) throw badRequest(`The subject can be at most ${SUBJECT_MAX} characters`);
  return subject;
}

function readBody(value: unknown, part: "html" | "text"): string {
  if (value === undefined || value === null) return "";
  if (typeof value !== "string") throw badRequest(`The ${part} body must be text`);
  if (bytes(value) > BODY_MAX_BYTES) {
    throw new AppError(413, "too_large", `The ${part} body can be at most ${BODY_MAX_BYTES / 1024} KB`);
  }
  return value;
}

function readSamples(value: unknown): Record<string, string> {
  if (value === undefined || value === null) return {};
  if (typeof value !== "object" || Array.isArray(value)) throw badRequest("Samples must map variable names to text");
  const entries = Object.entries(value);
  if (entries.length > SAMPLES_MAX) throw badRequest(`At most ${SAMPLES_MAX} sample values`);
  const samples: Record<string, string> = {};
  for (const [name, sample] of entries) {
    if (!/^[A-Za-z0-9_]+$/.test(name)) throw badRequest(`Not a variable name: ${name.slice(0, 80)}`);
    if (typeof sample !== "string" && typeof sample !== "number" && typeof sample !== "boolean") {
      throw badRequest(`The sample for ${name} must be text`);
    }
    const text = String(sample);
    if (text.length > SAMPLE_MAX) throw badRequest(`The sample for ${name} can be at most ${SAMPLE_MAX} characters`);
    samples[name] = text;
  }
  return samples;
}

/** A default sender must be an address of the project that can send. Stored as the full address. */
async function readDefaultSender(env: Env, projectId: string, value: unknown): Promise<string | null> {
  if (value === undefined || value === null || value === "") return null;
  const address = normalizeAddress(value);
  if (!(await senderAddress(env, projectId, address))) {
    throw badRequest(`${address} is not an address of this project that can send`);
  }
  return address;
}

async function rowById(env: Env, projectId: string, id: string): Promise<TemplateRow> {
  const row = await first<TemplateRow>(env.DB, "SELECT * FROM templates WHERE id = ? AND project_id = ?", id, projectId);
  if (!row) throw notFound("Template");
  return row;
}

async function nameTaken(env: Env, projectId: string, name: string, exceptId?: string): Promise<boolean> {
  const row = await first<{ id: string }>(env.DB, "SELECT id FROM templates WHERE project_id = ? AND name = ?", projectId, name);
  return !!row && row.id !== exceptId;
}

/** Templates the actor may read. The owner sees every project's; an agent needs templates_read. */
export async function listTemplates(env: Env, actor: Actor, filter: { project_id?: string } = {}): Promise<Template[]> {
  if (filter.project_id) {
    require(actor, filter.project_id, "templates_read");
    const rows = await all<TemplateRow>(env.DB, "SELECT * FROM templates WHERE project_id = ? ORDER BY name", filter.project_id);
    return rows.map(toTemplate);
  }
  const ids = reachable(actor, "templates_read");
  if (ids === null) return (await all<TemplateRow>(env.DB, "SELECT * FROM templates ORDER BY project_id, name")).map(toTemplate);
  if (!ids.length) return [];
  const rows = await all<TemplateRow>(
    env.DB,
    `SELECT * FROM templates WHERE project_id IN (${marks(ids.length)}) ORDER BY project_id, name`,
    ...ids,
  );
  return rows.map(toTemplate);
}

export async function getTemplate(env: Env, actor: Actor, projectId: string, id: string): Promise<Template> {
  require(actor, projectId, "templates_read");
  return toTemplate(await rowById(env, projectId, id));
}

/** Agents address templates by name. */
export async function getTemplateByName(env: Env, actor: Actor, projectId: string, name: string): Promise<Template> {
  require(actor, projectId, "templates_read");
  const row = await first<TemplateRow>(
    env.DB,
    "SELECT * FROM templates WHERE project_id = ? AND name = ?",
    projectId, String(name).trim(),
  );
  if (!row) throw notFound("Template");
  return toTemplate(row);
}

/**
 * Renders a stored template with the given values, for a preview. With `use_samples`, the template's
 * samples fill any variable not given; otherwise a missing variable is a 422, as when sending.
 */
export async function previewTemplate(
  env: Env,
  actor: Actor,
  projectId: string,
  id: string,
  input: { variables?: unknown; use_samples?: unknown } = {},
): Promise<RenderedTemplate> {
  const template = await getTemplate(env, actor, projectId, id);
  return renderWith(template, template.samples, input);
}

/** Unsaved template content to preview, as the editor holds it. */
export interface UnsavedTemplateInput {
  project_id?: unknown;
  subject?: unknown;
  html?: unknown;
  text?: unknown;
  samples?: unknown;
  variables?: unknown;
  use_samples?: unknown;
}

/**
 * Renders template content that has not been saved, so the editor can preview as you type. The
 * content is validated as `createTemplate` would and rendered as `previewTemplate` does; nothing is
 * stored. Needs templates_read in the project.
 */
export async function previewUnsavedTemplate(env: Env, actor: Actor, input: UnsavedTemplateInput): Promise<RenderedTemplate> {
  if (typeof input.project_id !== "string" || !input.project_id) throw badRequest("A preview needs a project_id");
  require(actor, input.project_id, "templates_read");
  await getProject(env, input.project_id);
  const template = {
    subject: readSubject(input.subject),
    html: readBody(input.html, "html"),
    text: readBody(input.text, "text"),
  };
  if (!template.html && !template.text) throw badRequest("A template needs an html or a text body");
  const samples = readSamples(input.samples);
  return renderWith(template, samples, input);
}

function renderWith(
  template: { subject: string; html: string; text: string },
  samples: Record<string, string>,
  input: { variables?: unknown; use_samples?: unknown },
): RenderedTemplate {
  const variables = input.variables ?? {};
  if (typeof variables !== "object" || variables === null || Array.isArray(variables)) {
    throw badRequest("variables must map names to values");
  }
  const values = input.use_samples === true ? { ...samples, ...variables } : (variables as Record<string, unknown>);
  return renderTemplate(template, values);
}

export async function createTemplate(env: Env, actor: Actor, projectId: string, input: TemplateInput): Promise<Template> {
  require(actor, projectId, "templates_write");
  await getProject(env, projectId);
  const name = readName(input.name);
  const subject = readSubject(input.subject);
  const html = readBody(input.html, "html");
  const text = readBody(input.text, "text");
  if (!html && !text) throw badRequest("A template needs an html or a text body");
  const samples = readSamples(input.samples);
  const defaultSender = await readDefaultSender(env, projectId, input.default_sender);
  if (await nameTaken(env, projectId, name)) throw conflict(`This project already has a template named ${name}`);
  const id = newId();
  const time = now();
  await run(
    env.DB,
    `INSERT INTO templates (id, project_id, name, subject, html, text, default_sender, samples, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    id, projectId, name, subject, html, text, defaultSender, JSON.stringify(samples), time, time,
  );
  return toTemplate(await rowById(env, projectId, id));
}

/** Changes only the fields given. Renaming is allowed; agents using the old name will get a 404. */
export async function updateTemplate(
  env: Env,
  actor: Actor,
  projectId: string,
  id: string,
  input: TemplateInput,
): Promise<Template> {
  require(actor, projectId, "templates_write");
  const row = await rowById(env, projectId, id);
  const name = input.name === undefined ? row.name : readName(input.name);
  const subject = input.subject === undefined ? row.subject : readSubject(input.subject);
  const html = input.html === undefined ? row.html : readBody(input.html, "html");
  const text = input.text === undefined ? row.text : readBody(input.text, "text");
  if (!html && !text) throw badRequest("A template needs an html or a text body");
  const samples = input.samples === undefined ? row.samples : JSON.stringify(readSamples(input.samples));
  const defaultSender =
    input.default_sender === undefined ? row.default_sender : await readDefaultSender(env, projectId, input.default_sender);
  if (name !== row.name && (await nameTaken(env, projectId, name, id))) {
    throw conflict(`This project already has a template named ${name}`);
  }
  await run(
    env.DB,
    `UPDATE templates SET name = ?, subject = ?, html = ?, text = ?, default_sender = ?, samples = ?, updated_at = ?
     WHERE id = ? AND project_id = ?`,
    name, subject, html, text, defaultSender, samples, now(), id, projectId,
  );
  return toTemplate(await rowById(env, projectId, id));
}

export async function deleteTemplate(env: Env, actor: Actor, projectId: string, id: string): Promise<void> {
  require(actor, projectId, "templates_write");
  const result = await run(env.DB, "DELETE FROM templates WHERE id = ? AND project_id = ?", id, projectId);
  if (!result.meta.changes) throw notFound("Template");
}

/** What `saveTemplateByName` did. */
export interface SavedTemplate {
  template: Template;
  created: boolean;
}

/**
 * Creates the template `name`, or changes the fields given if the project already has it. Agents
 * address templates by name, so this needs templates_write only (not templates_read). `rename_to`
 * renames an existing template; it is refused when there is nothing to rename.
 */
export async function saveTemplateByName(
  env: Env,
  actor: Actor,
  projectId: string,
  name: string,
  input: Omit<TemplateInput, "name"> & { rename_to?: unknown },
): Promise<SavedTemplate> {
  require(actor, projectId, "templates_write");
  const { rename_to: renameTo, ...fields } = input;
  const existing = await first<{ id: string }>(
    env.DB,
    "SELECT id FROM templates WHERE project_id = ? AND name = ?",
    projectId, readName(name),
  );
  if (existing) {
    const template = await updateTemplate(env, actor, projectId, existing.id, { ...fields, name: renameTo ?? undefined });
    return { template, created: false };
  }
  if (renameTo !== undefined && renameTo !== null) throw notFound("Template");
  return { template: await createTemplate(env, actor, projectId, { ...fields, name }), created: true };
}

/** Deletes a template by name. Needs templates_write. */
export async function deleteTemplateByName(env: Env, actor: Actor, projectId: string, name: string): Promise<void> {
  require(actor, projectId, "templates_write");
  const result = await run(env.DB, "DELETE FROM templates WHERE project_id = ? AND name = ?", projectId, String(name ?? "").trim());
  if (!result.meta.changes) throw notFound("Template");
}
